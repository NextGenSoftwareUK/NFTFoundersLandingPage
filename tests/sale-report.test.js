// Reporting minted orders to OASIS, with stand-ins for Redis and the network.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { reportSale, reportPendingSales, mintCreatedBy } = require('../lib/saleReport');
const { markOrderMinted, deleteOrder, setMintAddress } = require('../lib/mint');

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

const tx = (...mints) => ({
  meta: { err: null, innerInstructions: [{ instructions: mints.map((mint) => ({ program: 'spl-token', parsed: { type: 'initializeMint2', info: { mint } } })) }] },
  transaction: { message: { instructions: [] } }
});

test('an old order with only its mint transaction is reported; an unclear transaction is not, and the owner is told once', async () => {
  const other = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  for (const [found, sent] of [[tx(MINT), 1], [tx(), 0], [tx(MINT, other), 0]]) {
    const redis = await seed(order({ mintAddress: undefined, mintTx: 'T', saleNeedsMintAddress: true }));
    const { calls, fetchImpl } = net();
    const told = [];
    const run = () => reportPendingSales({
      redis, prefix: '', env: ENV, fetchImpl, tell: async (mail) => told.push(mail),
      connectionFor: () => ({ getParsedTransaction: async () => found })
    });
    assert.equal((await run()).sent, sent);
    await run();
    assert.equal(calls.length, sent);
    assert.equal(told.length, sent ? 0 : 1);
    assert.equal(JSON.parse(await redis.get('order:o1')).mintAddress, sent ? MINT : undefined);
  }
});

test('a transaction that cannot be read yet is tried again without telling anyone', async () => {
  const redis = await seed(order({ mintAddress: undefined, mintTx: 'T', mintedAt: Date.now() }));
  const told = [];
  await reportPendingSales({
    redis, prefix: '', env: ENV, fetchImpl: net().fetchImpl, tell: async (mail) => told.push(mail),
    connectionFor: () => ({ getParsedTransaction: async () => { throw new Error('down'); } })
  });
  assert.equal(told.length, 0);
});

test('a refused sale emails the owner once', async () => {
  const redis = await seed(order());
  const told = [];
  const { fetchImpl } = net(answer(400, { isError: true }));
  for (let i = 0; i < 2; i++) await reportPendingSales({ redis, prefix: '', env: ENV, fetchImpl, tell: async (mail) => told.push(mail) });
  assert.equal(told.length, 1);
});

test('an old address never stays on an order with another mint transaction', async () => {
  for (const [mintTx, kept] of [['OTHER', undefined], [undefined, MINT], ['FIRST', MINT]]) {
    const redis = await seed(order({ status: 'mint_unknown', used: false, mintTx: 'FIRST' }));
    const out = await markOrderMinted({ redis, prefix: '', orderId: 'o1', mintTx });
    assert.equal(out.order.mintAddress, kept);
  }
});

test('deleting a minted order whose sale was not accepted needs a confirmation', async () => {
  const redis = await seed(order());
  const first = await deleteOrder({ redis, prefix: '', orderId: 'o1' });
  assert.equal(first.status, 409);
  assert.equal(first.body.confirmUnreported, true);
  assert.equal((await deleteOrder({ redis, prefix: '', orderId: 'o1', confirmUnreported: true })).status, 200);
  await redis.set('order:o1', JSON.stringify(order()));
  await redis.set('sale_reported:o1', '1');
  assert.equal((await deleteOrder({ redis, prefix: '', orderId: 'o1' })).status, 200);
});

test('an entered address must match a clear mint transaction; otherwise it needs a confirmation', async () => {
  const other = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const set = async (found, mintAddress, confirmed) => {
    const redis = await seed(order({ mintAddress: undefined, mintTx: 'T' }));
    const out = await setMintAddress({
      redis, prefix: '', orderId: 'o1', mintAddress, confirmed,
      connection: () => ({ getParsedTransaction: async () => { if (found instanceof Error) throw found; return found; } })
    });
    assert.equal(await redis.get('mintlock:o1'), null);
    return { out, saved: JSON.parse(await redis.get('order:o1')).mintAddress };
  };
  assert.equal((await set(tx(MINT), MINT)).saved, MINT);
  assert.equal((await set(tx(MINT), other, true)).saved, undefined);
  const unread = await set(new Error('down'), other);
  assert.equal(unread.out.body.confirmAddress, true);
  assert.equal(unread.saved, undefined);
  assert.equal((await set(new Error('down'), other, true)).saved, other);
});

test('a chain read that hangs is given up', async () => {
  assert.equal(await mintCreatedBy({ getParsedTransaction: () => new Promise(() => {}) }, 'T', 20), undefined);
});

test('a transaction still unreadable after a day is told to the owner once', async () => {
  const redis = await seed(order({ mintAddress: undefined, mintTx: 'T', mintedAt: 1000 }));
  const told = [];
  const run = (now) => reportPendingSales({
    redis, prefix: '', env: ENV, fetchImpl: net().fetchImpl, now: () => now, tell: async (mail) => told.push(mail),
    connectionFor: () => ({ getParsedTransaction: async () => null })
  });
  await run(2000);
  assert.equal(told.length, 0);
  await run(1000 + 24 * 60 * 60 * 1000);
  await run(1000 + 25 * 60 * 60 * 1000);
  assert.equal(told.length, 1);
});
