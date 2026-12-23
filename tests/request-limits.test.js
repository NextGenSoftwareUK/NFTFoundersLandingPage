// Request limits on the payment routes: past its limit a caller gets 429 with Retry-After,
// and no further payment object is created.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv } = require('./harness');

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

const fakeStripe = () => {
  const created = [];
  return {
    created,
    paymentIntents: {
      create: async (p) => { created.push(p); return { id: `pi_${created.length}`, client_secret: `secret_${created.length}` }; },
      retrieve: async () => ({ id: 'pi_1', status: 'requires_payment_method', amount: 14900, currency: 'usd', metadata: { orderId: 'c1' } })
    }
  };
};

async function setup() {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  const stripe = fakeStripe();
  let n = 0;
  const deps = { getRedis: async () => world.redis, createStripe: () => stripe, uuid: () => `ord-${++n}`, env: { STRIPE_SECRET_KEY_LIVE: 'sk_fake' }, getSolPriceUSD: async () => 100 };
  return { world, stripe, deps };
}

async function send(handler, body, headers = { 'x-real-ip': '203.0.113.7' }) {
  const res = H.fakeRes();
  await handler({ method: 'POST', body, query: {}, headers }, res);
  return res;
}

const wallet = (i) => 'W' + String(i).padStart(2, '0').replace(/\d/g, (d) => 'abcdefghij'[d]) + '1'.repeat(31);

test('createPayment stops creating payment intents for one address after its limit', async () => {
  const { world, stripe, deps } = await setup();
  const handler = world.handler('api/createPayment.js').createHandler(deps);
  const codes = [];
  for (let i = 0; i < 14; i++) {
    codes.push((await send(handler, { tier: 'supporter', wallet: wallet(i), email: `b${i}@example.com` })).code);
  }
  assert.equal(codes.filter((c) => c === 200).length, 10);
  assert.ok(codes.slice(10).every((c) => c === 429));
  assert.equal(stripe.created.length, 10);
});

test('createPayment limits one email across different addresses', async () => {
  const { world, stripe, deps } = await setup();
  const handler = world.handler('api/createPayment.js').createHandler(deps);
  const codes = [];
  for (let i = 0; i < 13; i++) {
    codes.push((await send(handler, { tier: 'supporter', wallet: wallet(i), email: 'same@example.com' }, { 'x-real-ip': `198.51.100.${i}` })).code);
  }
  assert.equal(codes.filter((c) => c === 200).length, 10);
  assert.equal(stripe.created.length, 10);
});

test('the limited answer names how long to wait', async () => {
  const { world, deps } = await setup();
  const handler = world.handler('api/createPayment.js').createHandler(deps);
  let res;
  for (let i = 0; i < 11; i++) res = await send(handler, { tier: 'supporter', wallet: wallet(i), email: `c${i}@example.com` });
  assert.equal(res.code, 429);
  const wait = Number(res.headers['Retry-After']);
  assert.ok(wait >= 1 && wait <= 600, `Retry-After ${res.headers['Retry-After']}`);
  assert.equal(res.body.success, false);
});

test('another address is not affected by the limit', async () => {
  const { world, deps } = await setup();
  const handler = world.handler('api/createPayment.js').createHandler(deps);
  for (let i = 0; i < 11; i++) await send(handler, { tier: 'supporter', wallet: wallet(i), email: `d${i}@example.com` });
  const other = await send(handler, { tier: 'supporter', wallet: wallet(40), email: 'e@example.com' }, { 'x-real-ip': '203.0.113.99' });
  assert.equal(other.code, 200);
});

test('create-sol-order limits one address and one wallet', async () => {
  const { world, deps } = await setup();
  const handler = world.handler('api/create-sol-order.js').createHandler({ ...deps, env: { TREASURY_WALLET_SOL: H.TREASURY } });
  const byIp = [];
  for (let i = 0; i < 23; i++) byIp.push((await send(handler, { tier: 'supporter', wallet: wallet(i), email: `ip${i}@example.test` })).code);
  assert.equal(byIp.filter((c) => c === 200).length, 20);
  assert.ok(byIp.slice(20).every((c) => c === 429));
  const byWallet = [];
  for (let i = 0; i < 12; i++) byWallet.push((await send(handler, { tier: 'supporter', wallet: wallet(50), email: `w${i}@example.test` }, { 'x-real-ip': `192.0.2.${i}` })).code);
  assert.equal(byWallet.filter((c) => c === 200).length, 10);
  assert.equal(byWallet[11], 429);
});

test('verify-card-payment and verify-sol-payment answer 429 past their limits', async () => {
  const { world, deps } = await setup();
  const card = world.handler('api/verify-card-payment.js').createHandler(deps);
  const sol = world.handler('api/verify-sol-payment.js').createHandler(deps);
  for (const [handler, body] of [[card, { paymentIntentId: 'pi_1', orderId: 'c1' }], [sol, { signature: 'sig', orderId: 'o1' }]]) {
    const codes = [];
    for (let i = 0; i < 64; i++) codes.push((await send(handler, body)).code);
    assert.equal(codes[63], 429);
    assert.ok(codes.slice(0, 40).every((c) => c !== 429));
  }
});

test('gift-order answers 429 past its limit', async () => {
  const { world } = await setup();
  const handler = world.handler('api/gift-order.js').createHandler({ wait: async () => {} });
  const codes = [];
  for (let i = 0; i < 23; i++) codes.push((await send(handler, { kind: 'discount', tier: 'supporter', email: `g${i}@example.com` })).code);
  assert.ok(codes.slice(0, 20).every((c) => c !== 429));
  assert.ok(codes.slice(20).every((c) => c === 429));
});

test('a caller that waits the Retry-After time is let in again', async () => {
  const { slidingWindowHit } = require('../lib/rateLimit');
  const redis = new H.FakeRedis();
  let t = 1_000_000;
  const hit = () => slidingWindowHit(redis, 'rl:test', { limit: 2, windowSeconds: 10, now: () => t });
  await hit();
  t += 1000;
  await hit();
  t += 1000;
  const refused = await hit();
  assert.equal(refused.allowed, false);
  t += refused.retryAfter * 1000;
  assert.equal((await hit()).allowed, true, `refused again after waiting ${refused.retryAfter}s`);
});

test('a caller that keeps sending is still limited, and its window stays small', async () => {
  const { slidingWindowHit } = require('../lib/rateLimit');
  const redis = new H.FakeRedis();
  let t = 1_000_000;
  let last;
  for (let i = 0; i < 500; i++) {
    t += 10;
    last = await slidingWindowHit(redis, 'rl:flood', { limit: 5, windowSeconds: 60, now: () => t });
  }
  assert.equal(last.allowed, false);
  assert.ok(redis.zs.get('rl:flood').length <= 6, `window holds ${redis.zs.get('rl:flood').length} entries`);
  // Every request counts, so the caller is let in once a full window has passed since its last five.
  t += last.retryAfter * 1000;
  assert.equal((await slidingWindowHit(redis, 'rl:flood', { limit: 5, windowSeconds: 60, now: () => t })).allowed, true);
});

test('a caller past its address limit adds no further keys, whatever emails or wallets it names', async () => {
  const { world, deps } = await setup();
  const handler = world.handler('api/createPayment.js').createHandler(deps);
  for (let i = 0; i < 200; i++) await send(handler, { tier: 'supporter', wallet: wallet(i % 40) + i, email: `flood${i}@example.com` });
  const whoKeys = [...world.redis.zs.keys()].filter((k) => k.includes(':who:'));
  // Ten requests pass the address limit, each naming one email and one wallet.
  assert.ok(whoKeys.length <= 20, `${whoKeys.length} keys`);
});
