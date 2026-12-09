const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { verifyCardPayment, verifySolOrderPayment } = require('../lib/payments');
const { verifySolPayment } = require('../lib/verifySolTx');
const { solanaCluster, stripeSecretKey } = require('../lib/serverConfig');
const solHandler = require('../api/verify-sol-payment');
const cardHandler = require('../api/verify-card-payment');
const createCard = require('../api/createPayment');

const stripeWith = (pi) => ({ paymentIntents: { retrieve: async () => pi } });

// ---- network and account come from server configuration ----

test('solana cluster follows server configuration', () => {
  assert.equal(solanaCluster({}), 'mainnet-beta');
  assert.equal(solanaCluster({ TEST_MODE: 'true' }), 'devnet');
  assert.equal(solanaCluster({ SOLANA_CLUSTER: 'devnet', TEST_MODE: 'true' }), 'devnet');
  assert.equal(solanaCluster({ SOLANA_CLUSTER: 'mainnet-beta', TEST_MODE: 'true' }), 'mainnet-beta');
  assert.throws(() => solanaCluster({ SOLANA_CLUSTER: 'testnet' }));
});

test('devnet is refused unless the deployment is in test mode', () => {
  for (const TEST_MODE of [undefined, 'false', '0', 'TRUE', '1']) {
    assert.throws(() => solanaCluster({ SOLANA_CLUSTER: 'devnet', TEST_MODE }), /TEST_MODE/);
  }
});

test('stripe key follows server configuration', () => {
  const env = { STRIPE_SECRET_KEY_LIVE: 'sk_live_fake', STRIPE_SECRET_KEY_TEST: 'sk_test_fake' };
  assert.equal(stripeSecretKey(env), 'sk_live_fake');
  assert.equal(stripeSecretKey({ ...env, TEST_MODE: 'true' }), 'sk_test_fake');
});

test('sol verification uses the configured cluster and ignores a testMode field in the request', async () => {
  const seen = [];
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.solOrder());
  const handler = solHandler.createHandler({
    env: {}, getRedis: async () => redis,
    verify: async (args) => { seen.push(args.cluster); return { ok: false, error: 'x' }; }
  });
  const res = H.fakeRes();
  await handler({ method: 'POST', body: { signature: 's1', orderId: 'o1', testMode: true } }, res);
  assert.deepEqual(seen, ['mainnet-beta']);
});

test('card verification and creation use the configured stripe key and ignore testMode in the request', async () => {
  const keys = [];
  const env = { STRIPE_SECRET_KEY_LIVE: 'sk_live_fake', STRIPE_SECRET_KEY_TEST: 'sk_test_fake' };
  const redis = new H.FakeRedis();
  const createStripe = (k) => { keys.push(k); return { paymentIntents: { retrieve: async () => intent0(), create: async () => ({ id: 'pi_9', client_secret: 'cs' }) } }; };
  const intent0 = () => H.intent({ status: 'requires_payment_method' });
  const v = cardHandler.createHandler({ env, getRedis: async () => redis, createStripe });
  await v({ method: 'POST', body: { paymentIntentId: 'pi_1', orderId: 'c1', testMode: true } }, H.fakeRes());
  const c = createCard.createHandler({ env, getRedis: async () => redis, createStripe, uuid: () => 'u1' });
  await c({ method: 'POST', body: { tier: 'supporter', testMode: true } }, H.fakeRes());
  assert.deepEqual(keys, ['sk_live_fake', 'sk_live_fake']);
});

// ---- a payment pays one order ----

test('card: a PaymentIntent pays one order only', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.cardOrder());
  await H.putOrder(redis, H.cardOrder({ orderId: 'c2' }));
  const a = await verifyCardPayment({ redis, stripe: stripeWith(H.intent()), prefix: '', paymentIntentId: 'pi_1', orderId: 'c1' });
  assert.equal(a.status, 200);
  const b = await verifyCardPayment({ redis, stripe: stripeWith(H.intent({ metadata: { orderId: 'c2' } })), prefix: '', paymentIntentId: 'pi_1', orderId: 'c2' });
  assert.equal(b.status, 409);
  assert.equal(JSON.parse(await redis.get('order:c2')).status, 'pending');
});

test('card: the intent must carry the order id, amount and currency', async () => {
  for (const pi of [
    H.intent({ metadata: { orderId: 'other' } }),
    H.intent({ amount: 100 }),
    H.intent({ currency: 'eur' }),
    H.intent({ id: 'pi_other' }),
    H.intent({ status: 'requires_payment_method' })
  ]) {
    const redis = new H.FakeRedis();
    await H.putOrder(redis, H.cardOrder());
    const r = await verifyCardPayment({ redis, stripe: stripeWith(pi), prefix: '', paymentIntentId: pi.id, orderId: 'c1' });
    assert.ok(r.status >= 400, JSON.stringify(pi));
    assert.equal(JSON.parse(await redis.get('order:c1')).status, 'pending');
  }
});

test('card: a SOL order cannot be settled with a card payment', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.solOrder({ orderId: 'c1' }));
  const r = await verifyCardPayment({ redis, stripe: stripeWith(H.intent()), prefix: '', paymentIntentId: 'pi_1', orderId: 'c1' });
  assert.equal(r.status, 409);
});

test('sol: a signature pays one order only', async () => {
  // The chain check is stubbed to pass for both orders, so the single-use record is what refuses the second.
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.solOrder());
  await H.putOrder(redis, H.solOrder({ orderId: 'o2' }));
  const verify = async () => ({ ok: true });
  const a = await verifySolOrderPayment({ redis, verify, prefix: '', cluster: 'mainnet-beta', signature: 's1', orderId: 'o1' });
  assert.equal(a.status, 200);
  const b = await verifySolOrderPayment({ redis, verify, prefix: '', cluster: 'mainnet-beta', signature: 's1', orderId: 'o2' });
  assert.equal(b.status, 409);
  assert.equal(JSON.parse(await redis.get('order:o2')).status, 'pending');
});

test('sol: the transfer must carry exactly one memo naming the order', async () => {
  const base = { signature: 's1', expectedRecipient: H.TREASURY, expectedLamports: 5, expectedSender: H.BUYER, cluster: 'mainnet-beta' };
  const check = (memos, expectedMemo) =>
    verifySolPayment({ ...base, expectedMemo, connection: H.fakeConnection({ s1: H.transferTx({ lamports: 5, memos }) }) });
  assert.equal((await check(['o1'], 'o1')).ok, true);
  for (const memos of [[], ['o2'], ['o1', 'o1'], ['o1', 'o2'], [' o1'], ['O1']]) {
    const r = await check(memos, 'o1');
    assert.equal(r.ok, false, JSON.stringify(memos));
  }
  for (const expectedMemo of ['', undefined, null]) {
    assert.equal((await check(['o1'], expectedMemo)).ok, false, String(expectedMemo));
  }
});

test('sol: a memo from another memo program does not name the order', async () => {
  const tx = H.transferTx({ lamports: 5, memos: [] });
  tx.transaction.message.instructions.push(H.memoIx('o1', 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo'));
  const r = await verifySolPayment({
    signature: 's1', expectedRecipient: H.TREASURY, expectedLamports: 5, expectedSender: H.BUYER, expectedMemo: 'o1',
    cluster: 'mainnet-beta', connection: H.fakeConnection({ s1: tx })
  });
  assert.equal(r.ok, false);
});

test('sol: settlement checks the memo against the order id', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.solOrder({ orderId: 'o2' }));
  const connection = H.fakeConnection({ s1: H.transferTx({ lamports: 1_000_000_000, memos: ['o1'] }) });
  const r = await verifySolOrderPayment({ redis, connection, prefix: '', cluster: 'mainnet-beta', signature: 's1', orderId: 'o2' });
  assert.equal(r.status, 400);
  assert.equal(JSON.parse(await redis.get('order:o2')).status, 'pending');
  assert.equal(await redis.get('sol_sig:s1'), null);
});

test('sol: the same order and signature is idempotent', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.solOrder());
  const connection = H.fakeConnection({ s1: H.transferTx({ lamports: 1_000_000_000 }) });
  const args = { redis, connection, prefix: '', cluster: 'mainnet-beta', signature: 's1', orderId: 'o1' };
  assert.equal((await verifySolOrderPayment(args)).status, 200);
  assert.equal((await verifySolOrderPayment(args)).body.alreadyPaid, true);
});

test('sol: wrong sender, short amount and wrong recipient are refused', async () => {
  for (const tx of [
    H.transferTx({ source: H.OTHER, lamports: 1_000_000_000 }),
    H.transferTx({ lamports: 999_999_999 }),
    H.transferTx({ destination: H.OTHER, lamports: 1_000_000_000 })
  ]) {
    const redis = new H.FakeRedis();
    await H.putOrder(redis, H.solOrder());
    const r = await verifySolOrderPayment({ redis, connection: H.fakeConnection({ s1: tx }), prefix: '', cluster: 'mainnet-beta', signature: 's1', orderId: 'o1' });
    assert.equal(r.status, 400);
    assert.equal(JSON.parse(await redis.get('order:o1')).status, 'pending');
  }
});

test('sol: a card order is not settled by a zero-lamport transfer', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.cardOrder({ orderId: 'c1', treasury: H.TREASURY }));
  const connection = H.fakeConnection({ s0: H.transferTx({ lamports: 0 }) });
  const r = await verifySolOrderPayment({ redis, connection, prefix: '', cluster: 'mainnet-beta', signature: 's0', orderId: 'c1' });
  assert.equal(r.status, 409);
  assert.equal(JSON.parse(await redis.get('order:c1')).status, 'pending');
});

test('sol: a zero amount never verifies', async () => {
  const connection = H.fakeConnection({ s0: H.transferTx({ lamports: 0 }) });
  for (const expected of [0, null, undefined, 1.5]) {
    const r = await verifySolPayment({ connection, signature: 's0', expectedRecipient: H.TREASURY, expectedLamports: expected, expectedSender: H.BUYER, expectedMemo: 'o1', cluster: 'mainnet-beta' });
    assert.equal(r.ok, false);
  }
});

test('sol: a transfer not yet visible at finalized commitment gets a pending answer and leaves the order pending', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.solOrder());
  const tx = H.transferTx({ lamports: 1_000_000_000 });
  let finalized = false;
  const connection = { async getParsedTransaction(sig, opts) { return opts.commitment === 'finalized' && !finalized ? null : tx; } };
  const args = { redis, connection, prefix: '', cluster: 'mainnet-beta', signature: 's1', orderId: 'o1' };
  const first = await verifySolOrderPayment(args);
  assert.equal(first.status, 202);
  assert.equal(first.body.pending, true);
  assert.equal(first.body.success, false);
  assert.equal(JSON.parse(await redis.get('order:o1')).status, 'pending');
  finalized = true;
  assert.equal((await verifySolOrderPayment(args)).status, 200);
  assert.equal(JSON.parse(await redis.get('order:o1')).status, 'paid');
});

test('sol: transfers are read at finalized commitment and must follow the order', async () => {
  const calls = [];
  const connection = H.fakeConnection({ s1: H.transferTx({ lamports: 5, blockTime: 1000 }) }, calls);
  const r = await verifySolPayment({ connection, signature: 's1', expectedRecipient: H.TREASURY, expectedLamports: 5, expectedSender: H.BUYER, expectedMemo: 'o1', cluster: 'mainnet-beta', notBefore: Date.now() });
  assert.equal(r.ok, false);
  assert.equal(calls[0].opts.commitment, 'finalized');
});

test('sol: a chain lookup that fails is not a refusal: the answer is 503 and the order stays payable', async () => {
  const redis = new H.FakeRedis();
  await H.putOrder(redis, H.solOrder());
  const tx = H.transferTx({ lamports: 1_000_000_000 });
  let rpcDown = true;
  const connection = {
    async getParsedTransaction() { if (rpcDown) throw new Error('429 Too Many Requests'); return tx; }
  };
  const args = { redis, connection, prefix: '', cluster: 'mainnet-beta', signature: 's1', orderId: 'o1' };
  const first = await verifySolOrderPayment(args);
  assert.equal(first.status, 503, JSON.stringify(first.body));
  assert.equal(first.body.success, false);
  assert.doesNotMatch(String(first.body.error), /429/);
  assert.equal(JSON.parse(await redis.get('order:o1')).status, 'pending');
  assert.equal(await redis.get('sol_sig:s1'), null);
  rpcDown = false;
  assert.equal((await verifySolOrderPayment(args)).status, 200);
  assert.equal(JSON.parse(await redis.get('order:o1')).status, 'paid');
});
