// Test doubles. Nothing here touches the network.
// Expiries are recorded (not enforced) by Redis rules: EX sets one, KEEPTTL keeps it,
// any other SET (also inside a script) clears it.
class FakeRedis {
  constructor() { this.m = new Map(); this.ttls = new Map(); }
  async get(k) { return this.m.has(k) ? this.m.get(k) : null; }
  async set(k, v, opts = {}) {
    if (opts.NX && this.m.has(k)) return null;
    this.m.set(k, String(v));
    if (opts.EX) this.ttls.set(k, opts.EX);
    else if (!opts.KEEPTTL) this.ttls.delete(k);
    return 'OK';
  }
  async incr(k) { const n = Number(this.m.get(k) || 0) + 1; this.m.set(k, String(n)); return n; }
  async decr(k) { const n = Number(this.m.get(k) || 0) - 1; this.m.set(k, String(n)); return n; }
  async expire(k, seconds) { if (!this.m.has(k)) return 0; this.ttls.set(k, seconds); return 1; }
  async ttl(k) { return this.m.has(k) ? (this.ttls.has(k) ? this.ttls.get(k) : -1) : -2; }
  async sIsMember() { return false; }
  async connect() {}
  on() {}
  async del(k) { this.ttls.delete(k); return this.m.delete(k) ? 1 : 0; }
  // EVAL of the settlement compare-and-set script only.
  async sendCommand(args) {
    const [cmd, script, numKeys, key, expected, next] = args.map(String);
    if (cmd !== 'EVAL' || numKeys !== '1' || script !== require('../lib/payments').COMPARE_AND_SET) {
      throw new Error(`unsupported command: ${cmd}`);
    }
    if (this.m.get(key) !== expected) return 0;
    this.m.set(key, next);
    this.ttls.delete(key);
    return 1;
  }
}

function fakeRes() {
  return {
    code: 200, body: undefined,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
    setHeader() {}
  };
}

const TREASURY = 'Treasury1111111111111111111111111111111111';
const BUYER = 'Buyer111111111111111111111111111111111111';
const OTHER = 'Another' + '1'.repeat(34);

function fakeConnection(txs, calls = []) {
  return {
    async getParsedTransaction(signature, opts) {
      calls.push({ signature, opts });
      return txs[signature] || null;
    }
  };
}

const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const memoIx = (text, programId = MEMO_PROGRAM) => ({ program: 'spl-memo', programId, parsed: text });

// A parsed transfer. `memos` are the memo texts added as top-level instructions (default: the order id 'o1').
function transferTx({ source = BUYER, destination = TREASURY, lamports, blockTime = Math.floor(Date.now() / 1000), memos = ['o1'] }) {
  return {
    blockTime,
    meta: { err: null, preBalances: [10_000_000_000, 5], postBalances: [9_000_000_000, 5 + lamports] },
    transaction: {
      message: {
        accountKeys: [{ pubkey: source }, { pubkey: destination }],
        instructions: [
          { program: 'system', parsed: { type: 'transfer', info: { source, destination, lamports } } },
          ...memos.map((m) => memoIx(m))
        ]
      }
    }
  };
}

async function putOrder(redis, order, prefix = '') {
  await redis.set(`${prefix}order:${order.orderId}`, JSON.stringify(order));
  return order;
}

const solOrder = (over = {}) => ({
  type: 'sol', orderId: 'o1', wallet: BUYER, treasury: TREASURY, tier: 'supporter',
  priceUSD: 149, priceSOL: 1, lamports: 1_000_000_000, status: 'pending', used: false,
  createdAt: Date.now(), ...over
});

const cardOrder = (over = {}) => ({
  type: 'card', orderId: 'c1', wallet: BUYER, tier: 'supporter', priceUSD: 149,
  amountCents: 14900, currency: 'usd', paymentIntentId: 'pi_1', priceSOL: null,
  status: 'pending', used: false, createdAt: Date.now(), ...over
});

const intent = (over = {}) => ({
  id: 'pi_1', status: 'succeeded', amount: 14900, currency: 'usd', metadata: { orderId: 'c1' }, ...over
});

module.exports = { FakeRedis, fakeRes, fakeConnection, transferTx, memoIx, putOrder, solOrder, cardOrder, intent, TREASURY, BUYER, OTHER, MEMO_PROGRAM };
