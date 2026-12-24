// Answers to callers carry fixed, generic text. Provider messages, stack traces and raw replies stay in the server log.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv } = require('./harness');

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

const DETAIL = 'internal-detail-XYZ';

async function send(handler, body, method = 'POST') {
  const res = H.fakeRes();
  await handler({ method, body, query: {}, headers: { 'x-real-ip': '203.0.113.5' } }, res);
  return res;
}
const quiet = async (fn) => {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, saved); }
};

function setup(nft) {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  const Base = world.stubs['@oasisomniverse/web4-api'].OASISClient;
  world.stubs['@oasisomniverse/web4-api'] = {
    OASISClient: class extends Base { constructor(...a) { super(...a); this.nft = { mintNftAsync: nft }; } }
  };
  return world;
}
const paid = { orderId: 'o1', type: 'card', tier: 'supporter', status: 'paid', used: false, wallet: H.BUYER, email: 'buyer@example.com', priceUSD: 149, createdAt: Date.now() };

test('a refused mint answers with fixed text, not the provider message', async () => {
  const world = setup(async () => ({ isError: true, message: DETAIL, statusCode: 403 }));
  await world.redis.set('order:o1', JSON.stringify(paid));
  const res = await quiet(() => send(world.handler('api/oasis.js'), { orderId: 'o1' }));
  assert.equal(res.code, 500);
  assert.ok(!JSON.stringify(res.body).includes(DETAIL));
});

test('a failure inside the mint handler answers with fixed text', async () => {
  const world = setup(async () => ({ isError: false, result: { web3NFTs: [{ mintTransactionHash: 'tx1' }] }, raw: { secret: DETAIL } }));
  await world.redis.set('order:o1', JSON.stringify(paid));
  world.redis.get = async () => { throw new Error(DETAIL); };
  const res = await quiet(() => send(world.handler('api/oasis.js'), { orderId: 'o1' }));
  assert.equal(res.code, 500);
  assert.ok(!JSON.stringify(res.body).includes(DETAIL));
});

test('a successful mint answer holds no raw provider reply', async () => {
  const world = setup(async () => ({ isError: false, result: { web3NFTs: [{ mintTransactionHash: 'tx1', sendNFTTransactionHash: 'tx2' }] }, raw: { secret: DETAIL } }));
  await world.redis.set('order:o1', JSON.stringify(paid));
  const res = await quiet(() => send(world.handler('api/oasis.js'), { orderId: 'o1' }));
  assert.equal(res.code, 200);
  assert.ok(!JSON.stringify(res.body).includes(DETAIL));
  assert.equal(res.body.mintTx, 'tx1');
  assert.equal(res.body.sendTx, 'tx2');
});

test('a failure in the mail handler answers with fixed text', async () => {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  world.redis.get = async () => { throw new Error(DETAIL); };
  const res = await quiet(() => send(world.handler('api/sendEmail.js'), { action: 'activate', email: 'a@example.com', key: 'k', newPassword: 'longenough1' }));
  assert.equal(res.code, 500);
  assert.ok(!JSON.stringify(res.body).includes(DETAIL));
});

test('a log line masks the addresses in a provider message', async () => {
  const { safeMessage, maskEmail, maskWallet } = require('../lib/mask');
  assert.ok(!safeMessage(new Error('Email buyer@example.com is already in use')).includes('buyer@example.com'));
  assert.equal(maskEmail('buyer@example.com'), 'b***@example.com');
  assert.ok(!maskWallet(H.BUYER).includes(H.BUYER));
  assert.ok(!safeMessage(new Error(`The recipient address ${H.BUYER} is not linked`)).includes(H.BUYER));
});
