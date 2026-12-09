// Client tests: run named functions from index.html in a sandbox with stubbed browser objects.
// APP_ROOT selects the tree under test (default: this repository).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = process.env.APP_ROOT || path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

// Returns the source of `async function <name>(...) { ... }` from index.html.
function functionSource(name) {
  const start = html.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `index.html has no function ${name}`);
  let i = html.indexOf('{', html.indexOf(')', start));
  let depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`unbalanced function ${name}`);
}

function element() {
  return { textContent: '', innerHTML: '', disabled: false, value: '', style: {}, classList: { add() {}, remove() {} } };
}

function sandbox(extra = {}) {
  const els = new Map();
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    document: { getElementById: (id) => { if (!els.has(id)) els.set(id, element()); return els.get(id); } },
    TIERS: { supporter: { title: 'Early Supporters NFT', badge: 'TIER 3' } },
    OASIS_CHAINS: { SolanaOASIS: { label: 'Solana' } },
    currentTier: 'supporter',
    currentOasisChain: 'SolanaOASIS',
    TEST_MODE: false,
    setOasisStatus() {},
    closeModal() {},
    showSuccess: async () => {},
    escapeHtml: (s) => String(s),
    setTimeout: (fn) => { fn(); return 0; },
    ...extra
  };
  vm.createContext(ctx);
  return ctx;
}

test('the mint request carries only the order id', async () => {
  const calls = [];
  const ctx = sandbox({
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ success: true, result: {} }) };
    }
  });
  vm.runInContext(functionSource('mint'), ctx);
  await vm.runInContext(`mint('order-1', 'sig-1', 'Wallet111', 'a@example.com')`, ctx);
  const mintCalls = calls.filter((c) => c.url === '/api/oasis');
  assert.equal(mintCalls.length, 1);
  assert.deepEqual(mintCalls[0].body, { orderId: 'order-1' });
});
