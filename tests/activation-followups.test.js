// Activation links after use, request limits, failed lookups and the held-email log. No live calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, setEnv, call, sleep } = require('./harness');

const realFetch = global.fetch;
const real = { log: console.log, warn: console.warn, error: console.error };
const savedEnv = { ...process.env };
test.afterEach(() => {
  global.fetch = realFetch;
  Object.assign(console, real);
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

const BUYER = 'buyer@example.test';

async function setup() {
  setEnv();
  const world = makeWorld();
  await world.redis.set('order:o1', JSON.stringify({ orderId: 'o1', email: BUYER, avatarCreated: true, avatarId: 'a1' }));
  const state = { down: false, mails: [], logs: [] };
  global.fetch = async (url, init = {}) => {
    if (String(url).includes('resend.com')) state.mails.push(JSON.parse(init.body));
    if (state.down && !String(url).includes('resend.com')) return { ok: false, status: 503, json: async () => ({}), text: async () => '' };
    const data = String(url).includes('get-by-email') ? { result: { result: { id: 'a1', username: 'buyer' } } } : { result: { result: { jwtToken: 't' } } };
    return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
  };
  console.log = console.warn = console.error = (...args) => state.logs.push(args.join(' '));
  const handler = world.handler('api/sendEmail.js');
  const ask = (email = BUYER, ip = '192.0.2.1') => call(handler, { action: 'resend-activation', email }, { headers: { 'x-real-ip': ip } });
  return { world, handler, ask, state };
}

const linkKey = (mail) => new URL(mail.html.match(/href="(https:[^"]*activate\.html[^"]*)"/)[1].replace(/&amp;/g, '&')).searchParams.get('key');
const activate = (handler, key) => call(handler, { action: 'activate', email: BUYER, key, newPassword: 'a-new-password' });

test('once an account is activated, earlier links stop working and a new one works', async () => {
  const { world, handler, ask, state } = await setup();
  await ask();
  const cooldown = [...world.redis.m.keys()].find((k) => k.startsWith('resend-activation:'));
  await world.redis.del(cooldown);
  await ask();
  const [first, second] = state.mails.map(linkKey);
  assert.equal((await activate(handler, second)).code, 200);
  assert.equal((await activate(handler, first)).code, 404);

  await sleep(5);
  await world.redis.del(cooldown);
  await ask();
  assert.equal((await activate(handler, linkKey(state.mails[2]))).code, 200);
});

test('a failed lookup gives the usual answer and the buyer can ask again', async () => {
  const { ask, state } = await setup();
  state.down = true;
  const res = await ask();
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { success: true });
  assert.equal(state.mails.length, 0);
  assert.ok(!state.logs.some((line) => line.includes(BUYER)));

  state.down = false;
  await ask();
  assert.equal(state.mails.length, 1);
});

test('a caller is limited before any order is read, and other callers are not affected', async () => {
  const { world, ask } = await setup();
  for (let i = 0; i < 10; i++) assert.equal((await ask(`someone${i}@example.test`)).code, 200);
  const scans = world.redis.scanCalls;
  assert.equal((await ask('another@example.test')).code, 429);
  assert.equal(world.redis.scanCalls, scans);
  assert.equal((await ask(BUYER, '192.0.2.2')).code, 200);
});

test('a caller count recreated after expiring still expires', async () => {
  const { world, ask } = await setup();
  const incr = world.redis.incr.bind(world.redis);
  world.redis.incr = async (k) => { await world.redis.del(k); return incr(k); };
  await ask('someone@example.test');
  const key = [...world.redis.m.keys()].find((k) => k.startsWith('resend-activation-caller:'));
  assert.equal(await world.redis.ttl(key), 600);
});

test('held emails are counted in the log', async () => {
  const { world, handler, state } = await setup();
  const queue = [];
  Object.assign(world.redis, { lPush: async (k, v) => (k === 'email-queue' ? queue.unshift(v) : 1), rPop: async () => queue.pop() ?? null, lLen: async () => queue.length, expire: async () => 1 });
  await world.redis.lPush('email-queue', JSON.stringify({ queuedAt: Date.now() - 25 * 60 * 60 * 1000, payload: { to: BUYER, subject: 's' } }));
  await call(handler, {}, { method: 'GET' });
  assert.ok(state.logs.some((line) => line.includes('1 queued email(s) older than 24 hours held')));
  assert.equal(state.mails.length, 0);
});
