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

const makeElement = () => ({ textContent: '', innerText: '', innerHTML: '', value: '', disabled: false, style: {}, dataset: {} });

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
