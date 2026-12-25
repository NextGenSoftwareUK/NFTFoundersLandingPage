// A message that keeps failing is queued once, under the key its attempts used.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv, call } = require('./harness');

const realFetch = global.fetch;
const realTimeout = global.setTimeout;
const real = { warn: console.warn, error: console.error };
test.afterEach(() => { global.fetch = realFetch; global.setTimeout = realTimeout; Object.assign(console, real); });

async function run({ queueFails = false, lost = false } = {}) {
  const queued = [];
  const keys = [];
  global.setTimeout = (fn) => realTimeout(fn, 0);
  global.fetch = async (url, init) => { keys.push(init.headers['Idempotency-Key']); if (lost) throw new Error('reset'); return { ok: false, status: 500 }; };
  console.warn = console.error = () => {};
  const redis = { lPush: async (k, v) => { if (queueFails) throw new Error('down'); queued.push([k, JSON.parse(v)]); } };
  const { sendOrQueue } = makeWorld().handler('lib/mailQueue.js');
  const error = await sendOrQueue({ to: 'a@example.test', subject: 's' }, { getRedis: async () => redis, prefix: 'test:', tag: 't' }).then(() => null, (e) => e);
  return { error, queued, keys };
}

test('a message that fails every attempt is queued with its key', async () => {
  const { error, queued, keys } = await run();
  assert.equal(error.queued, true);
  assert.equal(keys.length, 3);
  assert.equal(queued.length, 1);
  assert.equal(queued[0][0], 'test:email-queue');
  assert.equal(queued[0][1].idempotencyKey, keys[0]);
  assert.ok(Date.now() - queued[0][1].queuedAt < 5000);
});

test('when the queue cannot be written the error says so', async () => {
  const { error } = await run({ queueFails: true });
  assert.equal(error.queued, false);
});

test('a send that gets no reply is queued too', async () => {
  const { error, queued } = await run({ lost: true });
  assert.equal(error.queued, true);
  assert.equal(queued.length, 1);
});

test('after a normal mint a failed confirmation is queued and the owner is told', async () => {
  const world = makeWorld();
  setEnv();
  process.env.OWNER_NOTIFICATION_EMAIL = 'owner@example.test';
  global.setTimeout = (fn) => realTimeout(fn, 0);
  const sent = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const ok = !String(body.to).includes('buyer@');
    return { ok, status: ok ? 200 : 500, text: async () => '' };
  };
  const real2 = console.log;
  console.log = console.warn = console.error = () => {};
  const queued = [];
  world.redis.lPush = async (k, v) => queued.push([k, JSON.parse(v)]);
  await world.redis.set('order:o1', JSON.stringify({ orderId: 'o1', type: 'card', tier: 'supporter', status: 'paid', used: false, wallet: H.BUYER, priceUSD: 149, email: 'buyer@example.test', createdAt: Date.now() }));
  const res = await call(world.handler('api/oasis.js'), { orderId: 'o1' });
  console.log = real2;
  assert.equal(res.code, 200);
  assert.equal(queued.length, 1);
  assert.equal(queued[0][0], 'email-queue');
  assert.equal(queued[0][1].payload.to, 'buyer@example.test');
  assert.ok(sent.some((m) => /confirmation email not sent/.test(m.subject)));
});
