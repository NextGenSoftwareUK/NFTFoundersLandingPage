// Card checkout behaviour of index.html.
//
// The card checkout code is taken from the page itself and run in a minimal page with
// in-memory stand-ins for the API, Stripe.js and the mint call, so nothing leaves the
// process. Every value here is a fake.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const BUYER = 'Buyer' + '1'.repeat(39);

// A top-level function of the page, from its declaration to its closing brace in column 0.
function pageFunction(name) {
  const m = new RegExp(`^(async )?function ${name}\\(`, 'm').exec(PAGE);
  assert.ok(m, `the page defines ${name}`);
  return PAGE.slice(m.index, PAGE.indexOf('\n}\n', m.index) + 2);
}

function makeElement() {
  return {
    textContent: '', innerHTML: '', value: '', checked: true, disabled: false, style: {}, dataset: {},
    scrollIntoView() {}, classList: { add() {}, remove() {}, toggle() {} }
  };
}

// mintResults: what each mint() call returns, in order (true = minted).
function openPage({ mintResults = [true], confirm } = {}) {
  const w = { created: [], confirms: [], verifies: [], mints: [], mintResults: [...mintResults] };
  const elements = {};
  const el = (id) => elements[id] || (elements[id] = makeElement());
  el('cardName').value = 'Test Buyer';
  el('cardEmail').value = 'buyer@example.com';
  el('stripeWalletAddr').value = BUYER;

  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: () => 0,
    document: { getElementById: el, querySelectorAll: () => [], body: makeElement() },
    stripeReady: true,
    cardElement: {},
    stripe: {
      async confirmCardPayment(clientSecret) {
        w.confirms.push(clientSecret);
        if (confirm) return confirm(clientSecret, w.confirms.length);
        return { paymentIntent: { id: clientSecret.replace(/_secret.*/, ''), status: 'succeeded' } };
      }
    },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url === '/api/createPayment') {
        const n = w.created.length + 1;
        w.created.push(body);
        return { ok: true, status: 200, json: async () => ({ success: true, clientSecret: `pi_${n}_secret_x`, paymentIntentId: `pi_${n}`, orderId: `card-order-${n}` }) };
      }
      if (url === '/api/verify-card-payment') {
        w.verifies.push(body);
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
      throw new Error(`unexpected request ${url}`);
    },
    mint: async (orderId, ref) => { w.mints.push({ orderId, ref }); return w.mintResults.length ? w.mintResults.shift() : true; },
    TIERS: { supporter: { badge: 'S', title: 'Supporter' }, core: { badge: 'C', title: 'Core' } },
    MINT_OPEN: true,
    OASIS_CFG: {},
    NFT_IMAGES: {},
    currentTier: 'supporter',
    currentOasisChain: 'ERC721',
    giftOverridePrice: null,
    switchTab() {}, selectCoinByKey() {}, updateOasisPrice() {}, updateGiftUI() {}, checkEmailOverride() {}, initStripe() {}
  };
  vm.createContext(ctx);
  vm.runInContext(
    'let _fiatSession = null;\n' +
    pageFunction('handleFiatPayment') + pageFunction('resetFiatBtn') + pageFunction('openModal') +
    '\nthis.click = () => handleFiatPayment(); this.open = (t) => openModal(t); this.session = () => _fiatSession;',
    ctx, { filename: 'index.html' });
  return { w, ctx, el };
}

test('a card payment whose mint fails is not charged again: the next click mints the same order', async () => {
  const { w, ctx, el } = openPage({ mintResults: [false, true] });
  await ctx.click();
  assert.equal(w.created.length, 1);
  assert.equal(w.confirms.length, 1);
  assert.match(el('stripe-card-errors').textContent, /not be charged again/);

  await ctx.click();
  assert.equal(w.created.length, 1, 'no second order or PaymentIntent');
  assert.equal(w.confirms.length, 1, 'the card is not confirmed again');
  assert.deepEqual(w.mints.map((m) => m.orderId), ['card-order-1', 'card-order-1']);
  assert.deepEqual(w.verifies.map((v) => v.paymentIntentId), ['pi_1', 'pi_1']);
  assert.equal(ctx.session(), null, 'the session ends once the mint succeeds');
});

test('after a successful mint the next card purchase starts a new order', async () => {
  const { w, ctx } = openPage({ mintResults: [true, true] });
  await ctx.click();
  await ctx.click();
  assert.equal(w.created.length, 2);
  assert.equal(w.confirms.length, 2);
  assert.deepEqual(w.mints.map((m) => m.orderId), ['card-order-1', 'card-order-2']);
});

test('reopening the modal for the same tier keeps a paid order that has not minted', async () => {
  const { w, ctx } = openPage({ mintResults: [false, true] });
  await ctx.click();
  ctx.open('supporter');
  await ctx.click();
  assert.equal(w.created.length, 1);
  assert.equal(w.confirms.length, 1);
  assert.deepEqual(w.mints.map((m) => m.orderId), ['card-order-1', 'card-order-1']);
});

test('a declined card keeps its PaymentIntent for the next attempt', async () => {
  const { w, ctx, el } = openPage({
    confirm: (secret, n) => (n === 1
      ? { error: { message: 'Your card was declined.' } }
      : { paymentIntent: { id: secret.replace(/_secret.*/, ''), status: 'succeeded' } })
  });
  await ctx.click();
  assert.equal(el('stripe-card-errors').textContent, 'Your card was declined.');
  assert.equal(w.mints.length, 0);
  await ctx.click();
  assert.equal(w.created.length, 1);
  assert.equal(w.confirms.length, 2);
  assert.deepEqual(w.mints.map((m) => m.orderId), ['card-order-1']);
});

test('a PaymentIntent that already succeeded is minted, not paid again', async () => {
  // Stripe answers a second confirmation of a paid intent with an error that carries the paid intent.
  const { w, ctx } = openPage({
    confirm: (secret) => ({
      error: { code: 'payment_intent_unexpected_state', message: 'already succeeded', payment_intent: { id: secret.replace(/_secret.*/, ''), status: 'succeeded' } }
    })
  });
  await ctx.click();
  assert.deepEqual(w.mints.map((m) => m.orderId), ['card-order-1']);
  assert.deepEqual(w.verifies.map((v) => v.paymentIntentId), ['pi_1']);
});
