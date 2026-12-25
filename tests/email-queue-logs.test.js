// Email queue logs never include the recipient.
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

const TO = 'buyer@example.test';

for (const [name, attempts, ok, expected] of [
  ['sent', 0, true, /queued email sent ok/],
  ['re-queued', 0, false, /re-queued: HTTP 422/],
  ['dropped', 9, false, /exceeded max attempts/]
]) {
  test(`a queued message that is ${name} logs no address`, async () => {
    setEnv();
    const world = makeWorld();
    const queue = [];
    Object.assign(world.redis, { lPush: async (k, v) => { queue.unshift(v); }, rPop: async () => queue.pop() ?? null, lLen: async () => queue.length });
    await world.redis.lPush('email-queue', JSON.stringify({ payload: { from: 'shop@example.test', to: TO, subject: 'Your order' }, queuedAt: Date.now(), attempts }));
    global.fetch = async () => ({ ok, status: ok ? 200 : 422, text: async () => `cannot deliver to ${TO}` });
    const logs = [];
    console.log = console.warn = console.error = (...args) => logs.push(args.join(' '));
    await call(world.handler('api/sendEmail.js'), { action: 'process-email-queue' });
    assert.match(logs.join('\n'), expected);
    assert.ok(!logs.join('\n').includes(TO));
  });
}
