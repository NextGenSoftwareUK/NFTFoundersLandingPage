// Reporting minted orders to OASIS, with stand-ins for Redis and the network.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { reportSale, reportPendingSales } = require('../lib/saleReport');
const { markOrderMinted } = require('../lib/mint');

const MINT = 'So11111111111111111111111111111111111111112';
const ENV = { OASIS_API_URL_LIVE: 'https://oasis.invalid/', OASIS_SHOP_KEY_LIVE: 'k'.repeat(40) };
const order = (extra = {}) => ({
  orderId: 'o1', status: 'minted', used: true, tier: 'core', mintAddress: MINT, email: 'buyer@example.invalid', wallet: 'w', ...extra
});
const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
const net = (...answers) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return next || answer(200, { isError: false, result: true });
  };
  return { calls, fetchImpl };
};
const seed = async (...orders) => {
  const redis = new H.FakeRedis();
  for (const o of orders) await redis.set(`order:${o.orderId}`, JSON.stringify(o));
  return redis;
};

test('a minted order is sent once, with no buyer details, and leaves the order unchanged', async () => {
  const redis = await seed(order());
  const { calls, fetchImpl } = net();
  assert.equal(await reportSale({ redis, prefix: '', order: order(), env: ENV, fetchImpl }), 'sent');
  assert.equal(await reportSale({ redis, prefix: '', order: order(), env: ENV, fetchImpl }), 'skipped');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://oasis.invalid/api/founders/sales');
  assert.equal(calls[0].init.headers['X-OASIS-Shop-Key'], ENV.OASIS_SHOP_KEY_LIVE);
  assert.deepEqual(JSON.parse(calls[0].init.body), { orderId: 'o1', mintAddress: MINT, tier: 'core', network: 'mainnet' });
  assert.equal(await redis.get('order:o1'), JSON.stringify(order()));
});

test('without a key nothing is sent; the sale goes once the key is set', async () => {
  const redis = await seed(order());
  const { calls, fetchImpl } = net();
  const env = { OASIS_API_URL_LIVE: ENV.OASIS_API_URL_LIVE };
  assert.equal(await reportSale({ redis, prefix: '', order: order(), env, fetchImpl }), 'held');
  await reportPendingSales({ redis, prefix: '', env, fetchImpl });
  assert.equal(calls.length, 0);
  assert.equal((await reportPendingSales({ redis, prefix: '', env: ENV, fetchImpl })).sent, 1);
});

test('a failed send is kept and sent again, and never throws', async () => {
  for (const failure of [new Error('down'), answer(401, { isError: true }), answer(200, { isError: true }), answer(503, null)]) {
    const redis = await seed(order());
    const { fetchImpl } = net(failure, null);
    assert.equal(await reportSale({ redis, prefix: '', order: order(), env: ENV, fetchImpl }), 'unavailable');
    assert.equal((await reportPendingSales({ redis, prefix: '', env: ENV, fetchImpl })).sent, 1);
  }
});

test('a refused sale does not hold up the others; unpaid and address-less orders are not sent', async () => {
  const redis = await seed(order(), order({ orderId: 'o2' }), order({ orderId: 'o3', mintAddress: undefined }), order({ orderId: 'o4', status: 'paid' }));
  const { calls, fetchImpl } = net(answer(400, { isError: true }), null);
  const counts = await reportPendingSales({ redis, prefix: '', env: ENV, fetchImpl });
  assert.deepEqual(counts, { sent: 1, refused: 1, noAddress: 1 });
  assert.equal(calls.length, 2);
});

test('an order an admin marks minted keeps its mint address, or is recorded as needing one', async () => {
  for (const mintAddress of [MINT, undefined]) {
    const redis = await seed(order({ status: 'mint_unknown', used: false, mintAddress }));
    const out = await markOrderMinted({ redis, prefix: '', orderId: 'o1' });
    assert.equal(out.order.mintAddress, mintAddress);
    assert.equal(out.order.saleNeedsMintAddress, mintAddress ? undefined : true);
  }
});
