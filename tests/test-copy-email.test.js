const test = require('node:test');
const assert = require('node:assert');
const { mailFetch } = require('../lib/testCopy');

const URL_ = 'https://mail.example.invalid/emails';
const init = () => ({ method: 'POST', body: JSON.stringify({ from: 'shop@example.com', to: 'buyer@example.com', bcc: 'other@example.com', subject: 'Your order' }) });

async function run(env) {
  const sent = [];
  const logs = [];
  const realFetch = global.fetch;
  const realLog = console.log;
  global.fetch = async (url, options) => { sent.push(JSON.parse(options.body)); return { ok: true }; };
  console.log = (...args) => logs.push(args.join(' '));
  try {
    const res = await mailFetch(URL_, init(), env);
    return { res, sent, logs };
  } finally {
    global.fetch = realFetch;
    console.log = realLog;
  }
}

test('a copy with TEST_EMAIL_TO sends only there, marked as a test', async () => {
  const { sent } = await run({ VERCEL_ENV: 'preview', TEST_EMAIL_TO: 'tester@example.com' });
  assert.deepStrictEqual(sent, [{ from: 'shop@example.com', to: 'tester@example.com', subject: '[TEST] Your order' }]);
});

test('a copy without TEST_EMAIL_TO sends nothing, logs no address and carries on', async () => {
  const { res, sent, logs } = await run({ VERCEL_ENV: 'development' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(logs.length, 1);
  assert.ok(!logs[0].includes('@'));
});

test('the live shop sends the message unchanged', async () => {
  const { sent } = await run({ VERCEL_ENV: 'production', TEST_EMAIL_TO: 'tester@example.com' });
  assert.deepStrictEqual(sent, [JSON.parse(init().body)]);
});
