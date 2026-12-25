// The mint request carries one key per order, and the admin retry needs the wallet check.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv, call } = require('./harness');
const { buildMintPayload } = require('../lib/mint');
const R = require('../admin-render');

const realFetch = global.fetch;
const savedEnv = { ...process.env };
test.afterEach(() => {
  global.fetch = realFetch;
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

const order = (extra) => ({
  orderId: 'o1', type: 'card', tier: 'supporter', status: 'mint_unknown', used: false, wallet: H.BUYER,
  email: 'buyer@example.test', createdAt: Date.now(), mintUnknownAt: Date.now() - 3600e3, mintStartedAt: Date.now() - 3600e3, ...extra
});

test('every attempt for an order sends the order id as its key', () => {
  assert.equal(buildMintPayload(order()).IdempotencyKey, 'o1');
  assert.equal(buildMintPayload(order()).IdempotencyKey, 'o1');
  assert.equal(buildMintPayload(order({ orderId: 'o2' })).IdempotencyKey, 'o2');
});

test('the admin retry is refused without the wallet check, and nothing is sent', async () => {
  setEnv({ ADMIN_PASSWORD: 'admin-secret' });
  const world = makeWorld();
  global.fetch = world.fetch;
  await world.redis.set('order:o1', JSON.stringify(order()));
  const oasis = world.handler('api/oasis.js');
  for (const walletChecked of [undefined, false, 'true']) {
    const res = await call(oasis, { action: 'retry-mint', password: 'admin-secret', orderId: 'o1', walletChecked });
    assert.equal(res.code, 400);
  }
  assert.equal(world.mints.length, 0);
  const res = await call(oasis, { action: 'retry-mint', password: 'admin-secret', orderId: 'o1', walletChecked: true });
  assert.equal(res.code, 200);
  assert.equal(world.mints.length, 1);
  assert.equal(world.mints[0].IdempotencyKey, 'o1');
});

test('an undecided order shows the buyer wallet, an explorer link for the network, and the check box', () => {
  const fmt = (t) => String(t || '');
  const live = R.renderOrderRows([order()], fmt, undefined, 'mainnet-beta');
  assert.ok(live.includes(`https://solscan.io/account/${H.BUYER}"`));
  assert.match(live, /id="retry-checked-o1"/);
  assert.ok(R.renderOrderRows([order()], fmt, undefined, 'devnet').includes(`account/${H.BUYER}?cluster=devnet`));
  assert.doesNotMatch(R.renderOrderRows([order({ mintTx: 'TX' })], fmt), /retry-checked/);
});

test('the check box and the refusal both name the buyer wallet and the minting wallet', async () => {
  const html = R.renderOrderRows([order()], (t) => String(t || ''), undefined, 'mainnet-beta');
  assert.ok(html.includes("I checked the buyer's wallet and the OASIS minting wallet, and the NFT for this order is in neither."));
  setEnv({ ADMIN_PASSWORD: 'admin-secret' });
  const world = makeWorld();
  global.fetch = world.fetch;
  await world.redis.set('order:o1', JSON.stringify(order()));
  const res = await call(world.handler('api/oasis.js'), { action: 'retry-mint', password: 'admin-secret', orderId: 'o1' });
  assert.equal(res.body.error, "Check the buyer's wallet and the OASIS minting wallet, and confirm both, before retrying the mint.");
});
