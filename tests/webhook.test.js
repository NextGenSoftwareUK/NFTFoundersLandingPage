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

test('webhook checks the signature over the exact bytes received', async () => {
  const crypto = require('node:crypto');
  // Signed like Stripe: HMAC-SHA256 of "<timestamp>.<raw body>" with the endpoint secret.
  const sign = (bytes, t = 1700000000) =>
    `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(Buffer.concat([Buffer.from(`${t}.`), bytes])).digest('hex')}`;
  const signedStripe = () => ({
    webhooks: {
      constructEvent(body, header, secret) {
        assert.ok(Buffer.isBuffer(body), 'the raw body is passed as bytes');
        const [, t] = /t=(\d+)/.exec(header);
        if (sign(body, Number(t)) !== header || secret !== SECRET) throw new Error('bad signature');
        return JSON.parse(body.toString('utf8'));
      }
    }
  });
  // Unusual spacing and a multi-byte character split across the two chunks: re-serialising
  // the JSON or decoding chunk by chunk would change the bytes and break the signature.
  const bytes = Buffer.from(
    '{ "type" :  "payment_intent.succeeded",\n  "data": {"object": ' + JSON.stringify(H.intent()).replace('"pi_1"', '"pi_1" ') +
    ', "note": "Zoë"} }\n'
  );
  const cut = bytes.indexOf(Buffer.from('ë')) + 1;
  const req = Object.assign(Readable.from([bytes.subarray(0, cut), bytes.subarray(cut)]), {
    method: 'POST', headers: { 'stripe-signature': sign(bytes) }
  });
  Object.defineProperty(req, 'body', { get() { throw new Error('the parsed body was read'); } });

  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.cardOrder());
  const res = H.fakeRes();
  await webhook.createHandler({ env, getRedis: async () => redis, createStripe: signedStripe })(req, res);
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(res.body.settled, true);
  assert.equal(JSON.parse(await redis.get('order:c1')).status, 'paid');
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

// The Vercel Node runtime reads the request body before the handler runs (to offer req.body) and then
// replays it to the handler through read() and the 'data' and 'end' events only. This rebuilds that
// replay (the restoreBody step of @vercel/node) over a request stream that has already been read.
async function platformReadRequest(bytes, headers) {
  const req = Object.assign(Readable.from([bytes]), { method: 'POST', headers });
  const seen = [];
  await new Promise((resolve, reject) => { req.on('data', (c) => seen.push(c)); req.on('end', resolve); req.on('error', reject); });
  await new Promise((resolve) => setImmediate(resolve));
  const { PassThrough } = require('node:stream');
  const replay = new PassThrough();
  const on = replay.on.bind(replay);
  const originalOn = req.on.bind(req);
  req.read = replay.read.bind(replay);
  req.on = req.addListener = (name, cb) => (name === 'data' || name === 'end' ? on(name, cb) : originalOn(name, cb));
  replay.write(Buffer.concat(seen));
  replay.end();
  return req;
}

test('webhook reads the body the platform replays after reading it first', async () => {
  const bytes = Buffer.from(JSON.stringify(succeeded(H.intent())));
  const req = await platformReadRequest(bytes, { 'content-type': 'application/json; charset=utf-8', 'stripe-signature': SECRET });
  let received = null;
  const recordingStripe = () => ({
    webhooks: {
      constructEvent(raw, sig, secret) {
        received = Buffer.from(raw);
        return createStripe().webhooks.constructEvent(raw, sig, secret);
      }
    }
  });
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.cardOrder());
  const res = H.fakeRes();
  await webhook.createHandler({ env, getRedis: async () => redis, createStripe: recordingStripe })(req, res);
  assert.ok(received && received.equals(bytes), 'the handler received the exact request bytes');
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(JSON.parse(await redis.get('order:c1')).status, 'paid');
});
