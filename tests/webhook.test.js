const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const H = require('./helpers');
const webhook = require('../api/stripe-webhook');
const { verifyCardPayment } = require('../lib/payments');

const SECRET = 'whsec_fake';
const env = { STRIPE_SECRET_KEY_LIVE: 'sk_live_fake', STRIPE_WEBHOOK_SECRET: SECRET };

// Fake stripe: the signature header must equal the secret, mirroring constructEvent's failure on a bad signature.
const createStripe = () => ({
  webhooks: {
    constructEvent(raw, sig, secret) {
      if (sig !== secret) throw new Error('bad signature');
      return JSON.parse(raw.toString());
    }
  }
});

const request = (event, sig = SECRET) => Object.assign(Readable.from([Buffer.from(JSON.stringify(event))]), {
  method: 'POST', headers: { 'stripe-signature': sig }
});
const succeeded = (pi) => ({ type: 'payment_intent.succeeded', data: { object: pi } });

test('webhook body parsing is disabled so the signature sees the raw body', () => {
  assert.deepEqual(webhook.config, { api: { bodyParser: false } });
});

test('webhook refuses every request when the signing secret is not configured', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.cardOrder());
  const h = webhook.createHandler({ env: { STRIPE_SECRET_KEY_LIVE: 'sk_live_fake' }, getRedis: async () => redis, createStripe });
  const res = H.fakeRes();
  await h(request(succeeded(H.intent())), res);
  assert.equal(res.code, 500);
  assert.equal(JSON.parse(await redis.get('order:c1')).status, 'pending');
});

test('webhook refuses a bad signature', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.cardOrder());
  const h = webhook.createHandler({ env, getRedis: async () => redis, createStripe });
  const res = H.fakeRes();
  await h(request(succeeded(H.intent()), 'wrong'), res);
  assert.equal(res.code, 400);
  assert.equal(JSON.parse(await redis.get('order:c1')).status, 'pending');
});

test('webhook marks the bound order paid once, and the verify route agrees', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.cardOrder());
  const h = webhook.createHandler({ env, getRedis: async () => redis, createStripe });
  const res = H.fakeRes();
  await h(request(succeeded(H.intent())), res);
  assert.equal(res.code, 200);
  assert.equal(JSON.parse(await redis.get('order:c1')).status, 'paid');
  const again = H.fakeRes();
  await h(request(succeeded(H.intent())), again);
  assert.equal(again.body.settled, true);
  const viaVerify = await verifyCardPayment({ redis, stripe: { paymentIntents: { retrieve: async () => H.intent() } }, prefix: '', paymentIntentId: 'pi_1', orderId: 'c1' });
  assert.equal(viaVerify.body.alreadyPaid, true);
});

test('webhook does not settle an order for a payment that does not match it', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.cardOrder());
  const h = webhook.createHandler({ env, getRedis: async () => redis, createStripe });
  const res = H.fakeRes();
  await h(request(succeeded(H.intent({ amount: 1 }))), res);
  assert.equal(res.body.settled, false);
  assert.equal(JSON.parse(await redis.get('order:c1')).status, 'pending');
});
