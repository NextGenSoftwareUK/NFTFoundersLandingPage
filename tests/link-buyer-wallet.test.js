// The buyer's wallet is linked to their avatar before the mint (WEB4 mints only to a linked wallet).
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv, call } = require('./harness');

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

async function setup(order = {}, world = {}) {
  setEnv();
  const w = makeWorld();
  Object.assign(w, world);
  global.fetch = w.fetch;
  await w.redis.set('order:o1', JSON.stringify({
    orderId: 'o1', type: 'card', tier: 'supporter', status: 'paid', used: false,
    wallet: H.BUYER, email: 'buyer@example.test', priceUSD: 149, createdAt: Date.now(), ...order
  }));
  return { world: w, oasis: w.handler('api/oasis.js') };
}
const stored = async (world) => JSON.parse(await world.redis.get('order:o1'));

test('an existing avatar gets the order wallet linked, then the mint', async () => {
  const { world, oasis } = await setup();
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 200);
  assert.equal(world.links[0].url, 'api/keys/link-provider-wallet-address-to-avatar-by-id');
  assert.deepEqual(world.links[0].body, {
    WalletId: '00000000-0000-0000-0000-000000000000', AvatarId: 'buyer-avatar', ProviderType: 'SolanaOASIS', WalletAddress: H.BUYER
  });
  assert.equal(world.mints[0].SendToAvatarAfterMintingId, 'buyer-avatar');
  assert.equal(world.mints[0].MintedByAvatarId, 'buyer-avatar');
});

test('a new buyer is registered, linked and sent an activation link', async () => {
  const { world, oasis } = await setup({}, { noAvatar: true, canRegister: true });
  const res = await call(oasis, { orderId: 'o1' });
  assert.equal(res.code, 200);
  assert.equal(res.body.avatarCreated, true);
  assert.equal(world.links[0].body.AvatarId, 'new-avatar');
  assert.match((await stored(world)).avatarActivationUrl, /activate\.html/);
});

test('a refused link mints nothing and leaves the order paid and retryable', async () => {
  const { world, oasis } = await setup({}, { noAvatar: true, canRegister: true, refuseLink: 'Unauthorized.' });
  const res = await call(oasis, { orderId: 'o1' });
  assert.equal(res.code, 500);
  assert.match(res.body.error, /could not be linked.*payment is safe/i);
  assert.equal(world.mints.length, 0);
  const order = await stored(world);
  assert.equal(order.status, 'paid');
  assert.match(order.lastMintError, /could not be linked/);
  assert.ok(['0', null].includes(await world.redis.get('mint_count:supporter')));

  // The later attempt finds the avatar made the first time and keeps its activation link.
  const link = order.avatarActivationUrl;
  Object.assign(world, { refuseLink: null, noAvatar: false });
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 200);
  const minted = await stored(world);
  assert.equal(minted.status, 'minted');
  assert.equal(minted.avatarActivationUrl, link);
  assert.equal(minted.lastMintError, undefined);
});

test('no buyer avatar means nothing is minted, never to the platform avatar', async () => {
  const { world, oasis } = await setup({}, { noAvatar: true });
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 500);
  assert.equal(world.links.length, 0);
  assert.equal(world.mints.length, 0);
  assert.equal((await stored(world)).status, 'paid');
});

test('an order without an email is refused before anything is taken', async () => {
  const { world, oasis } = await setup({ email: '' });
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 400);
  assert.equal(await world.redis.get('mint_count:supporter'), null);
});

test('a paid order stuck after a refused mint is linked and minted by the admin retry', async () => {
  const { world, oasis } = await setup({ status: 'mint_unknown', mintUnknownAt: Date.now() - 3600e3, mintStartedAt: Date.now() - 3600e3 });
  setEnv({ ADMIN_PASSWORD: 'admin-test' });
  const res = await call(oasis, { orderId: 'o1', action: 'retry-mint', password: 'admin-test', walletChecked: true });
  assert.equal(res.code, 200);
  assert.equal(world.links.length, 1);
  assert.equal(world.mints.length, 1);
  assert.equal((await stored(world)).status, 'minted');
});

test('no card or SOL order is created, and nothing charged, without an email', async () => {
  const { createCardOrder, createSolOrder } = require('../lib/orders');
  const charged = [];
  const stripe = { paymentIntents: { create: async (p) => { charged.push(p); return { id: 'pi', client_secret: 's' }; } } };
  const redis = new H.FakeRedis();
  const body = { tier: 'supporter', wallet: H.BUYER };
  const card = await createCardOrder({ redis, stripe, prefix: '', body, uuid: () => 'c1' });
  const sol = await createSolOrder({ redis, prefix: '', body, treasury: H.TREASURY, getSolPriceUSD: async () => 100, uuid: () => 's1' });
  assert.deepEqual([card.status, sol.status], [400, 400]);
  assert.equal(charged.length, 0);
  assert.equal(await redis.get('order:c1'), null);
});

test('a wallet already linked to the avatar is linked again without harm on the next attempt', async () => {
  const { world, oasis } = await setup({}, { failMints: 1, failStatus: 403 });
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 500);
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 200);
  assert.equal(world.links.length, 2);
  assert.equal((await stored(world)).status, 'minted');
});
