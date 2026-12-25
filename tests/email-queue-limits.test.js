// The queue run: old messages are held, and each message is tried once per run. fetch is a stand-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, setEnv, call } = require('./harness');

const realFetch = global.fetch;
const real = { log: console.log, warn: console.warn, error: console.error };
const savedEnv = { ...process.env };
test.afterEach(() => {
  global.fetch = realFetch;
  Object.assign(console, real);
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

const HOUR = 60 * 60 * 1000;

function setup({ entries, ok = true }) {
  setEnv();
  delete process.env.CRON_SECRET;
  const world = makeWorld();
  const lists = { 'email-queue': entries.map((e) => JSON.stringify(e)), 'email-queue-held': [] };
  const expiries = {};
  world.redis.lPush = async (k, v) => lists[k].unshift(v);
  world.redis.rPop = async (k) => lists[k].pop() ?? null;
  world.redis.lLen = async (k) => lists[k].length;
  world.redis.expire = async (k, s) => { expiries[k] = s; return 1; };
  const sends = [];
  global.fetch = async (url, init) => {
    sends.push(JSON.parse(init.body).subject);
    return { ok, status: ok ? 200 : 500, json: async () => ({}), text: async () => '' };
  };
  console.log = console.warn = console.error = () => {};
  const run = () => call(world.handler('api/sendEmail.js'), undefined, { method: 'GET' });
  return { run, lists, sends, expiries };
}

const mail = (subject, age) => ({ payload: { to: 'a@example.test', subject }, ...(age === undefined ? {} : { queuedAt: Date.now() - age }), attempts: 0 });

test('a message older than a day, or with no date, is held for 30 days and never sent', async () => {
  const { run, lists, sends, expiries } = setup({ entries: [mail('old', 25 * HOUR), mail('undated'), mail('fresh', HOUR)] });
  const res = await run();
  assert.deepEqual(sends, ['fresh']);
  assert.equal(res.body.held, 2);
  assert.equal(res.body.sent, 1);
  assert.equal(lists['email-queue-held'].length, 2);
  assert.equal(expiries['email-queue-held'], 30 * 24 * 60 * 60);
});

test('a failing message is tried once per run and stays queued', async () => {
  const { run, lists, sends } = setup({ entries: [mail('one', HOUR)], ok: false });
  await run();
  assert.equal(sends.length, 1);
  assert.equal(lists['email-queue'].length, 1);
  assert.equal(JSON.parse(lists['email-queue'][0]).attempts, 1);
  await run();
  assert.equal(sends.length, 2);
});
