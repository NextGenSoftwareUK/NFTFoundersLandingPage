// The 10-minute job: a SOL payment whose tab was closed settles, and the owner hears once about an unfinished order.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { createHandler } = require('../api/reconcile-orders');

const { MEMO_PROGRAM_ID: MEMO } = require('../lib/verifySolTx');
const NOW = Date.now();
const MIN = 60 * 1000;
const solOrder = (over = {}) => ({
  orderId: 'o-sol', type: 'sol', tier: 'supporter', status: 'pending', used: false, wallet: H.BUYER, treasury: H.TREASURY,
  lamports: 5, email: 'buyer@example.test', createdAt: NOW - 30 * MIN, ...over
});

function setup(orders, { pages = [[]], verdict = { ok: true }, now = NOW, prefix = '' } = {}) {
  const w = { redis: new H.FakeRedis(), mails: [], asked: [], checked: [], now };
  w.run = async (over = {}) => {
    await w.redis.del(`${prefix}reconcile:lock`);
    const out = {};
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, end() { return this; } };
    await createHandler({
      env: prefix ? { TEST_MODE: 'true' } : {}, getRedis: async () => w.redis, now: () => w.now, toPublicKey: String,
      connectionFor: () => ({
        getParsedTransaction: async () => ({ transaction: { message: { accountKeys: [{ pubkey: H.TREASURY }] } }, meta: { preBalances: [1], postBalances: [3] } }),
      }),
      historyFor: (cluster) => ({
        getSignaturesForAddress: async (address, options, commitment) => { if (address === MEMO) return w.noHistory ? [] : [{}]; w.asked.push({ cluster, address, ...options, commitment }); return pages[w.asked.length - 1] || []; }
      }),
      verify: async (args) => { w.checked.push(args); return typeof verdict === 'function' ? verdict(args) : verdict; },
      mailOwner: async (mail) => { w.mails.push(mail); return true; }, ...over
    })({ method: 'GET' }, res);
    return out;
  };
  w.order = async (id) => JSON.parse(await w.redis.get(`${prefix}order:${id}`));
  return Promise.all(orders.map((o) => w.redis.set(`${prefix}order:${o.orderId}`, JSON.stringify(o), { EX: 60 }))).then(() => w);
}
const paidTx = (id, over = {}) => ({ signature: `sig-${id}`, err: null, memo: `[5] ${id}`, blockTime: NOW / 1000, ...over });

test('a SOL payment is settled after its tab was closed, by the same checks as the page', async () => {
  const w = await setup([solOrder()], { pages: [[paidTx('other'), paidTx('o-sol', { signature: 'failed', err: {} }), paidTx('o-sol')]] });
  const out = await w.run();
  assert.deepEqual(out, { status: 200, body: { success: true } });
  const order = await w.order('o-sol');
  assert.deepEqual([order.status, order.signature], ['paid', 'sig-o-sol']);
  assert.equal(await w.redis.ttl('order:o-sol'), -1); // a paid order never expires
  assert.equal(w.checked.length, 1);
  assert.deepEqual([w.checked[0].expectedLamports, w.checked[0].expectedSender, w.checked[0].expectedMemo], [5, H.BUYER, 'o-sol']);
  assert.deepEqual([w.asked[0].cluster, w.asked[0].address, w.asked[0].commitment], ['mainnet-beta', H.TREASURY, 'finalized']);
});

test('older treasury transactions are read page by page', async () => {
  const full = Array.from({ length: 1000 }, (_, i) => paidTx(`x${i}`));
  const w = await setup([solOrder()], { pages: [full, [paidTx('o-sol')]] });
  await w.run();
  assert.equal(w.asked[1].before, 'sig-x999');
  assert.equal((await w.order('o-sol')).status, 'paid');
});

test('test mode reads test orders on devnet only', async () => {
  const w = await setup([solOrder()], { pages: [[paidTx('o-sol')]], prefix: 'test:' });
  await w.run();
  assert.equal(w.asked[0].cluster, 'devnet');
  assert.equal((await w.order('o-sol')).status, 'paid');
});

test('SOL that cannot settle its order is reported once and the order is kept', async () => {
  const w = await setup([solOrder()], { pages: [[paidTx('o-sol')], [paidTx('o-sol')]], verdict: { ok: false, error: 'Payment was made after the window closed' } });
  await w.run(); await w.run();
  assert.equal(w.mails.length, 1);
  assert.match(w.mails[0].html, /window closed\. sig-o-sol: received 0\.000000002 SOL \(the order&#39;s price is 0\.000000005 SOL\)/);
  assert.equal((await w.order('o-sol')).status, 'pending');
  assert.equal(await w.redis.ttl('order:o-sol'), -1);
});

test('a payment that cannot be checked yet is left for the next run, with no email', async () => {
  for (const verdict of [{ ok: false, pending: true }, { ok: false, retry: true }]) {
    const w = await setup([solOrder()], { pages: [[paidTx('o-sol')]], verdict });
    await w.run();
    assert.equal(w.mails.length, 0);
    assert.equal((await w.order('o-sol')).ownerToldAt, undefined);
  }
});

test('the owner is told once about a paid or half-minted order after 15 minutes, and not before', async () => {
  const base = { type: 'card', tier: 'core', used: false, createdAt: NOW - 60 * MIN };
  const w = await setup([
    { ...base, orderId: 'paid-old', status: 'paid', paidAt: NOW - 16 * MIN, lastMintError: '<b>x</b>' },
    { ...base, orderId: 'paid-new', status: 'paid', paidAt: NOW - 14 * MIN },
    { ...base, orderId: 'stopped', status: 'minting', mintStartedAt: NOW - 16 * MIN },
    { ...base, orderId: 'running', status: 'minting', mintStartedAt: NOW - 2 * MIN },
    { ...base, orderId: 'done', status: 'minted', used: true },
    { ...base, orderId: 'unpaid', status: 'pending' }
  ]);
  await w.run(); await w.run();
  assert.equal(w.mails.length, 2);
  const text = w.mails.map((m) => m.html).join();
  assert.match(text, /paid-old/); assert.match(text, /stopped/);
  assert.doesNotMatch(text, /<b>x/);
  assert.equal(w.asked.length, 0); // no SOL order was waiting, so the chain was not read
  w.now = NOW + 5 * MIN;
  await w.run();
  assert.equal(w.mails.length, 3);
});

test('noting that the owner was told never undoes a mint that finished meanwhile', async () => {
  const w = await setup([{ orderId: 'p', type: 'card', tier: 'core', used: false, status: 'paid', paidAt: NOW - 20 * MIN, createdAt: NOW }]);
  await w.run({ mailOwner: async () => { await w.redis.set('order:p', JSON.stringify({ orderId: 'p', status: 'minted', used: true, mintTx: 'M' })); return true; } });
  const order = await w.order('p');
  assert.deepEqual([order.status, order.used, order.mintTx], ['minted', true, 'M']);
});

test('a chain failure or a failed email changes nothing and is tried again', async () => {
  const w = await setup([solOrder(), { orderId: 'p', type: 'card', tier: 'core', used: false, status: 'paid', paidAt: NOW - 20 * MIN }]);
  const down = () => ({ getSignaturesForAddress: async () => { throw new Error('rpc down'); } });
  await w.run({ historyFor: down, mailOwner: async () => { throw new Error('mail down'); } });
  assert.equal((await w.order('o-sol')).status, 'pending');
  assert.equal((await w.order('p')).ownerToldAt, undefined);
  await w.run({ historyFor: down });
  assert.equal(w.mails.length, 1);
});

test('the job runs at most once at a time and only answers GET', async () => {
  const w = await setup([]);
  const redis = w.redis;
  assert.equal((await w.run({ getRedis: async () => { await redis.set('reconcile:lock', '1'); return redis; } })).body.skipped, true);
  const res = { status(c) { this.code = c; return this; }, end() {} };
  await createHandler({})({ method: 'POST' }, res);
  assert.equal(res.code, 405);
});

test('two paid orders for the last place: one mints, the other is kept, explained and reported', async () => {
  const { mintPaidOrder } = require('../lib/mint');
  const redis = new H.FakeRedis();
  await redis.set('mint_count:genesis', '19');
  const told = [];
  const deps = { prepare: async () => {}, mint: async () => ({ txHash: 'M', sendTx: 'S' }), onProblem: async (o, reason) => told.push([o.orderId, reason]) };
  for (const orderId of ['a', 'b']) await redis.set(`order:${orderId}`, JSON.stringify({ orderId, type: 'card', tier: 'genesis', status: 'paid', used: false, wallet: H.BUYER }));
  const [a, b] = [await mintPaidOrder({ redis, prefix: '', orderId: 'a', deps }), await mintPaidOrder({ redis, prefix: '', orderId: 'b', deps })];
  assert.equal(a.status, 200);
  assert.equal(b.status, 409);
  assert.match(b.body.error, /payment is safe/);
  assert.equal(await redis.get('mint_count:genesis'), '20');
  const kept = JSON.parse(await redis.get('order:b'));
  assert.equal(kept.status, 'paid');
  assert.match(kept.lastMintError, /refund/);
  assert.equal(told.length, 1);
  assert.equal(told[0][0], 'b');
});

test('a second payment for a settled order is reported once', async () => {
  const w = await setup([solOrder({ status: 'minted', used: true, signature: 'sig-o-sol' })], { pages: [[paidTx('o-sol'), paidTx('o-sol', { signature: 'twice' })], [paidTx('o-sol', { signature: 'twice' })]] });
  await w.run(); await w.run();
  assert.equal(w.mails.length, 1);
  assert.match(w.mails[0].html, /twice: received 0\.000000002 SOL/);
  assert.equal(w.checked.length, 0);
  assert.equal((await w.order('o-sol')).status, 'minted');
});

test('a new problem on an order the owner already heard about is reported again', async () => {
  const w = await setup([{ orderId: 'p', type: 'card', tier: 'core', used: false, status: 'minting', mintStartedAt: NOW - 20 * MIN, ownerToldAt: NOW - 60 * MIN, ownerToldFor: 'paid' }]);
  await w.run(); await w.run();
  assert.equal(w.mails.length, 1);
});

test('a chain that never answers does not stop the owner being told', async () => {
  const w = await setup([solOrder(), { orderId: 'p', type: 'card', tier: 'core', used: false, status: 'paid', paidAt: NOW - 20 * MIN }]);
  await w.run({ chainBudgetMs: 20, historyFor: () => ({ getSignaturesForAddress: () => new Promise(() => {}) }) });
  assert.equal(w.mails.length, 1);
});

test('a payment the page reported is settled even when the service has no history', async () => {
  const w = await setup([solOrder()], { verdict: (args) => (args.signature === 'claimed' ? { ok: true } : { ok: false, error: 'no' }) });
  w.noHistory = true;
  await w.redis.set('sol_claim:o-sol', 'claimed');
  await w.run();
  const order = await w.order('o-sol');
  assert.deepEqual([order.status, order.signature], ['paid', 'claimed']);
});

test('a refused claim is not reported on its own, because anyone could have sent it', async () => {
  const w = await setup([solOrder()], { verdict: { ok: false, error: 'Transaction memo does not name this order' } });
  await w.redis.set('sol_claim:o-sol', 'someone-elses');
  await w.run();
  assert.equal(w.mails.length, 0);
  assert.equal((await w.order('o-sol')).status, 'pending');
});

test('the owner hears once when history cannot be read three runs in a row', async () => {
  const w = await setup([solOrder()]);
  w.noHistory = true;
  await w.run(); await w.run();
  assert.equal(w.mails.length, 0);
  await w.run(); await w.run();
  assert.equal(w.mails.length, 1);
  assert.match(w.mails[0].subject, /cannot check SOL payments/);
  w.noHistory = false;
  await w.run();
  assert.equal(await w.redis.get('reconcile:history-failures'), null);
});

test('a payment that is not final yet is remembered by the server, a refused one is not', async () => {
  const { verifySolOrderPayment } = require('../lib/payments');
  for (const [verdict, kept] of [[{ ok: false, pending: true }, 's'], [{ ok: false, retry: true }, 's'], [{ ok: false, error: 'no' }, null]]) {
    const w = await setup([solOrder()]);
    await verifySolOrderPayment({ redis: w.redis, prefix: '', signature: 's', orderId: 'o-sol', verify: async () => verdict });
    assert.equal(await w.redis.get('sol_claim:o-sol'), kept);
  }
});

test('mainnet history comes from the public service, everything else from the shop service', () => {
  const { solConnection, solHistoryConnection } = require('../lib/verifySolTx');
  assert.equal(solHistoryConnection('mainnet-beta').rpcEndpoint, 'https://api.mainnet-beta.solana.com');
  assert.equal(solHistoryConnection('devnet').rpcEndpoint, solConnection('devnet').rpcEndpoint);
});
