// Page-level checks for index.html and admin.html: the code is taken from the pages themselves and run in a
// minimal page with in-memory stand-ins, so nothing leaves the process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = process.env.APP_ROOT || path.resolve(__dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const ADMIN = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8').replace(/\r\n/g, '\n');
const R = require(path.join(ROOT, 'admin-render.js'));

function pageFunction(name) {
  const m = new RegExp(`^(async )?function ${name}\\(`, 'm').exec(PAGE);
  assert.ok(m, `the page defines ${name}`);
  return PAGE.slice(m.index, PAGE.indexOf('\n}\n', m.index) + 2);
}

const makeElement = (over = {}) => Object.assign({
  textContent: '', innerHTML: '', value: '', checked: false, disabled: false, style: {}, dataset: {},
  scrollIntoView() {}, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }
}, over);

// ---------------------------------------------------------------------------
// Every payment is taken through an order
// ---------------------------------------------------------------------------

test('the page has no payment path that takes a payment without creating an order', () => {
  for (const gone of ['panelCrypto', 'tabCrypto', 'handleEVMPayment', 'handleSOLPayment', 'handleQRConfirm', 'evmReceiver', 'btcAddr']) {
    assert.ok(!PAGE.includes(gone), `${gone} is still on the page`);
  }
  const methods = [...PAGE.matchAll(/^\s*(?:await\s+)?showSuccess\('([a-z]+)'/gm)].map((m) => m[1]);
  assert.ok(methods.length > 0);
  assert.ok(methods.every((m) => m === 'card' || m === 'oasis'), `showSuccess is called with ${methods}`);
});

// ---------------------------------------------------------------------------
// The buyer is told when a mint is being confirmed
// ---------------------------------------------------------------------------

function openMintPage(response) {
  const elements = {};
  const el = (id) => elements[id] || (elements[id] = makeElement());
  const w = { statuses: [], successes: [] };
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    document: { getElementById: el },
    fetch: async () => response,
    TIERS: { supporter: { title: 'S' } },
    OASIS_CHAINS: { SolanaOASIS: { label: 'Solana' } },
    currentTier: 'supporter',
    currentOasisChain: 'SolanaOASIS',
    TEST_MODE: false,
    setOasisStatus: (text) => w.statuses.push(text),
    closeModal() {},
    escapeHtml: (v) => String(v),
    showSuccess: async (...a) => { w.successes.push(a); }
  };
  vm.createContext(ctx);
  vm.runInContext(pageFunction('mint'), ctx, { filename: 'index.html' });
  return { w, ctx, el };
}

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('a mint whose outcome is unknown tells the buyer it is being confirmed, and is not a success', async () => {
  const { w, ctx, el } = openMintPage(reply(202, { success: false, pending: true, status: 'mint_unknown', error: 'Your payment is confirmed and your mint is being confirmed. Please do not pay again.' }));
  const result = await ctx.mint('o1', 'sig', 'wallet', 'a@example.com');
  assert.equal(result, 'pending');
  assert.match(el('oasisError').textContent, /being confirmed/);
  assert.ok(w.statuses.some((s) => /being confirmed/.test(s)));
  assert.equal(w.successes.length, 0);
});

test('a finished mint is a success and a refused mint is a failure', async () => {
  const done = openMintPage(reply(200, { success: true, mintTx: 'abcdefghijklmnopqrstuvwxyz0123456789' }));
  assert.equal(await done.ctx.mint('o1', 'sig', 'wallet', 'a@example.com'), true);
  assert.equal(done.w.successes.length, 1);
  const refused = openMintPage(reply(403, { error: 'Payment required' }));
  assert.equal(await refused.ctx.mint('o1', 'sig', 'wallet', 'a@example.com'), false);
});

test('an order that is already minted is a success that shows its stored transaction', async () => {
  const tx = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const done = openMintPage(reply(200, { success: true, alreadyMinted: true, mintTx: tx, sendTx: null }));
  assert.equal(await done.ctx.mint('o1', 'sig', 'wallet', 'a@example.com'), true);
  assert.equal(done.w.successes.length, 1);
  assert.equal(done.w.successes[0][1], tx);
  assert.match(done.w.successes[0][2].txLine, /abcdefghijklmnopqrstuvwx/);
});

// ---------------------------------------------------------------------------
// A buyer with a discount requests and enters the emailed code before paying
// ---------------------------------------------------------------------------

function openDiscountPage(respond) {
  const elements = {};
  const el = (id) => elements[id] || (elements[id] = makeElement());
  el('oasisEmail').value = '';
  el('cardEmail').value = 'Buyer@Example.com';
  el('discountCodeInput').value = '12345678';
  const w = { posts: [], gift: [] };
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    document: { getElementById: el },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      w.posts.push({ url, body });
      return respond(body);
    },
    currentTier: 'supporter',
    giftOverridePrice: null,
    updateGiftUI: (p) => w.gift.push(p)
  };
  vm.createContext(ctx);
  vm.runInContext(
    'let discountState = null;\n' + ['normEmail', 'discountCodeFor', 'discountMismatch', 'discountEmail', 'setDiscountMsg', 'resetDiscountBox',
      'clearDiscount', 'postDiscount', 'requestDiscountCode', 'applyDiscountCode'].map(pageFunction).join('\n') +
    '\nthis.state = () => discountState; this.codeFor = (e) => discountCodeFor(e);',
    ctx, { filename: 'index.html' });
  return { w, ctx, el };
}

test('requesting a code posts the email and tier, and the message does not say whether a discount exists', async () => {
  const { w, ctx, el } = openDiscountPage(() => reply(202, { codeSent: true }));
  await ctx.requestDiscountCode();
  assert.deepEqual(w.posts[0], { url: '/api/gift-order', body: { kind: 'discount', tier: 'supporter', email: 'Buyer@Example.com' } });
  assert.match(el('discountMsg').textContent, /^If Buyer@Example.com has a discount/);
});

test('an accepted code is kept for its own email and tier and shows the price', async () => {
  const { w, ctx, el } = openDiscountPage(() => reply(200, { success: true, priceUSD: 100 }));
  await ctx.applyDiscountCode();
  assert.deepEqual(w.posts[0].body, { kind: 'discount', tier: 'supporter', email: 'Buyer@Example.com', code: '12345678' });
  assert.deepEqual(w.gift, [100]);
  assert.match(el('discountMsg').textContent, /\$100/);
  assert.equal(ctx.codeFor('buyer@example.com'), '12345678');
  assert.equal(ctx.codeFor('other@example.com'), undefined);
  ctx.currentTier = 'core';
  assert.equal(ctx.codeFor('buyer@example.com'), undefined);
});

test('a refused code leaves the list price and keeps no code', async () => {
  const { w, ctx, el } = openDiscountPage(() => reply(403, { error: 'Invalid or expired code' }));
  await ctx.applyDiscountCode();
  assert.equal(ctx.state(), null);
  assert.deepEqual(w.gift, [null]);
  assert.equal(el('discountMsg').textContent, 'Invalid or expired code');
});

test('the page offers the discount code steps', () => {
  for (const id of ['discountBox', 'discountRequestBtn', 'discountCodeInput', 'discountApplyBtn']) {
    assert.ok(PAGE.includes(`id="${id}"`), `${id} is on the page`);
  }
});

// ---------------------------------------------------------------------------
// Admin: mint_unknown orders carry the two actions
// ---------------------------------------------------------------------------

const fmt = (t) => (t ? new Date(t).toISOString() : '—');

test('admin: a mint_unknown order has mark-minted and retry-mint actions, other orders do not', () => {
  const html = R.renderOrderRows([
    { orderId: 'u1', status: 'mint_unknown', tier: 'supporter', type: 'card', mintUnknownReason: 'network timeout', mintUnknownAt: 1 },
    { orderId: 'p1', status: 'paid', tier: 'supporter', type: 'card' }
  ], fmt);
  assert.match(html, /data-action="mark-minted" data-id="u1"/);
  assert.match(html, /data-action="retry-mint" data-id="u1"/);
  assert.doesNotMatch(html, /data-action="(mark-minted|retry-mint)" data-id="p1"/);
  assert.match(html, /network timeout/);
});

test('admin: the mark-minted and retry-mint actions reach the server with the admin password', () => {
  assert.match(ADMIN, /action === 'mark-minted'\) markMinted\(id\)/);
  assert.match(ADMIN, /action === 'retry-mint'\) retryMint\(id\)/);
  assert.match(ADMIN, /action: 'mark-minted'/);
  assert.match(ADMIN, /fetch\('\/api\/oasis'[\s\S]*?action: 'retry-mint'/);
});

// The admin page's own scripts in a minimal page. `respond(url, body)` answers its requests; dialogs are recorded.
function loadAdmin({ respond = () => new Promise(() => {}), confirmAnswer = true, promptAnswer = '' } = {}) {
  const elements = new Map();
  const w = { requests: [], alerts: [], confirms: [], listeners: {} };
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement({ id, addEventListener: (type, fn) => { w.listeners[`${id}:${type}`] = fn; } }));
    return elements.get(id);
  };
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    document: { getElementById: byId, querySelector: () => makeElement(), querySelectorAll: () => [], createElement: () => makeElement(), addEventListener() {}, body: makeElement() },
    sessionStorage: storage, localStorage: storage,
    navigator: { clipboard: { writeText: async () => {} } },
    location: { reload() {} },
    fetch: async (url, init) => {
      const body = init && init.body ? JSON.parse(init.body) : null;
      w.requests.push({ url, body });
      return respond(url, body);
    },
    alert: (m) => w.alerts.push(String(m)),
    confirm: (m) => { w.confirms.push(String(m)); return confirmAnswer; },
    prompt: () => promptAnswer,
    addEventListener() {}
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  for (const m of ADMIN.matchAll(/<script(?:\s+src="([^"]+)")?\s*>([\s\S]*?)<\/script>/g)) {
    const code = m[1] ? fs.readFileSync(path.join(ROOT, m[1]), 'utf8') : m[2];
    vm.runInContext(code, ctx, { filename: m[1] || 'admin.html' });
  }
  return { ctx, byId, w };
}

function renderAdmin(data) {
  const { ctx, byId } = loadAdmin();
  ctx.render(data);
  return byId('main-content').innerHTML;
}

const adminData = (extra) => ({
  mintCounts: { genesis: 0, core: 0, supporter: 0 },
  limits: { genesis: 20, core: 50, supporter: 100 },
  waitlist: { count: 0, emails: [], overrides: {}, truncated: false },
  orders: [],
  ...extra
});

test('admin: the reset buttons are shown in test mode only', () => {
  assert.doesNotMatch(renderAdmin(adminData({ testMode: false })), /openReset\(/);
  assert.match(renderAdmin(adminData({ testMode: true })), /openReset\('all'\)/);
});

test('admin: orders waiting for a mint decision are called out', () => {
  const html = renderAdmin(adminData({ testMode: false, orders: [{ orderId: 'u1', status: 'mint_unknown', tier: 'core', type: 'card' }] }));
  assert.match(html, /1 waiting for a mint decision/);
});

test('admin: an undecided order shows until when a mint may still be running', () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const later = now + 10 * 60 * 1000;
  const waiting = R.renderOrderRows([{ orderId: 'u1', status: 'mint_unknown', tier: 'core', type: 'card', retryAfter: later }], fmt, now);
  assert.match(waiting, new RegExp(`Wait until ${fmt(later)}`));
  const done = R.renderOrderRows([{ orderId: 'u1', status: 'mint_unknown', tier: 'core', type: 'card', retryAfter: now - 1 }], fmt, now);
  assert.doesNotMatch(done, /Wait until/);
});

test('admin: an undecided order is deleted only with a choice about its supply place', () => {
  const html = R.renderOrderRows([
    { orderId: 'u1', status: 'mint_unknown', tier: 'core', type: 'card' },
    { orderId: 'm1', status: 'minting', tier: 'core', type: 'card' },
    { orderId: 'p1', status: 'paid', tier: 'core', type: 'card' }
  ], fmt);
  for (const id of ['u1', 'm1']) {
    assert.match(html, new RegExp(`data-action="delete-order" data-id="${id}" data-place="keep"`));
    assert.match(html, new RegExp(`data-action="delete-order" data-id="${id}" data-place="release"`));
    assert.doesNotMatch(html, new RegExp(`data-action="delete-order" data-id="${id}" (?!data-place)`));
  }
  assert.match(html, /data-action="delete-order" data-id="p1"/);
  assert.doesNotMatch(html, /data-id="p1" data-place/);
});

test('admin: the delete buttons send the chosen place, and a refused delete says until when', async () => {
  const retryAfter = Date.UTC(2026, 0, 1, 12, 15, 0);
  const { w } = loadAdmin({
    respond: (url, body) => (body && body.action === 'delete-order'
      ? reply(409, { error: 'A mint may still be running at OASIS.', retryAfter })
      : reply(500, {}))
  });
  const click = w.listeners['main-content:click'];
  assert.ok(click, 'the order list handles clicks');
  for (const place of ['release', 'keep']) {
    const target = { dataset: { action: 'delete-order', id: 'u1', place } };
    click({ target: { closest: () => target } });
  }
  await new Promise((r) => setTimeout(r, 10));
  const sent = w.requests.filter((r) => r.body && r.body.action === 'delete-order').map((r) => r.body.place);
  assert.deepEqual(sent, ['release', 'keep']);
  assert.match(w.confirms[0], /release its supply place/);
  assert.match(w.confirms[1], /keep its supply place/);
  assert.equal(w.alerts.length, 2, JSON.stringify(w.alerts));
  assert.ok(w.alerts.every((a) => a.includes(`Wait until ${new Date(retryAfter).toLocaleString()}`)), JSON.stringify(w.alerts));
});

test('admin: a retry refused for the wait tells the admin until when', async () => {
  const retryAfter = Date.UTC(2026, 0, 1, 12, 15, 0);
  const { ctx, w } = loadAdmin({
    respond: (url) => (url === '/api/oasis'
      ? reply(409, { error: 'A mint may still be running at OASIS.', retryAfter })
      : reply(500, {}))
  });
  await ctx.retryMint('u1');
  assert.equal(w.alerts.length, 1, JSON.stringify(w.alerts));
  assert.match(w.alerts[0], /Wait until/);
  assert.ok(w.alerts[0].includes(new Date(retryAfter).toLocaleString()), w.alerts[0]);
});

test('admin: mark-minted tells the admin when the buyer confirmation could not be sent', async () => {
  const answer = (confirmation) => loadAdmin({
    respond: (url, body) => (body && body.action === 'mark-minted' ? reply(200, { success: true, confirmation }) : reply(500, {}))
  });
  const failed = answer('failed');
  await failed.ctx.markMinted('u1');
  assert.equal(failed.w.alerts.length, 1, JSON.stringify(failed.w.alerts));
  assert.match(failed.w.alerts[0], /confirmation email/);
  const sent = answer('sent');
  await sent.ctx.markMinted('u1');
  assert.equal(sent.w.alerts.length, 0, JSON.stringify(sent.w.alerts));
});

test('admin: mark-minted refused for the wait tells the admin until when', async () => {
  const retryAfter = Date.UTC(2026, 0, 1, 12, 15, 0);
  const { ctx, w } = loadAdmin({
    respond: (url, body) => (body && body.action === 'mark-minted'
      ? reply(409, { error: 'A mint may still be running at OASIS.', retryAfter })
      : reply(500, {}))
  });
  await ctx.markMinted('u1');
  assert.equal(w.alerts.length, 1, JSON.stringify(w.alerts));
  assert.ok(w.alerts[0].includes(`Wait until ${new Date(retryAfter).toLocaleString()}`), w.alerts[0]);
});

test('admin: a locked admin check is reported as a lock, not as a mint still running', async () => {
  const locked = () => reply(429, { error: 'Too many failed attempts. Try again later.', retryAfter: 900 });
  const retry = loadAdmin({ respond: locked });
  await retry.ctx.retryMint('u1');
  const mark = loadAdmin({ respond: locked });
  await mark.ctx.markMinted('u1');
  const del = loadAdmin({ respond: locked });
  await del.ctx.deleteOrder('p1');
  const alerts = [...retry.w.alerts, ...mark.w.alerts, ...del.w.alerts];
  assert.equal(alerts.length, 3, JSON.stringify(alerts));
  for (const a of alerts) {
    assert.doesNotMatch(a, /Wait until|OASIS may still/, a);
    assert.match(a, /Too many failed attempts/, a);
    assert.match(a, /15 minutes/, a);
  }
});
