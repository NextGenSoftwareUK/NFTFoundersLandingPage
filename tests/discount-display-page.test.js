// Page checks for the prices and offers shown around an accepted discount code. The functions are taken from
// index.html and run with in-memory page elements, so nothing leaves the process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = process.env.APP_ROOT || path.resolve(__dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/\r\n/g, '\n');

function pageFunction(name) {
  const m = new RegExp(`^(async )?function ${name}\\(`, 'm').exec(PAGE);
  assert.ok(m, `the page defines ${name}`);
  return PAGE.slice(m.index, PAGE.indexOf('\n}\n', m.index) + 2);
}

// innerText and textContent are one value here, as they are for these plain text elements in a browser.
function makeElement() {
  let text = '';
  return {
    get textContent() { return text; }, set textContent(v) { text = String(v); },
    get innerText() { return text; }, set innerText(v) { text = String(v); },
    innerHTML: '', value: '', disabled: false, style: {}, dataset: {}
  };
}

const TIERS = {
  supporter: { fiatDisplay: '$149 USD', fiatColor: 'var(--supporter)' },
  core: { fiatDisplay: '$499 USD', fiatColor: 'var(--cyan)' }
};

function openPricePage(names) {
  const elements = {};
  const el = (id) => elements[id] || (elements[id] = makeElement());
  el('giftBanner').style.display = 'block'; // as the page markup starts
  const ctx = { console, document: { getElementById: el }, TIERS, currentTier: 'supporter', giftOverridePrice: null };
  vm.createContext(ctx);
  vm.runInContext(names.map(pageFunction).join('\n'), ctx, { filename: 'index.html' });
  return { ctx, el };
}

test('the gift offer comes back when an accepted discount is dropped', () => {
  const { ctx, el } = openPricePage(['updateGiftUI']);
  ctx.updateGiftUI(100);
  assert.equal(el('giftBanner').style.display, 'none'); // a discount is applied: the gift offer steps aside
  ctx.updateGiftUI(null);
  assert.notEqual(el('giftBanner').style.display, 'none');
});

test('the OASIS tab keeps showing the price of an accepted discount code', () => {
  const { ctx, el } = openPricePage(['updateGiftUI', 'updateOasisPrice']);
  ctx.giftOverridePrice = 100;
  ctx.updateGiftUI(100);
  ctx.updateOasisPrice(); // switching to the OASIS tab
  assert.equal(el('oasisPrice').textContent, '$100 USD');
});

test('dropping an accepted discount shows the list price on the OASIS tab again', () => {
  const { ctx, el } = openPricePage(['updateGiftUI']);
  ctx.updateGiftUI(100);
  ctx.updateGiftUI(null);
  assert.equal(el('oasisPrice').textContent, '$149 USD');
});

test('the SOL amount shown follows an accepted discount code, and the list price without one', () => {
  const { ctx, el } = openPricePage(['showSolPrice']);
  ctx.giftOverridePrice = 100;
  ctx.showSolPrice(200);
  assert.equal(el('nftSolPrice').innerText, '0.5000 SOL');
  assert.equal(el('solPriceOASIS').innerText, '$200.00 USD');
  ctx.giftOverridePrice = null;
  ctx.showSolPrice(200);
  assert.equal(el('nftSolPrice').innerText, '0.7450 SOL');
});

test('the SOL price refresh shows its amount through showSolPrice', () => {
  const start = PAGE.indexOf('const fetchSolPrice = () => {');
  assert.ok(start > 0, 'the page refreshes the SOL price');
  const body = PAGE.slice(start, PAGE.indexOf('\n  };\n', start));
  assert.match(body, /showSolPrice\(/);
  assert.doesNotMatch(body, /fiatDisplay/);
});

test('dropping an accepted discount shows the list SOL amount again at once', () => {
  const { ctx, el } = openPricePage(['updateGiftUI', 'showSolPrice']);
  ctx.giftOverridePrice = 100;
  ctx.showSolPrice(200);
  ctx.updateGiftUI(100);
  assert.equal(el('nftSolPrice').textContent, '0.5000 SOL');
  ctx.giftOverridePrice = null;
  ctx.updateGiftUI(null);
  assert.equal(el('nftSolPrice').textContent, '0.7450 SOL');
  assert.notEqual(el('nftSolPrice').style.color, '#ffb300'); // not marked as a special price
});
