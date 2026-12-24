// SOL checkout behaviour of index.html.
//
// The checkout code is taken from the page itself and run in a minimal page with
// in-memory stand-ins for the API, the Phantom wallet and the Solana RPC, so nothing
// leaves the process. Every value here is a fake.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = process.env.APP_ROOT || path.resolve(__dirname, '..');
const bs58 = require('bs58').default || require('bs58');
// The signature the wallet's nth payment carries.
const SIG = (n) => bs58.encode(Buffer.alloc(64, n));
const PAGE = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/\r\n/g, '\n');

const TREASURY = 'Treasury' + '1'.repeat(36);
const BUYER = 'Buyer' + '1'.repeat(39);
const SECOND_WALLET = 'Second' + '1'.repeat(38);
const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

// A top-level function of the page, from its declaration to its closing brace in column 0.
function pageFunction(name) {
  const m = new RegExp(`^(async )?function ${name}\\(`, 'm').exec(PAGE);
  if (!m) return '';
  return PAGE.slice(m.index, PAGE.indexOf('\n}\n', m.index) + 2);
}

// The SOL checkout block: from its section marker (when the page has one) to the end of handleOasisMint.
function checkoutCode() {
  const fn = /^async function handleOasisMint\(/m.exec(PAGE);
  const marker = PAGE.lastIndexOf('// ── SOL CHECKOUT ──', fn.index);
  const start = marker >= 0 ? marker : fn.index;
  return PAGE.slice(start, PAGE.indexOf('\n}\n', fn.index) + 2);
}

class PublicKey {
  constructor(v) { this.v = String(v); }
  toString() { return this.v; }
  toBase58() { return this.v; }
  equals(o) { return String(o) === this.v; }
}

const makeElement = (over = {}) => Object.assign({
  textContent: '', innerHTML: '', value: '', checked: false, disabled: false, style: {},
  scrollIntoView() {}, classList: { add() {}, remove() {} }
}, over);

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const pending = () => ({ status: 202, body: { success: false, pending: true, error: 'Transaction is not finalized yet' } });
const ok = () => ({ status: 200, body: { success: true } });

// Shared state of the server, the chain and the browser (its storage survives a reload).
function makeWorld(verify = ok) {
  return {
    verify,
    storage: new Map(), // localStorage, shared by every tab
    tab: new Map(),     // sessionStorage of the first tab
    orders: [],      // create-sol-order requests
    verifies: [],    // verify-sol-payment requests
    signed: [],      // transactions the wallet signed
    sent: [],        // signatures returned by the RPC
    minted: [],      // mint() calls
    statuses: {},    // signature -> getSignatureStatus value (default: landed, no error)
    blockHeight: 0
  };
}

function openPage(w, { field = BUYER, connected = BUYER, email = 'buyer@example.com', tab = w.tab } = {}) {
  const elements = {
    chkConfirm: makeElement({ checked: true }),
    oasisError: makeElement(),
    oasisConfirm: makeElement(),
    oasisWalletAddr: makeElement({ value: field }),
    oasisEmail: makeElement({ value: email })
  };

  class Connection {
    async getLatestBlockhash() { return { blockhash: 'blockhash-1', lastValidBlockHeight: 1000 }; }
    async sendRawTransaction(tx) { if (w.sendFails) throw new Error(w.sendFails); const sig = bs58.encode(tx.signature); w.sent.push(sig); return sig; }
    async confirmTransaction() { return { value: { err: null } }; }
    async getTransaction() { return { meta: { err: null, preBalances: [], postBalances: [] } }; }
    async getSignatureStatus(sig) {
      return { context: { slot: w.statusSlot ?? 9000 }, value: sig in w.statuses ? w.statuses[sig] : { confirmationStatus: 'confirmed', err: null } };
    }
    async getEpochInfo() { return { absoluteSlot: 9000, blockHeight: w.blockHeight }; }
  }
  class Transaction {
    constructor() { this.instructions = []; }
    add(...ix) { this.instructions.push(...ix); return this; }
  }
  class TransactionInstruction {
    constructor(o) { this.programId = o.programId; this.keys = o.keys; this.data = o.data; }
  }
  const SystemProgram = {
    transfer: (o) => ({ transfer: true, fromPubkey: o.fromPubkey, toPubkey: o.toPubkey, lamports: o.lamports })
  };

  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    TextEncoder, TextDecoder,
    // Short waits run at once; long timeouts never fire.
    setTimeout: (fn, ms) => { if (ms < 10000) setImmediate(fn); return 0; },
    clearTimeout() {},
    sessionStorage: {
      getItem: (k) => (tab.has(k) ? tab.get(k) : null),
      setItem: (k, v) => { tab.set(k, String(v)); },
      removeItem: (k) => { tab.delete(k); }
    },
    localStorage: {
      getItem: (k) => (w.storage.has(k) ? w.storage.get(k) : null),
      setItem: (k, v) => { w.storage.set(k, String(v)); },
      removeItem: (k) => { w.storage.delete(k); }
    },
    document: { getElementById: (id) => elements[id] || (elements[id] = makeElement()) },
    window: {
      solana: {
        publicKey: new PublicKey(connected),
        async signTransaction(tx) { w.signed.push(tx); tx.signature = Buffer.alloc(64, w.signed.length); if (w.whileSigning) await w.whileSigning(); return { signature: tx.signature, serialize: () => tx }; }
      }
    },
    solanaWeb3: { Connection, PublicKey, SystemProgram, Transaction, TransactionInstruction, LAMPORTS_PER_SOL: 1e9 },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url === '/api/create-sol-order') {
        const orderId = `order-${w.orders.length + 1}`;
        w.orders.push({ orderId, ...body });
        return reply(200, { orderId, priceUSD: 149, priceSOL: 1, lamports: 1_000_000_000 });
      }
      if (url === '/api/verify-sol-payment') {
        w.verifies.push(body);
        const a = w.verify(body, w.verifies.length);
        return reply(a.status, a.body);
      }
      throw new Error(`unexpected request ${url}`);
    },
    TIERS: { supporter: { title: 'Supporter', badge: 'SUPPORTER' } },
    OASIS_CHAINS: { SolanaOASIS: { label: 'Solana' } },
    TREASURY_WALLETS: { SolanaOASIS: TREASURY },
    TEST_MODE: false,
    currentTier: 'supporter',
    currentOasisChain: 'SolanaOASIS',
    giftOverridePrice: null,
    discountState: w.discountState || null,
    clearDiscount() { ctx.discountState = null; },
    setOasisStatus() {},
    mint: async (...args) => { w.minted.push(args); return w.mintResult === undefined ? true : w.mintResult; }
  };
  vm.createContext(ctx);
  vm.runInContext(pageFunction('normEmail') + pageFunction('discountCodeFor') + pageFunction('discountMismatch') + checkoutCode(), ctx, { filename: 'index.html' });
  return { ctx, click: () => ctx.handleOasisMint(), error: () => elements.oasisError.textContent };
}

const mintedWith = (w) => w.minted.map((a) => a.slice(0, 2));

// ---- the page waits for the payment to be final and keeps it across clicks ----

test('the page keeps asking while the payment is not final, then mints once', async () => {
  const w = makeWorld((_, n) => (n < 3 ? pending() : ok()));
  const page = openPage(w);
  await page.click();
  assert.equal(page.error(), '');
  assert.equal(w.orders.length, 1);
  assert.equal(w.sent.length, 1);
  assert.equal(w.verifies.length, 3);
  assert.ok(w.verifies.every((v) => v.orderId === 'order-1' && v.signature === SIG(1)));
  assert.deepEqual(mintedWith(w), [['order-1', SIG(1)]]);
});

test('a second click resumes the same order and signature instead of paying again', async () => {
  let final = false;
  const w = makeWorld(() => (final ? ok() : pending()));
  const page = openPage(w);
  await page.click();
  assert.equal(w.minted.length, 0);
  assert.notEqual(page.error(), '');

  final = true;
  await page.click();
  assert.equal(w.orders.length, 1, 'a second order was created');
  assert.equal(w.sent.length, 1, 'a second payment was sent');
  assert.deepEqual(mintedWith(w), [['order-1', SIG(1)]]);
});

test('a reload resumes the same order and signature instead of paying again', async () => {
  let final = false;
  const w = makeWorld(() => (final ? ok() : pending()));
  await openPage(w).click();

  final = true;
  await openPage(w).click();
  assert.equal(w.orders.length, 1, 'a second order was created');
  assert.equal(w.sent.length, 1, 'a second payment was sent');
  assert.deepEqual(mintedWith(w), [['order-1', SIG(1)]]);
});

test('a server error keeps the payment, and the next click checks it again', async () => {
  const w = makeWorld((_, n) => (n === 1 ? { status: 500, body: { success: false, error: 'Verification failed' } } : ok()));
  const page = openPage(w);
  await page.click();
  assert.equal(w.minted.length, 0);
  await page.click();
  assert.equal(w.orders.length, 1, 'a second order was created');
  assert.equal(w.sent.length, 1, 'a second payment was sent');
  assert.deepEqual(mintedWith(w), [['order-1', SIG(1)]]);
});

test('a payment that expired without reaching the chain lets the next click pay the same order again', async () => {
  let final = false;
  const w = makeWorld(() => (final ? ok() : pending()));
  w.statuses[SIG(1)] = null;   // never seen by the cluster
  w.blockHeight = 2000;         // past the blockhash's last valid height
  const page = openPage(w);
  await page.click();
  assert.equal(w.minted.length, 0);

  final = true;
  await page.click();
  assert.equal(w.orders.length, 1, 'a second order was created');
  assert.equal(w.sent.length, 2);
  assert.deepEqual(mintedWith(w), [['order-1', SIG(2)]]);
});

test('after a successful mint the next purchase starts a new order', async () => {
  const w = makeWorld();
  const page = openPage(w);
  await page.click();
  await page.click();
  assert.equal(w.orders.length, 2);
  assert.deepEqual(mintedWith(w), [['order-1', SIG(1)], ['order-2', SIG(2)]]);
});

// ---- the payment names its order ----

test('the payment transaction transfers the order amount and names the order in one memo', async () => {
  const w = makeWorld();
  await openPage(w).click();
  assert.equal(w.signed.length, 1);
  const ixs = w.signed[0].instructions;
  const transfers = ixs.filter((ix) => ix.transfer);
  assert.equal(transfers.length, 1);
  assert.equal(String(transfers[0].fromPubkey), BUYER);
  assert.equal(String(transfers[0].toPubkey), TREASURY);
  assert.equal(transfers[0].lamports, 1_000_000_000);
  const memos = ixs.filter((ix) => !ix.transfer && String(ix.programId) === MEMO_PROGRAM);
  assert.equal(memos.length, 1);
  assert.ok(Array.isArray(memos[0].keys) && memos[0].keys.length === 0, 'the memo names no accounts');
  assert.equal(new TextDecoder().decode(memos[0].data), 'order-1');
  assert.equal(ixs.length, 2);
});

// ---- the order is for the wallet that pays ----

test('the page creates no order when the wallet field differs from the connected wallet', async () => {
  const w = makeWorld();
  const page = openPage(w, { field: SECOND_WALLET, connected: BUYER });
  await page.click();
  assert.equal(w.orders.length, 0);
  assert.equal(w.signed.length, 0);
  assert.equal(w.minted.length, 0);
  assert.match(page.error(), /wallet/i);
});

test('the order names the connected wallet', async () => {
  const w = makeWorld();
  await openPage(w, { field: BUYER, connected: BUYER }).click();
  assert.equal(w.orders.length, 1);
  assert.equal(w.orders[0].wallet, BUYER);
});

// ---- the success message shows the email and chain name as text ----

async function runMint({ email, label }) {
  const shown = [];
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    document: { getElementById: () => makeElement() },
    TIERS: { supporter: { title: 'Supporter', badge: 'SUPPORTER' } },
    OASIS_CHAINS: { SolanaOASIS: { label, onChain: { value: 3, name: 'SolanaOASIS' }, nftStd: { value: 2, name: 'SPL' } } },
    TEST_MODE: false,
    currentTier: 'supporter',
    currentOasisChain: 'SolanaOASIS',
    setOasisStatus() {},
    closeModal() {},
    showSuccess: async (kind, txHash, extra) => { shown.push(extra); },
    fetch: async () => reply(200, { result: { result: { web3NFTs: [{ mintTransactionHash: 'MintTx' + '9'.repeat(40) }] } } })
  };
  vm.createContext(ctx);
  vm.runInContext(pageFunction('escapeHtml') + pageFunction('mint'), ctx, { filename: 'index.html' });
  const ok = await ctx.mint('order-1', SIG(1), BUYER, email);
  return { ok, shown };
}

test('the mint success line shows the email and chain name as text', async () => {
  const { ok, shown } = await runMint({ email: "o'neil<img src=x>@example.com", label: 'Solana <b>SPL</b>' });
  assert.equal(ok, true);
  assert.equal(shown.length, 1);
  const line = shown[0].txLine;
  assert.ok(!line.includes('<img'), line);
  assert.ok(!line.includes('<b>'), line);
  assert.ok(line.includes('o&#39;neil&lt;img src=x&gt;@example.com'), line);
  assert.ok(line.includes('Solana &lt;b&gt;SPL&lt;/b&gt;'), line);
  assert.ok(line.includes('<a href="https://explorer.solana.com/tx/MintTx'), 'the explorer link is kept');
});

// ---- a discount rides with the order as the emailed code ----

test('the emailed discount code is sent with the SOL order, and only for its own email', async () => {
  const w = makeWorld();
  w.discountState = { email: 'buyer@example.com', tier: 'supporter', code: '12345678', priceUSD: 100 };
  await openPage(w).click();
  assert.equal(w.orders[0].code, '12345678');
});

test('a discount code accepted for another email does not create an order at the list price', async () => {
  const w = makeWorld();
  w.discountState = { email: 'someone-else@example.com', tier: 'supporter', code: '12345678', priceUSD: 100 };
  const page = openPage(w);
  await page.click();
  assert.equal(w.orders.length, 0);
  assert.match(page.error(), /another email/);
});

test('an order without a discount code sends none', async () => {
  const w = makeWorld();
  await openPage(w).click();
  assert.equal(w.orders[0].code, undefined);
});

// ---- a mint that is being confirmed keeps the payment ----

test('a mint that is being confirmed keeps the stored payment, so the next click never creates a second order', async () => {
  const w = makeWorld();
  w.mintResult = 'pending';
  await openPage(w).click();
  assert.equal(w.orders.length, 1);
  assert.ok(w.storage.size > 0, 'the payment is still stored');

  w.mintResult = true;
  await openPage(w).click();
  assert.equal(w.orders.length, 1, 'a second order was created');
  assert.equal(w.sent.length, 1, 'a second payment was sent');
  assert.equal(storedPayment(w), null);
});

// ---- a payment is remembered before it is sent, so nobody pays twice ----

test('a send that fails after signing keeps the payment, and the next click never signs a second one', async () => {
  let arrived = false;
  const w = makeWorld(() => (arrived ? ok() : pending()));
  w.sendFails = 'network lost';
  await openPage(w).click();
  assert.equal(w.signed.length, 1);
  assert.equal(JSON.parse(w.storage.get('oasis_sol_payment')).signature, SIG(1));

  arrived = true; // it had reached the chain after all
  await openPage(w, { tab: new Map() }).click();
  assert.equal(w.signed.length, 1, 'a second payment was signed');
  assert.deepEqual(mintedWith(w), [['order-1', SIG(1)]]);
});

test('the payment is stored before it is sent, so closing the tab during the send loses nothing', async () => {
  const w = makeWorld();
  let stored = null;
  Object.defineProperty(w, 'sendFails', { get() { stored = w.storage.get('oasis_sol_payment'); return null; } });
  await openPage(w).click();
  assert.equal(JSON.parse(stored).signature, SIG(1));
});

test('two tabs that both ask the wallet to sign send one payment', async () => {
  const w = makeWorld();
  const second = openPage(w, { tab: new Map() });
  w.mintResult = 'pending';
  w.whileSigning = async () => { w.whileSigning = null; await second.click(); };
  const first = openPage(w);
  await first.click();
  assert.equal(w.signed.length, 2);
  assert.equal(w.sent.length, 1, 'both payments were sent');
  assert.match(first.error(), /not sent/);
});

test('an order nobody signed stays in its own tab', async () => {
  const w = makeWorld();
  w.whileSigning = async () => { throw new Error('User rejected the request'); };
  await openPage(w).click();
  assert.equal(w.storage.size, 0);
  assert.equal(w.tab.size, 1);
  w.whileSigning = null;
  await openPage(w).click(); // the same tab reuses its order
  assert.equal(w.orders.length, 1);
});

test('the page writes signatures in base58, leading zeros included', () => {
  const page = openPage(makeWorld());
  for (const bytes of [Buffer.alloc(64, 7), Buffer.concat([Buffer.alloc(3), Buffer.alloc(61, 255)]), Buffer.alloc(64)]) {
    assert.equal(page.ctx.base58(bytes), bs58.encode(bytes));
  }
});

test('a sold-out tier stays open for a buyer who has already paid for it', () => {
  for (const [saved, disabled] of [[{ orderId: 'o', tier: 'core', signature: 's' }, false], [{ orderId: 'o', tier: 'genesis', signature: 's' }, true], [null, true]]) {
    const btn = makeElement({ parentNode: { insertBefore() {} } });
    const ctx = {
      console, CFG: { mintCounts: { core: 50 } }, loadFiatSession: () => null, loadSolPayment: () => saved,
      document: { getElementById: (id) => (id === 'mintBtn-core' ? btn : null), createElement: () => makeElement() }
    };
    vm.createContext(ctx);
    vm.runInContext(pageFunction('checkMintCounts') + 'checkMintCounts();', ctx);
    assert.equal(btn.disabled, disabled);
  }
});

const storedPayment = (w) => JSON.parse(w.storage.get('oasis_sol_payment') || 'null');

test('an answer that is not the shop\'s own refusal keeps the payment', async () => {
  for (const answer of [{ status: 403, body: {} }, { status: 408, body: {} }, { status: 429, body: { success: false } }, { status: 400, body: {} }]) {
    let settled = false;
    const w = makeWorld(() => (settled ? ok() : answer));
    const page = openPage(w);
    await page.click();
    assert.equal(storedPayment(w).signature, SIG(1), String(answer.status));
    settled = true;
    await page.click();
    assert.equal(w.signed.length, 1);
    assert.deepEqual(mintedWith(w), [['order-1', SIG(1)]]);
  }
});

test('the shop\'s own refusal ends the payment and sends the buyer to support', async () => {
  for (const status of [400, 404, 409]) {
    const w = makeWorld(() => ({ status, body: { success: false, error: 'no' } }));
    const page = openPage(w);
    await page.click();
    assert.equal(storedPayment(w), null);
    assert.match(page.error(), /Contact support before paying again/);
  }
});

test('a tab holding an expired payment never deletes the newer payment of another tab', async () => {
  const w = makeWorld(() => pending());
  w.statuses[SIG(1)] = null;
  await openPage(w).click();                    // stored and sent; not expired yet
  const newer = { ...storedPayment(w), signature: SIG(9) };
  const late = openPage(w, { tab: new Map() });
  w.blockHeight = 2000;
  const verify = w.verify;
  w.verify = (...a) => { w.storage.set('oasis_sol_payment', JSON.stringify(newer)); return verify(...a); };
  await late.click();
  assert.equal(storedPayment(w).signature, SIG(9));
  assert.match(late.error(), /another tab/);
});

test('a copied tab cannot pay an order that another tab has finished', async () => {
  const w = makeWorld();
  w.whileSigning = async () => { throw new Error('User rejected the request'); };
  await openPage(w).click();
  const copy = new Map(w.tab);
  w.whileSigning = null;
  await openPage(w).click();
  assert.equal(w.minted.length, 1);
  await openPage(w, { tab: copy }).click();
  assert.equal(w.orders.length, 2, 'the finished order was paid again');
  assert.equal(w.minted[1][0], 'order-2');
});

test('a missing payment is not trusted from a server that is behind, nor a failure that is not final', async () => {
  for (const set of [(w) => { w.statuses[SIG(1)] = null; w.statusSlot = 8999; }, (w) => { w.statuses[SIG(1)] = { confirmationStatus: 'confirmed', err: {} }; }]) {
    const w = makeWorld(() => pending());
    w.blockHeight = 2000;
    set(w);
    await openPage(w).click();
    await openPage(w).click();
    assert.equal(w.signed.length, 1);
  }
});

test('too little SOL is explained after a short check, and the payment is kept until it has expired', async () => {
  const w = makeWorld(() => pending());
  w.sendFails = 'Transaction simulation failed: insufficient lamports 1, need 2';
  w.statuses[SIG(1)] = null;
  const page = openPage(w);
  await page.click();
  assert.match(page.error(), /not have enough SOL/);
  assert.equal(w.verifies.length, 5);
  assert.equal(storedPayment(w).signature, SIG(1));
  w.blockHeight = 2000;
  await page.click();
  assert.match(page.error(), /no SOL was taken/);
  assert.equal(storedPayment(w), null);
});
