// Handler-level settlement checks.
//
// The real api handlers are loaded with in-memory stand-ins for Redis, Stripe and the
// Solana RPC, installed in require.cache before any handler is required, so nothing
// leaves the process. Every value here is a fake.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const ROOT = process.env.APP_ROOT || path.resolve(__dirname, '..');

const TREASURY = 'Treasury' + '1'.repeat(36);
const BUYER = 'Buyer' + '1'.repeat(39);
const SYSTEM_PROGRAM = '1'.repeat(32);
const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

// ---- server configuration: a production deployment ----
delete process.env.TEST_MODE;
delete process.env.SOLANA_CLUSTER;
process.env.STRIPE_SECRET_KEY_LIVE = 'sk_live_fake';
process.env.STRIPE_SECRET_KEY_TEST = 'sk_test_fake';
process.env.TREASURY_WALLET_SOL = TREASURY;
process.env.REDIS_URL = 'redis://fake.invalid:6379';

const clone = (v) => JSON.parse(JSON.stringify(v));

// ---- in-memory world shared by the stand-in modules ----
const world = { redis: null, stripe: null, chain: null };

// The compare-and-set script the settlement code sends with EVAL (absent in older trees).
function compareAndSetScript() {
  try { return require(path.join(ROOT, 'lib', 'payments.js')).COMPARE_AND_SET; } catch { return undefined; }
}

const isPaidOrderWrite = (key, value) => {
  if (!/(^|:)order:/.test(key)) return false;
  try { return JSON.parse(value).status === 'paid'; } catch { return false; }
};

class MemoryRedis {
  constructor() {
    this.m = new Map();
    this.expiresAt = new Map(); // key -> clock time in ms
    this.clockOffset = 0;
    // Runs once, just before the next write that marks an order paid (it may throw or change the store).
    this.beforePaidWrite = null;
    this.zs = new Map(); // sorted sets, used by the request limits
  }
  now() { return Date.now() + this.clockOffset; }
  advance(ms) { this.clockOffset += ms; }
  purge(k) {
    if (this.expiresAt.has(k) && this.expiresAt.get(k) <= this.now()) { this.m.delete(k); this.expiresAt.delete(k); }
  }
  async takeHook(key, value) {
    if (this.beforePaidWrite && isPaidOrderWrite(key, value)) {
      const hook = this.beforePaidWrite;
      this.beforePaidWrite = null;
      await hook(key, this);
    }
  }
  async get(k) { this.purge(k); return this.m.has(k) ? this.m.get(k) : null; }
  // Redis SET rules: EX sets an expiry, KEEPTTL keeps the current one, anything else clears it.
  async set(k, v, opts = {}) {
    await this.takeHook(k, String(v));
    this.purge(k);
    if (opts && opts.NX && this.m.has(k)) return null;
    this.m.set(k, String(v));
    if (opts && opts.EX) this.expiresAt.set(k, this.now() + opts.EX * 1000);
    else if (!(opts && opts.KEEPTTL)) this.expiresAt.delete(k);
    return 'OK';
  }
  async setEx(k, ttl, v) { return this.set(k, v, { EX: ttl }); }
  async zAdd(k, e) { const z = this.zs.get(k) || []; [].concat(e).forEach((m) => z.push({ value: m.value, score: m.score })); this.zs.set(k, z); return 1; }
  async zRemRangeByScore(k, min, max) { const z = this.zs.get(k) || []; this.zs.set(k, z.filter((m) => m.score < min || m.score > max)); return 0; }
  async zCard(k) { return (this.zs.get(k) || []).length; }
  async zRemRangeByRank(k, start, stop) {
    const z = [...(this.zs.get(k) || [])].sort((x, y) => x.score - y.score);
    const a = Math.max(start < 0 ? z.length + start : start, 0);
    const b = Math.min(stop < 0 ? z.length + stop : stop, z.length - 1);
    this.zs.set(k, a > b ? z : z.slice(0, a).concat(z.slice(b + 1)));
    return a > b ? 0 : b - a + 1;
  }
  async zRem(k, v) { const z = this.zs.get(k) || []; this.zs.set(k, z.filter((m) => m.value !== v)); return 1; }
  async zRangeWithScores(k, a, b) { return [...(this.zs.get(k) || [])].sort((x, y) => x.score - y.score).slice(a, b + 1); }
  async expire() { return 1; }
  async del(k) { this.expiresAt.delete(k); return this.m.delete(k) ? 1 : 0; }
  async ttl(k) {
    this.purge(k);
    if (!this.m.has(k)) return -2;
    return this.expiresAt.has(k) ? Math.ceil((this.expiresAt.get(k) - this.now()) / 1000) : -1;
  }
  // EVAL of the compare-and-set script: replace the key only while it still holds the expected value.
  // A SET inside a script follows the same rules, so the replaced key has no expiry.
  async sendCommand(args) {
    const [cmd, script, numKeys, key, expected, next] = args.map(String);
    if (cmd !== 'EVAL' || numKeys !== '1' || script !== compareAndSetScript()) {
      throw new Error(`unsupported command: ${cmd}`);
    }
    await this.takeHook(key, next);
    this.purge(key);
    if (this.m.get(key) !== expected) return 0;
    this.m.set(key, next);
    this.expiresAt.delete(key);
    return 1;
  }
}

// One client object for every createClient() call; it forwards to the current test's store.
const redisClient = {
  isOpen: true,
  isReady: true,
  on() { return redisClient; },
  async connect() { return redisClient; },
  get: (...a) => world.redis.get(...a),
  set: (...a) => world.redis.set(...a),
  setEx: (...a) => world.redis.setEx(...a),
  del: (...a) => world.redis.del(...a),
  sendCommand: (...a) => world.redis.sendCommand(...a),
  ttl: (...a) => world.redis.ttl(...a),
  zAdd: (...a) => world.redis.zAdd(...a),
  zRemRangeByScore: (...a) => world.redis.zRemRangeByScore(...a),
  zRemRangeByRank: (...a) => world.redis.zRemRangeByRank(...a),
  zRem: (...a) => world.redis.zRem(...a),
  zCard: (...a) => world.redis.zCard(...a),
  zRangeWithScores: (...a) => world.redis.zRangeWithScores(...a),
  expire: (...a) => world.redis.expire(...a)
};
const fakeRedisModule = { createClient: () => redisClient };

// Two Stripe accounts, keyed by secret key. A PaymentIntent exists only in the account that created it.
class StripeAccounts {
  constructor() { this.seq = 0; this.byKey = { sk_live_fake: new Map(), sk_test_fake: new Map() }; }
  account(key) {
    const a = this.byKey[key];
    if (!a) throw new Error('Stripe key is not configured');
    return a;
  }
  find(id) {
    for (const [key, a] of Object.entries(this.byKey)) if (a.has(id)) return { key, pi: a.get(id) };
    return null;
  }
  // The buyer completes a card payment for this intent.
  pay(id) { this.find(id).pi.status = 'succeeded'; }
  // A test card completes the payment only for an intent in the test account.
  payWithTestCard(id) {
    const pi = this.byKey.sk_test_fake.get(id);
    if (pi) pi.status = 'succeeded';
  }
}

function FakeStripe(key) {
  const account = world.stripe.account(key);
  return {
    paymentIntents: {
      async create(params) {
        const id = `pi_fake_${++world.stripe.seq}`;
        const pi = {
          id,
          object: 'payment_intent',
          status: 'requires_payment_method',
          client_secret: `${id}_secret_fake`,
          amount: params.amount,
          currency: params.currency,
          metadata: { ...(params.metadata || {}) }
        };
        account.set(id, pi);
        return clone(pi);
      },
      async retrieve(id) {
        const pi = account.get(id);
        if (!pi) {
          const e = new Error(`No such payment_intent: '${id}'`);
          e.statusCode = 404;
          throw e;
        }
        return clone(pi);
      }
    }
  };
}
FakeStripe.default = FakeStripe;

// Two Solana clusters. A transaction exists only on the cluster it was sent to, and is
// visible at finalized commitment only once it has been finalized.
class Chain {
  constructor() { this.ledgers = { 'mainnet-beta': new Map(), devnet: new Map() }; this.opened = []; }
  send(cluster, signature, tx, { finalized = true } = {}) { this.ledgers[cluster].set(signature, { tx, finalized }); }
  finalize(cluster, signature) { this.ledgers[cluster].get(signature).finalized = true; }
}

class FakeConnection {
  constructor(endpoint) {
    this.cluster = /devnet/.test(String(endpoint)) ? 'devnet' : 'mainnet-beta';
    world.chain.opened.push(this.cluster);
  }
  async getParsedTransaction(signature, opts = {}) {
    const entry = world.chain.ledgers[this.cluster].get(signature);
    if (!entry || (opts.commitment === 'finalized' && !entry.finalized)) return null;
    return clone(entry.tx);
  }
  async getTransaction(signature) { return this.getParsedTransaction(signature); }
}

class FakePublicKey {
  constructor(v) { this.v = String(v); }
  toString() { return this.v; }
  toBase58() { return this.v; }
}

const fakeWeb3Module = { Connection: FakeConnection, PublicKey: FakePublicKey, LAMPORTS_PER_SOL: 1e9 };

// ---- install the stand-ins before any handler is required ----
const stubs = { redis: fakeRedisModule, stripe: FakeStripe, '@solana/web3.js': fakeWeb3Module };
for (const [name, exports] of Object.entries(stubs)) {
  const id = `stub:${name}`;
  const m = new Module(id);
  m.filename = id;
  m.loaded = true;
  m.exports = exports;
  require.cache[id] = m;
}
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return `stub:${request}`;
  return resolveFilename.call(this, request, ...rest);
};

// Some handlers are written with `import` / `export default`, which the deployment build compiles
// to CommonJS. Apply the same conversion here so those files load under node:test.
function toCommonJs(src) {
  return src
    .replace(/^\s*import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?/gm,
      (_, names, mod) => `const {${names.replace(/\s+as\s+/g, ': ')}} = require('${mod}');`)
    .replace(/^\s*import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?/gm,
      (_, name, mod) => `const ${name} = require('${mod}');`)
    .replace(/^export\s+default\s+/m, 'module.exports = ');
}
const loadJs = Module._extensions['.js'];
Module._extensions['.js'] = function (module, filename) {
  const inProject = filename.startsWith(ROOT + path.sep) &&
    !filename.includes(`${path.sep}node_modules${path.sep}`) &&
    !filename.startsWith(path.join(ROOT, 'tests') + path.sep);
  if (inProject) {
    const src = fs.readFileSync(filename, 'utf8');
    if (/^\s*(import\s.+\sfrom\s|export\s+default\s)/m.test(src)) return module._compile(toCommonJs(src), filename);
  }
  return loadJs(module, filename);
};

function loadHandler(rel) {
  const mod = require(path.join(ROOT, rel));
  return typeof mod === 'function' ? mod : mod.default;
}

const createCardOrder = loadHandler('api/createPayment.js');
const verifyCard = loadHandler('api/verify-card-payment.js');
const createSolOrder = loadHandler('api/create-sol-order.js');
const verifySol = loadHandler('api/verify-sol-payment.js');

// ---- request helpers ----
let callCount = 0;
async function call(handler, body) {
  const res = {
    statusCode: 200,
    body: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
    end() { return this; },
    setHeader() {}
  };
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try {
    await handler({ method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': `198.51.100.${++callCount % 250}` }, query: {}, body }, res);
  } finally {
    Object.assign(console, saved);
  }
  return res;
}

const settled = (res) => res.statusCode < 400 && !!res.body && res.body.success === true;

async function orderStatus(orderId) {
  const raw = await world.redis.get(`order:${orderId}`);
  return raw ? JSON.parse(raw).status : null;
}

// A parsed SOL transfer as getParsedTransaction returns it; `memo` adds a top-level memo instruction.
function transfer({ from = BUYER, to = TREASURY, lamports, memo, blockTime = Math.floor(Date.now() / 1000) }) {
  const instructions = [
    { program: 'system', programId: SYSTEM_PROGRAM, parsed: { type: 'transfer', info: { source: from, destination: to, lamports } } }
  ];
  if (memo !== undefined) instructions.push({ program: 'spl-memo', programId: MEMO_PROGRAM, parsed: memo });
  return {
    slot: 1,
    blockTime,
    meta: {
      err: null,
      fee: 5000,
      preBalances: [50_000_000_000, 1_000_000_000, 1],
      postBalances: [50_000_000_000 - lamports - 5000, 1_000_000_000 + lamports, 1]
    },
    transaction: {
      message: {
        accountKeys: [
          { pubkey: from, signer: true, writable: true },
          { pubkey: to, signer: false, writable: true },
          { pubkey: SYSTEM_PROGRAM, signer: false, writable: false }
        ],
        instructions
      }
    }
  };
}

async function newCardOrder(over = {}) {
  const res = await call(createCardOrder, { tier: 'supporter', name: 'Test Buyer', email: 'buyer@example.com', wallet: BUYER, ...over });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body;
}

async function newSolOrder(over = {}) {
  const res = await call(createSolOrder, { wallet: BUYER, tier: 'supporter', email: 'buyer@example.com', ...over });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const lamports = res.body.lamports ?? Math.round(res.body.priceSOL * 1e9);
  return { ...res.body, lamports };
}

test.beforeEach(() => {
  world.redis = new MemoryRedis();
  world.redis.m.set('sol:price:usd', '149');
  world.stripe = new StripeAccounts();
  world.chain = new Chain();
});

// ---- the normal buyer flows ----

test('card: a paid order is settled by its own PaymentIntent', async () => {
  const order = await newCardOrder();
  world.stripe.pay(order.paymentIntentId);
  const res = await call(verifyCard, { paymentIntentId: order.paymentIntentId, orderId: order.orderId });
  assert.ok(settled(res), JSON.stringify(res.body));
  assert.equal(await orderStatus(order.orderId), 'paid');
});

test('sol: a paid order is settled by its own mainnet transfer, and repeating the check is harmless', async () => {
  const order = await newSolOrder();
  world.chain.send('mainnet-beta', 'sig-paid', transfer({ lamports: order.lamports, memo: order.orderId }));
  const first = await call(verifySol, { signature: 'sig-paid', orderId: order.orderId });
  assert.ok(settled(first), JSON.stringify(first.body));
  assert.equal(await orderStatus(order.orderId), 'paid');
  const again = await call(verifySol, { signature: 'sig-paid', orderId: order.orderId });
  assert.ok(settled(again), JSON.stringify(again.body));
});

test('sol: a transfer that is not final yet gets a pending answer, then settles once final', async () => {
  const order = await newSolOrder();
  world.chain.send('mainnet-beta', 'sig-later', transfer({ lamports: order.lamports, memo: order.orderId }), { finalized: false });
  const early = await call(verifySol, { signature: 'sig-later', orderId: order.orderId });
  assert.equal(early.statusCode, 202, JSON.stringify(early.body));
  assert.equal(early.body.pending, true);
  assert.equal(await orderStatus(order.orderId), 'pending');

  world.chain.finalize('mainnet-beta', 'sig-later');
  const later = await call(verifySol, { signature: 'sig-later', orderId: order.orderId });
  assert.ok(settled(later), JSON.stringify(later.body));
  assert.equal(await orderStatus(order.orderId), 'paid');
});

// ---- (a) the network and the Stripe account come from the server ----

test('sol: a devnet-only transfer does not settle a production order, whatever the request says', async () => {
  const order = await newSolOrder();
  world.chain.send('devnet', 'sig-devnet', transfer({ lamports: order.lamports, memo: order.orderId }));
  const res = await call(verifySol, { signature: 'sig-devnet', orderId: order.orderId, testMode: true });
  assert.equal(settled(res), false, JSON.stringify(res.body));
  assert.equal(await orderStatus(order.orderId), 'pending');
  assert.deepEqual(world.chain.opened, ['mainnet-beta']);
});

test('sol: a production deployment configured for devnet settles nothing and does not query devnet', async () => {
  const order = await newSolOrder();
  world.chain.send('devnet', 'sig-devnet', transfer({ lamports: order.lamports, memo: order.orderId }));
  process.env.SOLANA_CLUSTER = 'devnet';
  try {
    const res = await call(verifySol, { signature: 'sig-devnet', orderId: order.orderId });
    assert.equal(settled(res), false, JSON.stringify(res.body));
  } finally {
    delete process.env.SOLANA_CLUSTER;
  }
  assert.equal(await orderStatus(order.orderId), 'pending');
  assert.ok(!world.chain.opened.includes('devnet'), 'devnet was queried');
});

test('card: a test-card payment does not settle a production order, whatever the request says', async () => {
  const order = await newCardOrder({ tier: 'genesis', testMode: true });
  world.stripe.payWithTestCard(order.paymentIntentId);
  const res = await call(verifyCard, { paymentIntentId: order.paymentIntentId, orderId: order.orderId, testMode: true });
  assert.equal(settled(res), false, JSON.stringify(res.body));
  assert.equal(await orderStatus(order.orderId), 'pending');
  assert.equal(world.stripe.find(order.paymentIntentId).key, 'sk_live_fake');
});

// ---- (b) a PaymentIntent settles only the order it was created for ----

test('card: one succeeded PaymentIntent does not settle a second order', async () => {
  const paid = await newCardOrder();
  world.stripe.pay(paid.paymentIntentId);
  assert.ok(settled(await call(verifyCard, { paymentIntentId: paid.paymentIntentId, orderId: paid.orderId })));

  const second = await newCardOrder({ tier: 'genesis' });
  const res = await call(verifyCard, { paymentIntentId: paid.paymentIntentId, orderId: second.orderId });
  assert.equal(settled(res), false, JSON.stringify(res.body));
  assert.equal(await orderStatus(second.orderId), 'pending');
});

async function settleWithChangedIntent(change) {
  const order = await newCardOrder({ tier: 'genesis' });
  const { pi } = world.stripe.find(order.paymentIntentId);
  change(pi);
  pi.status = 'succeeded';
  const res = await call(verifyCard, { paymentIntentId: order.paymentIntentId, orderId: order.orderId });
  assert.equal(settled(res), false, JSON.stringify(res.body));
  assert.equal(await orderStatus(order.orderId), 'pending');
}

test('card: an intent carrying another order id does not settle the order', async () => {
  await settleWithChangedIntent((pi) => { pi.metadata.orderId = 'another-order'; });
});

test('card: an intent for a different amount does not settle the order', async () => {
  await settleWithChangedIntent((pi) => { pi.amount = 100; });
});

// ---- (c) a Solana signature settles one order ----

test('sol: one transfer signature does not settle two orders', async () => {
  const first = await newSolOrder();
  const second = await newSolOrder();
  assert.equal(second.lamports, first.lamports);
  world.chain.send('mainnet-beta', 'sig-once', transfer({ lamports: first.lamports, memo: first.orderId }));

  assert.ok(settled(await call(verifySol, { signature: 'sig-once', orderId: first.orderId })));
  const res = await call(verifySol, { signature: 'sig-once', orderId: second.orderId });
  assert.equal(settled(res), false, JSON.stringify(res.body));
  assert.equal(await orderStatus(second.orderId), 'pending');
});

test('sol: a second order naming the payer\'s wallet cannot claim the payer\'s transfer', async () => {
  const payerOrder = await newSolOrder();
  const secondOrder = await newSolOrder();   // same wallet and tier, opened by someone else
  world.chain.send('mainnet-beta', 'sig-payer', transfer({ lamports: payerOrder.lamports, memo: payerOrder.orderId }));

  const claim = await call(verifySol, { signature: 'sig-payer', orderId: secondOrder.orderId });
  assert.equal(settled(claim), false, JSON.stringify(claim.body));
  assert.equal(await orderStatus(secondOrder.orderId), 'pending');

  const own = await call(verifySol, { signature: 'sig-payer', orderId: payerOrder.orderId });
  assert.ok(settled(own), JSON.stringify(own.body));
  assert.equal(await orderStatus(payerOrder.orderId), 'paid');
});

test('sol: a transfer without a memo naming the order does not settle it', async () => {
  const order = await newSolOrder();
  world.chain.send('mainnet-beta', 'sig-bare', transfer({ lamports: order.lamports }));
  const res = await call(verifySol, { signature: 'sig-bare', orderId: order.orderId });
  assert.equal(settled(res), false, JSON.stringify(res.body));
  assert.equal(await orderStatus(order.orderId), 'pending');
});

// ---- pending to paid is one step, and a paid order is kept ----

const DAY_MS = 24 * 60 * 60 * 1000;
const failNextPaidWrite = () => { world.redis.beforePaidWrite = () => { throw new Error('connection reset'); }; };
// The mint step starts on this order between settlement reading it and writing it back.
const startMintBeforePaidWrite = () => {
  world.redis.beforePaidWrite = (key, store) => {
    const order = JSON.parse(store.m.get(key));
    store.m.set(key, JSON.stringify({ ...order, status: 'minting' }));
  };
};

async function payCard() {
  const order = await newCardOrder();
  world.stripe.pay(order.paymentIntentId);
  return { order, verify: () => call(verifyCard, { paymentIntentId: order.paymentIntentId, orderId: order.orderId }) };
}

async function paySol() {
  const order = await newSolOrder();
  world.chain.send('mainnet-beta', 'sig-paid', transfer({ lamports: order.lamports, memo: order.orderId }));
  return { order, verify: () => call(verifySol, { signature: 'sig-paid', orderId: order.orderId }) };
}

for (const [kind, pay] of [['card', payCard], ['sol', paySol]]) {
  test(`${kind}: when storing the paid order fails, the retry stores it as paid`, async () => {
    const { order, verify } = await pay();
    failNextPaidWrite();
    const first = await verify();
    assert.equal(first.statusCode, 500, JSON.stringify(first.body));
    assert.equal(await orderStatus(order.orderId), 'pending');

    const retry = await verify();
    assert.ok(settled(retry), JSON.stringify(retry.body));
    assert.equal(await orderStatus(order.orderId), 'paid');
  });

  test(`${kind}: a paid order has no expiry, whether settled at once or on a retry`, async () => {
    const once = await pay();
    assert.ok(settled(await once.verify()));
    assert.equal(await world.redis.ttl(`order:${once.order.orderId}`), -1);

    world.redis = new MemoryRedis();
    world.redis.m.set('sol:price:usd', '149');
    const retried = await pay();
    failNextPaidWrite();
    await retried.verify();
    assert.ok(settled(await retried.verify()));
    assert.equal(await world.redis.ttl(`order:${retried.order.orderId}`), -1);

    world.redis.advance(2 * DAY_MS);
    assert.equal(await orderStatus(retried.order.orderId), 'paid');
  });

  test(`${kind}: settlement does not move an order back from minting to paid`, async () => {
    const { order, verify } = await pay();
    startMintBeforePaidWrite();
    const res = await verify();
    assert.ok(settled(res), JSON.stringify(res.body));
    assert.equal(await orderStatus(order.orderId), 'minting');
  });
}

// ---- a SOL order outlives its price window, and the payment must fall inside the window ----

const MINUTE_MS = 60 * 1000;
const chainTimeIn = (ms) => Math.floor((Date.now() + ms) / 1000);

test('sol: a payment sent inside the price window settles even when it is checked after the window', async () => {
  const order = await newSolOrder();
  world.chain.send('mainnet-beta', 'sig-in-window',
    transfer({ lamports: order.lamports, memo: order.orderId, blockTime: chainTimeIn(14 * MINUTE_MS) }));
  world.redis.advance(20 * MINUTE_MS); // the page asks again only after the window has closed
  const res = await call(verifySol, { signature: 'sig-in-window', orderId: order.orderId });
  assert.ok(settled(res), JSON.stringify(res.body));
  assert.equal(await orderStatus(order.orderId), 'paid');
});

test('sol: a payment made after the price window does not settle the order, and the order is kept', async () => {
  const order = await newSolOrder();
  world.chain.send('mainnet-beta', 'sig-late',
    transfer({ lamports: order.lamports, memo: order.orderId, blockTime: chainTimeIn(16 * MINUTE_MS) }));
  world.redis.advance(16 * MINUTE_MS);
  const res = await call(verifySol, { signature: 'sig-late', orderId: order.orderId });
  assert.equal(settled(res), false, JSON.stringify(res.body));
  assert.equal(await orderStatus(order.orderId), 'pending');
  assert.equal(await world.redis.get('sol_sig:sig-late'), null);
});

// ---- order details ----

const storedOrders = () => [...world.redis.m.keys()].filter((k) => /(^|:)order:/.test(k));
const intentsCreated = () => world.stripe.byKey.sk_live_fake.size + world.stripe.byKey.sk_test_fake.size;

test('card: an order needs a valid wallet, because the NFT is sent to it', async () => {
  for (const wallet of [undefined, null, '', '   ', 'not-a-wallet', 'O'.repeat(44), BUYER.slice(0, 20), 42]) {
    const res = await call(createCardOrder, { tier: 'supporter', name: 'Test Buyer', email: 'buyer@example.com', wallet });
    assert.equal(res.statusCode, 400, `wallet ${JSON.stringify(wallet)}: ${JSON.stringify(res.body)}`);
  }
  assert.equal(intentsCreated(), 0, 'no PaymentIntent is created');
  assert.deepEqual(storedOrders(), []);

  const order = await newCardOrder();
  assert.equal(JSON.parse(world.redis.m.get(`order:${order.orderId}`)).wallet, BUYER);
});

test('sol: an order needs a valid wallet', async () => {
  for (const wallet of [undefined, '', 'not-a-wallet', 'O'.repeat(44)]) {
    const res = await call(createSolOrder, { wallet, tier: 'supporter', email: 'buyer@example.com' });
    assert.equal(res.statusCode, 400, `wallet ${JSON.stringify(wallet)}`);
  }
  assert.deepEqual(storedOrders(), []);
});

test('orders accept an apostrophe and the other usual characters before the @', async () => {
  for (const email of ["o'neil@example.com", 'first.last+tag@example.co.uk', "d'arcy_o-brien!#$%&*=?^`{|}~@example.com"]) {
    const card = await call(createCardOrder, { tier: 'supporter', name: 'Test Buyer', email, wallet: BUYER });
    assert.equal(card.statusCode, 200, `${email}: ${JSON.stringify(card.body)}`);
    const sol = await call(createSolOrder, { wallet: BUYER, tier: 'supporter', email });
    assert.equal(sol.statusCode, 200, `${email}: ${JSON.stringify(sol.body)}`);
  }
});

test('orders refuse an email containing markup characters or spaces', async () => {
  for (const email of ['<b>@example.com', 'buyer@exa<mple.com', '"buyer"@example.com', 'buyer @example.com', 'buyer@example.com>', 'no-at-sign']) {
    const card = await call(createCardOrder, { tier: 'supporter', name: 'Test Buyer', email, wallet: BUYER });
    assert.equal(card.statusCode, 400, email);
    const sol = await call(createSolOrder, { wallet: BUYER, tier: 'supporter', email });
    assert.equal(sol.statusCode, 400, email);
  }
  assert.deepEqual(storedOrders(), []);
});

// ---- (d) a card order is never settled by a SOL transfer ----

test('sol: a zero-lamport transfer does not settle a card order', async () => {
  const order = await newCardOrder({ tier: 'genesis' });
  world.chain.send('mainnet-beta', 'sig-zero', transfer({ lamports: 0, memo: order.orderId }));
  const res = await call(verifySol, { signature: 'sig-zero', orderId: order.orderId });
  assert.equal(settled(res), false, JSON.stringify(res.body));
  assert.equal(await orderStatus(order.orderId), 'pending');
});

// ---- (e) the admin dashboard shows stored text as text ----

function makeElement(id) {
  return {
    id, innerHTML: '', textContent: '', value: '', className: '', disabled: false, style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
    addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {}, focus() {}, scrollIntoView() {},
    querySelector() { return makeElement(); }, querySelectorAll() { return []; }, closest() { return null; }
  };
}

// Runs admin.html's scripts (inline and local src) in a minimal page and calls its render().
function renderAdminPage(data) {
  const page = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
  const elements = new Map();
  const byId = (id) => { if (!elements.has(id)) elements.set(id, makeElement(id)); return elements.get(id); };
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    document: {
      getElementById: byId, querySelector: () => makeElement(), querySelectorAll: () => [],
      createElement: () => makeElement(), addEventListener() {}, body: makeElement('body')
    },
    sessionStorage: storage, localStorage: storage,
    navigator: { clipboard: { writeText: async () => {} } },
    location: { reload() {} },
    fetch: () => new Promise(() => {}),
    addEventListener() {}
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  for (const m of page.matchAll(/<script(?:\s+src="([^"]+)")?\s*>([\s\S]*?)<\/script>/g)) {
    const code = m[1] ? fs.readFileSync(path.join(ROOT, m[1]), 'utf8') : m[2];
    vm.runInContext(code, ctx, { filename: m[1] || 'admin.html' });
  }
  ctx.render(data);
  return byId('main-content').innerHTML;
}

test('admin: stored wallet, email, status and waitlist text are rendered as text', () => {
  const wallet = '<img src=x onerror=alert(1)>';
  const email = '"><svg onload=alert(2)>@example.com';
  const waitlistEntry = '<script>alert(3)</script>@example.com';
  const warning = '<iframe srcdoc=x></iframe>';
  const tier = 'supporter" data-extra="1';
  const html = renderAdminPage({
    testMode: false,
    mintCounts: { genesis: 0, core: 0, supporter: 0 },
    limits: { genesis: 20, core: 50, supporter: 100 },
    waitlist: { count: 1, emails: [waitlistEntry], overrides: {}, truncated: false },
    orders: [{
      type: 'sol', orderId: 'order-render-1', tier, status: 'pending', priceUSD: 149, priceSOL: 1,
      wallet, email, name: 'Test <b>Buyer</b>', createdAt: Date.now(),
      avatarActivationUrl: 'javascript:alert(4)', avatarProvisionWarning: warning
    }]
  });

  for (const stored of [wallet, email, waitlistEntry, warning, tier]) {
    assert.ok(!html.includes(stored), `stored text appears unescaped: ${stored}`);
  }
  assert.doesNotMatch(html, /<(img|svg|script|iframe)\b/i);
  assert.doesNotMatch(html, /href\s*=\s*["']?\s*javascript:/i);
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the wallet is still shown');
});
