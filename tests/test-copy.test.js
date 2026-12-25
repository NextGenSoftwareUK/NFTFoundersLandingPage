// A preview or development deployment takes no live sales. Production behaves as before. Stand-ins only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, setEnv, call } = require('./harness');

const MESSAGE = 'This is a test copy of the shop; sales are off here';
const ROUTES = [
  'config', 'createPayment', 'create-sol-order', 'gift-order', 'verify-card-payment', 'verify-sol-payment',
  'stripe-webhook', 'reconcile-orders', 'sendEmail', 'notify', 'oasis'
];
const VARS = ['VERCEL_ENV', 'TEST_MODE', 'SOLANA_CLUSTER', 'STRIPE_SECRET_KEY_TEST', 'STRIPE_PK_TEST', 'OASIS_API_URL_TEST'];
const realFetch = global.fetch;
const clear = () => VARS.forEach((v) => delete process.env[v]);
test.afterEach(() => { global.fetch = realFetch; clear(); });

const testSetup = {
  TEST_MODE: 'true', SOLANA_CLUSTER: 'devnet', STRIPE_SECRET_KEY_TEST: 'sk_test_x', STRIPE_PK_TEST: 'pk_test_x',
  OASIS_API_URL_TEST: 'https://dev.api.web4.oasisomniverse.one'
};

// A fresh world whose routes are loaded after the settings are in place, as on a new deployment.
function deployment(env) {
  setEnv();
  clear();
  Object.assign(process.env, env);
  const world = makeWorld();
  global.fetch = world.fetch;
  return world;
}

const untouched = (world) => {
  assert.equal(world.redis.m.size, 0);
  assert.equal(world.redis.sets.size, 0);
  assert.equal(world.mails.length, 0);
  assert.equal(world.mints.length, 0);
};

test('every route that acts is wrapped', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '..', 'api');
  // sol-price-stream only reports a price; lock-price and get-order are commented out in full.
  const exempt = new Set(['sol-price-stream.js', 'lock-price.js', 'get-order.js']);
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !exempt.has(f))) {
    assert.ok(ROUTES.includes(file.replace(/\.js$/, '')), `${file} is not covered`);
    assert.match(fs.readFileSync(path.join(dir, file), 'utf8'), /guardRoute\(/, file);
  }
});

for (const vercelEnv of ['preview', 'development']) {
  for (const route of ROUTES) {
    test(`a ${vercelEnv} copy without a test setup refuses ${route} and changes nothing`, async () => {
      const world = deployment({ VERCEL_ENV: vercelEnv });
      const res = await call(world.handler(`api/${route}.js`), { email: 'a@example.test', action: 'resend-activation' });
      assert.equal(res.code, 503);
      assert.equal(res.body.error, MESSAGE);
      untouched(world);
    });
  }
}

const unsafe = {
  'test mode off': { TEST_MODE: 'false' },
  'mainnet': { SOLANA_CLUSTER: 'mainnet-beta' },
  'a live Stripe secret key': { STRIPE_SECRET_KEY_TEST: 'sk_live_x' },
  'a live Stripe public key': { STRIPE_PK_TEST: 'pk_live_x' },
  'the live API': { OASIS_API_URL_TEST: 'https://api.web4.oasisomniverse.one/' },
  'no test API': { OASIS_API_URL_TEST: '' }
};
for (const [name, change] of Object.entries(unsafe)) {
  test(`a copy with ${name} refuses a mint`, async () => {
    const world = deployment({ VERCEL_ENV: 'preview', ...testSetup, ...change });
    const res = await call(world.handler('api/oasis.js'), { orderId: 'o1' });
    assert.equal(res.code, 503);
    untouched(world);
  });
}

// An unknown order reaches the route itself (404), which shows the request was let through.
for (const [name, env] of Object.entries({
  'a copy with a full test setup': { VERCEL_ENV: 'preview', ...testSetup },
  'the live shop with TEST_MODE unset': { VERCEL_ENV: 'production' },
  'the dev shop project (production, test mode)': { VERCEL_ENV: 'production', ...testSetup },
  'a run outside Vercel': {}
})) {
  test(`${name} handles requests as before`, async () => {
    const world = deployment(env);
    const res = await call(world.handler('api/oasis.js'), { orderId: 'none' });
    assert.equal(res.code, 404);
  });
}

test('route settings are kept', () => {
  const world = deployment({});
  assert.deepEqual(world.handler('api/stripe-webhook.js').config, { api: { bodyParser: false } });
  assert.equal(typeof world.handler('api/createPayment.js').createHandler, 'function');
});
