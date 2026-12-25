// Who may run the mail queue, and one key per message across retries. No mail is sent: fetch is a stand-in.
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

const QUEUE = 'queue-value';
const CRON = 'cron-value';

// outcomes: one per send, 'ok', 'refused' or 'lost' (no reply).
function setup({ queue, cron, outcomes = [], entries = 1 } = {}) {
  setEnv(queue ? { EMAIL_QUEUE_SECRET: queue } : {});
  delete process.env.CRON_SECRET;
  if (cron) process.env.CRON_SECRET = cron;
  const world = makeWorld();
  const list = [];
  for (let i = 0; i < entries; i++) list.push(JSON.stringify({ payload: { to: 'a@example.test', subject: `m${i}` }, queuedAt: Date.now() - 1000 + i, attempts: 0 }));
  world.redis.lPush = async (k, v) => list.unshift(v);
  world.redis.rPop = async () => list.pop() ?? null;
  world.redis.lLen = async () => list.length;
  const keys = [];
  global.fetch = async (url, init) => {
    keys.push(init.headers['Idempotency-Key']);
    const outcome = outcomes.shift() || 'ok';
    if (outcome === 'lost') throw new Error('connection reset');
    return { ok: outcome === 'ok', status: outcome === 'ok' ? 200 : 500, json: async () => ({}), text: async () => '' };
  };
  console.log = console.warn = console.error = () => {};
  return { handler: world.handler('api/sendEmail.js'), list, keys };
}

const get = (handler, options = {}) => call(handler, undefined, { method: 'GET', ...options });
const bearer = (value) => ({ headers: { authorization: `Bearer ${value}` } });
const post = (handler, extra = {}, options) => call(handler, { action: 'process-email-queue', ...extra }, options);

const cases = [
  ['nothing configured, no credential', {}, (h) => get(h), 200],
  ['nothing configured, POST', {}, (h) => post(h), 200],
  ['queue secret set, no credential', { queue: QUEUE }, (h) => get(h), 401],
  ['queue secret set, right query', { queue: QUEUE }, (h) => get(h, { query: { secret: QUEUE } }), 200],
  ['queue secret set, right POST body', { queue: QUEUE }, (h) => post(h, { secret: QUEUE }), 200],
  ['queue secret set, scheduler header but none configured', { queue: QUEUE }, (h) => get(h, bearer(CRON)), 401],
  ['both set, scheduler header', { queue: QUEUE, cron: CRON }, (h) => get(h, bearer(CRON)), 200],
  ['both set, queue secret', { queue: QUEUE, cron: CRON }, (h) => get(h, { query: { secret: QUEUE } }), 200],
  ['both set, wrong header', { queue: QUEUE, cron: CRON }, (h) => get(h, bearer('wrong')), 401],
  ['scheduler secret only, header', { cron: CRON }, (h) => get(h, bearer(CRON)), 200],
  ['scheduler secret only, nothing', { cron: CRON }, (h) => get(h), 401],
  ['scheduler secret only, POST with nothing', { cron: CRON }, (h) => post(h), 401],
];
for (const [name, config, request, code] of cases) {
  test(`mail queue: ${name} gives ${code}`, async () => {
    const { handler, keys } = setup(config);
    const res = await request(handler);
    assert.equal(res.code, code);
    assert.equal(keys.length, code === 200 ? 1 : 0);
  });
}

for (const failure of ['refused', 'lost']) {
  test(`a ${failure} send is retried with the same key, so the mail service sends it once`, async () => {
    const { handler, keys, list } = setup({ outcomes: [failure] });
    await get(handler);
    await get(handler);
    assert.ok(keys.length >= 2);
    assert.ok(keys[0]);
    assert.equal(new Set(keys).size, 1);
    assert.equal(list.length, 0);
  });
}

test('different messages get different keys, and a sent message is not sent again', async () => {
  const { handler, keys } = setup({ entries: 2 });
  await get(handler);
  await get(handler);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
});
