// Who may run the payment check. Redis is a stand-in that already holds the run lock, so nothing is checked.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, call } = require('./harness');

const get = async (env, headers = {}) => {
  let locks = 0;
  const redis = { set: async () => { locks++; return null; } };
  const { createHandler } = makeWorld().handler('api/reconcile-orders.js');
  const res = await call(createHandler({ env, getRedis: async () => redis }), undefined, { method: 'GET', headers });
  return { code: res.code, locks };
};

const cases = [
  ['nothing configured', {}, {}, 200],
  ['only the queue secret configured', { EMAIL_QUEUE_SECRET: 'queue-value' }, {}, 200],
  ['scheduler secret, right header', { CRON_SECRET: 'cron-value' }, { authorization: 'Bearer cron-value' }, 200],
  ['scheduler secret, no header', { CRON_SECRET: 'cron-value' }, {}, 401],
  ['scheduler secret, wrong header', { CRON_SECRET: 'cron-value' }, { authorization: 'Bearer wrong' }, 401],
];
for (const [name, env, headers, code] of cases) {
  test(`payment check: ${name} gives ${code}`, async () => {
    const out = await get(env, headers);
    assert.equal(out.code, code);
    assert.equal(out.locks, code === 200 ? 1 : 0);
  });
}
