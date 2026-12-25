// A paid order counts as minted only when OASIS confirms both the mint and the delivery to the buyer.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv, call } = require('./harness');
const { MINT_LOCK_TTL_SECONDS } = require('../lib/mint');
const { createCardOrder, createSolOrder } = require('../lib/orders');
const R = require('../admin-render');

const realFetch = global.fetch;
const savedEnv = { ...process.env };
test.afterEach(() => {
  global.fetch = realFetch;
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

const ADMIN = 'admin-secret';
const OWNER = 'owner@example.test';
const BUYER_EMAIL = 'buyer@example.test';
const paidOrder = () => ({
  orderId: 'o1', type: 'card', tier: 'supporter', status: 'paid', used: false,
  wallet: H.BUYER, priceUSD: 149, email: BUYER_EMAIL, createdAt: Date.now()
});
const reply = (mint, send, isError = false) => ({
  isError, message: isError ? 'delivery was not established' : undefined, raw: {},
  result: { web3NFTs: [{ mintTransactionHash: mint, sendNFTTransactionHash: send }] }
});

async function setup(world = makeWorld()) {
  setEnv({ ADMIN_PASSWORD: ADMIN });
  process.env.OWNER_NOTIFICATION_EMAIL = OWNER;
  global.fetch = world.fetch;
  await world.redis.set('order:o1', JSON.stringify(paidOrder()));
  return { world, oasis: world.handler('api/oasis.js'), config: world.handler('api/config.js') };
}
const readOrder = async (world) => JSON.parse(await world.redis.get('order:o1'));
const mailTo = (world, address) => world.mails.filter((m) => JSON.stringify(m.body && m.body.to).includes(address));

test('an NFT that was made but not sent is never reported as delivered, and is never minted again', async () => {
  for (const send of [undefined, null, '', 'Error: send failed']) {
    const world = makeWorld();
    world.mintReply = reply('MINTTX', send, true);
    const { oasis, config } = await setup(world);
    const res = await call(oasis, { orderId: 'o1' });
    assert.equal(res.code, 202);
    let order = await readOrder(world);
    assert.equal(order.status, 'mint_unknown');
    assert.equal(order.mintTx, 'MINTTX');
    assert.equal(mailTo(world, BUYER_EMAIL).length, 0);
    assert.equal(mailTo(world, OWNER).length, 1);
    assert.match(JSON.stringify(mailTo(world, OWNER)[0].body), /not delivered to/);

    // Long after the last request, a retry is still refused and its place cannot be given away.
    await world.redis.del('mintlock:o1');
    for (const k of ['mintUnknownAt', 'mintStartedAt']) order[k] -= (MINT_LOCK_TTL_SECONDS + 1) * 1000;
    await world.redis.set('order:o1', JSON.stringify(order));
    const retry = await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1', walletChecked: true });
    assert.equal(retry.code, 409);
    assert.match(retry.body.error, /already exists/);
    assert.equal((await call(config, { action: 'delete-order', password: ADMIN, orderId: 'o1', place: 'release' })).code, 409);
    assert.equal(world.mints.length, 1);

    assert.equal((await call(config, { action: 'mark-minted', password: ADMIN, orderId: 'o1' })).code, 200);
    order = await readOrder(world);
    assert.equal(order.status, 'minted');
    assert.equal(order.mintTx, 'MINTTX');
  }
});

test('an answer without any transaction is not a mint, even when it reports no error', async () => {
  for (const mintReply of [reply(undefined, undefined), reply('error: x', 'SENDTX'), { isError: false, raw: {} }]) {
    const world = makeWorld();
    world.mintReply = mintReply;
    const { oasis } = await setup(world);
    assert.equal((await call(oasis, { orderId: 'o1' })).code, 202);
    const order = await readOrder(world);
    assert.equal(order.status, 'mint_unknown');
    assert.equal(order.mintTx, undefined);
    assert.equal(mailTo(world, BUYER_EMAIL).length, 0);
  }
});

test('both transactions make a mint, also when OASIS reports an error saving its record', async () => {
  for (const isError of [false, true]) {
    const world = makeWorld();
    world.mintReply = reply('MINTTX', 'SENDTX', isError);
    const { oasis } = await setup(world);
    assert.equal((await call(oasis, { orderId: 'o1' })).code, 200);
    const order = await readOrder(world);
    assert.deepEqual([order.status, order.mintTx, order.sendTx], ['minted', 'MINTTX', 'SENDTX']);
    assert.equal(mailTo(world, BUYER_EMAIL).length, 1);
  }
});

test('a refused mint tells the owner, and the buyer sees no internal detail', async () => {
  const world = makeWorld();
  world.mintReply = { isError: true, statusCode: 403, message: 'refused by https://internal.invalid' };
  const { oasis } = await setup(world);
  const res = await call(oasis, { orderId: 'o1' });
  assert.equal(res.code, 500);
  assert.doesNotMatch(JSON.stringify(res.body), /internal\.invalid/);
  assert.match(res.body.error, /payment is safe/);
  assert.equal((await readOrder(world)).status, 'paid');
  assert.equal(mailTo(world, OWNER).length, 1);
});

test('a sold-out tier takes no order: no payment is created and no discount code is used', async () => {
  const redis = new H.FakeRedis();
  await redis.set('mint_count:genesis', '20');
  const never = () => { throw new Error('must not be reached'); };
  const body = { tier: 'genesis', wallet: H.BUYER, email: BUYER_EMAIL };
  const card = await createCardOrder({ redis, stripe: { paymentIntents: { create: never } }, prefix: '', body, uuid: never });
  const sol = await createSolOrder({ redis, prefix: '', body, treasury: H.TREASURY, getSolPriceUSD: never, uuid: never });
  for (const out of [card, sol]) { assert.equal(out.status, 409); assert.match(out.body.error, /sold out/); }
});

test('the admin page offers a mint for a paid order, and no retry when the NFT exists', () => {
  const render = (orders) => R.renderOrderRows(orders, String, Date.now());
  const paid = render([paidOrder()]);
  assert.match(paid, /data-action="mint-paid"/);
  const made = render([{ ...paidOrder(), status: 'mint_unknown', mintTx: 'MINTTX' }]);
  assert.match(made, /data-action="mark-minted"/);
  assert.doesNotMatch(made, /data-action="(retry-mint|mint-paid)"/);
  assert.match(render([{ ...paidOrder(), status: 'mint_unknown' }]), /data-action="retry-mint"/);
});

test('a buyer who has paid can reopen the shop while new orders are closed', () => {
  const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8');
  const condition = /function openModal\(tier\) \{[^{]*?if \((.*)\) \{/.exec(page)[1];
  const closed = (open, card, sol) => new Function('MINT_OPEN', 'loadFiatSession', 'loadSolPayment', `return !!(${condition});`)(open, () => card, () => sol);
  assert.equal(closed(true, null, null), false);
  assert.equal(closed(false, null, null), true);
  assert.equal(closed(false, null, { orderId: 'o1' }), true); // created, not paid
  assert.equal(closed(false, { paymentIntentId: 'pi_1' }, null), false);
  assert.equal(closed(false, null, { signature: 's1' }), false);
});

test('a mint keeps the mint address on the order and reports the sale; a failed report changes nothing for the buyer', async () => {
  const mintAddress = 'So11111111111111111111111111111111111111112';
  for (const reportFails of [false, true]) {
    const world = makeWorld();
    world.mintReply = reply('MINTTX', 'SENDTX');
    world.mintReply.result.web3NFTs[0].nftTokenAddress = mintAddress;
    const { oasis } = await setup(world);
    process.env.OASIS_SHOP_KEY_LIVE = 'k'.repeat(40);
    const sales = [];
    global.fetch = async (url, init) => {
      if (!String(url).endsWith('/api/founders/sales')) return world.fetch(url, init);
      sales.push(JSON.parse(init.body));
      if (reportFails) throw new Error('down');
      return { ok: true, status: 200, json: async () => ({ isError: false, result: true }) };
    };
    try {
      const res = await call(oasis, { orderId: 'o1' });
      assert.equal(res.code, 200);
      assert.equal((await readOrder(world)).mintAddress, mintAddress);
      assert.equal(sales.length, 1);
      assert.equal(sales[0].mintAddress, mintAddress);
      assert.equal(await world.redis.get('sale_reported:o1') === null, reportFails);
    } finally {
      delete process.env.OASIS_SHOP_KEY_LIVE;
    }
  }
});

test('a retry that mints again with no address drops the earlier address; an admin can enter one', async () => {
  const mintAddress = 'So11111111111111111111111111111111111111112';
  const world = makeWorld();
  world.mintReply = reply('NEWTX', 'SENDTX');
  const { oasis, config } = await setup(world);
  const past = Date.now() - (MINT_LOCK_TTL_SECONDS + 1) * 1000;
  await world.redis.set('order:o1', JSON.stringify({ ...paidOrder(), status: 'mint_unknown', mintAddress, mintUnknownAt: past }));
  assert.equal((await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1', walletChecked: true })).code, 200);
  assert.equal((await readOrder(world)).mintAddress, undefined);
  await world.redis.del('mintlock:o1'); // held for a while after a mint
  assert.equal((await call(config, { action: 'set-mint-address', password: ADMIN, orderId: 'o1', mintAddress: 'bad' })).code, 400);
  assert.equal((await call(config, { action: 'set-mint-address', password: ADMIN, orderId: 'o1', mintAddress, confirmed: true })).code, 200);
  assert.equal((await readOrder(world)).mintAddress, mintAddress);
});
