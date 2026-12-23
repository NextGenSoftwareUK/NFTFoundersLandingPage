const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { createCardOrder } = require('../lib/orders');

// A card payment can be confirmed well after the PaymentIntent is created (a declined card retried later in
// the same session, a slow 3-D Secure step). The order must still exist when the payment succeeds, or the
// webhook and the verify route have nothing to settle.
test('a card order is kept long enough for a late card payment to settle it', async () => {
  const sets = [];
  const redis = { get: async () => null, set: async (k, v, o) => { sets.push({ k, o }); return 'OK'; } };
  const stripe = { paymentIntents: { create: async () => ({ id: 'pi_1', client_secret: 'cs_1' }) } };
  const out = await createCardOrder({
    redis, stripe, prefix: '', uuid: () => 'c1',
    body: { tier: 'supporter', name: 'A', email: 'a@example.com', wallet: H.BUYER }
  });
  assert.equal(out.status, 200);
  const stored = sets.find((s) => s.k === 'order:c1');
  assert.ok(stored && stored.o && stored.o.EX >= 24 * 60 * 60, `order kept for ${stored && stored.o && stored.o.EX}s`);
});

test('no card or SOL order is created, and nothing charged, without an email', async () => {
  const H = require('./helpers');
  const { createCardOrder, createSolOrder } = require('../lib/orders');
  const charged = [];
  const stripe = { paymentIntents: { create: async (p) => { charged.push(p); return { id: 'pi', client_secret: 's' }; } } };
  const redis = new H.FakeRedis();
  const body = { tier: 'supporter', wallet: H.BUYER };
  const card = await createCardOrder({ redis, stripe, prefix: '', body, uuid: () => 'no-email-c' });
  const sol = await createSolOrder({ redis, prefix: '', body, treasury: H.TREASURY, getSolPriceUSD: async () => 100, uuid: () => 'no-email-s' });
  assert.deepEqual([card.status, sol.status], [400, 400]);
  assert.equal(charged.length, 0);
  assert.equal(await redis.get('order:no-email-c'), null);
});
