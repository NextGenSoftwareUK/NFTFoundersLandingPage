const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const R = require('../admin-render');

const PAYLOADS = [
  '<img src=x onerror=alert(1)>',
  '"><script>alert(1)</script>',
  "'><svg onload=alert(1)>"
];
const fmt = (t) => (t ? new Date(t).toISOString() : '—');
const noMarkup = (html) => {
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<svg/i);
};

test('escapeHtml escapes markup characters', () => {
  assert.equal(R.escapeHtml('<a href="x">\'&`'), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#96;');
  assert.equal(R.escapeHtml(null), '');
});

test('order rows render stored values as text', () => {
  for (const p of PAYLOADS) {
    const html = R.renderOrderRows([{
      orderId: p, tier: p, type: p, status: p, email: p, wallet: p, signature: p,
      mintTx: p, avatarId: p, avatarActivationUrl: p, avatarActivationKey: p,
      paymentSignature: p, avatarProvisionWarning: p, priceSOL: p, createdAt: 1
    }], fmt);
    noMarkup(html);
  }
});

test('order rows do not place stored values in script-bearing attributes', () => {
  const html = R.renderOrderRows([{ orderId: "x');alert(1);('", wallet: 'w' }], fmt);
  assert.doesNotMatch(html, /onclick=/i);
  assert.match(html, /data-id="x&#39;\);alert\(1\);\(&#39;"/);
});

test('activation links only use http(s) URLs', () => {
  const html = R.renderOrderRows([{ orderId: 'a', avatarActivationUrl: 'javascript:alert(1)' }], fmt);
  assert.doesNotMatch(html, /href="javascript:/i);
});

test('waitlist items render stored emails as text', () => {
  for (const p of PAYLOADS) {
    const html = R.renderWaitlistItems([p], { [p]: { genesisPrice: p, expiresAt: 0 } }, Date.now());
    noMarkup(html);
    assert.doesNotMatch(html, /onclick=/i);
  }
});

test('admin page uses the shared renderers and has no unescaped stored-value interpolation', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  assert.match(html, /admin-render\.js/);
  assert.match(html, /AdminRender\.renderOrderRows/);
  assert.match(html, /AdminRender\.renderWaitlistItems/);
  assert.doesNotMatch(html, /\$\{o\.(email|wallet|tier|status|avatarProvisionWarning)\}/);
  assert.doesNotMatch(html, /\$\{e\}/);
});
