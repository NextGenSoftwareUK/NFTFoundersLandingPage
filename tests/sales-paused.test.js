const test = require('node:test');
const assert = require('node:assert');

function call(handler) {
  const out = {};
  const res = {
    setHeader() {},
    status(code) { out.status = code; return this; },
    json(body) { out.body = body; return this; },
    end() { return this; }
  };
  return handler({ method: 'POST', body: {} }, res).then(() => out);
}

for (const name of ['create-sol-order', 'createPayment', 'gift-order']) {
  test(`${name} refuses while sales are paused, before Redis or Stripe is touched`, async () => {
    const touched = () => { throw new Error('must not be reached'); };
    const handler = require(`../api/${name}`).createHandler({ salesPaused: true, getRedis: touched, createStripe: touched });
    const out = await call(handler);
    assert.strictEqual(out.status, 503);
    assert.strictEqual(out.body.salesPaused, true);
    assert.match(out.body.error, /not been charged/);
  });
}

test('the deployed routes are paused unless SALES_PAUSED is false', () => {
  const load = (value) => {
    const { execFileSync } = require('node:child_process');
    const env = { ...process.env };
    delete env.SALES_PAUSED;
    if (value !== undefined) env.SALES_PAUSED = value;
    return execFileSync(process.execPath, ['-p', "require('./lib/sales').SALES_PAUSED"], { cwd: require('node:path').join(__dirname, '..'), env }).toString().trim();
  };
  assert.strictEqual(load(undefined), 'true');
  assert.strictEqual(load('true'), 'true');
  assert.strictEqual(load('false'), 'false');
});
