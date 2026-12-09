// Test doubles. Nothing here touches the network.
class FakeRedis {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.has(k) ? this.m.get(k) : null; }
  async set(k, v, opts = {}) {
    if (opts.NX && this.m.has(k)) return null;
    this.m.set(k, String(v));
    return 'OK';
  }
  async incr(k) { const n = Number(this.m.get(k) || 0) + 1; this.m.set(k, String(n)); return n; }
  async decr(k) { const n = Number(this.m.get(k) || 0) - 1; this.m.set(k, String(n)); return n; }
  async expire() { return 1; }
  async sIsMember() { return false; }
  async connect() {}
  on() {}
  async del(k) { return this.m.delete(k) ? 1 : 0; }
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

function transferTx({ source = BUYER, destination = TREASURY, lamports, blockTime = Math.floor(Date.now() / 1000) }) {
  return {
    blockTime,
    meta: { err: null, preBalances: [10_000_000_000, 5], postBalances: [9_000_000_000, 5 + lamports] },
    transaction: {
      message: {
        accountKeys: [{ pubkey: source }, { pubkey: destination }],
        instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source, destination, lamports } } }]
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

module.exports = { FakeRedis, fakeRes, fakeConnection, transferTx, putOrder, solOrder, cardOrder, intent, TREASURY, BUYER, OTHER };
