// Rendering helpers for admin.html. Every stored value passes through escapeHtml
// (or safeUrl) before it is placed in markup. Loads in the browser and in Node.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AdminRender = factory();
})(typeof self !== 'undefined' ? self : this, function () {

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/`/g, '&#96;');
  }

  // Returns the URL when it is http(s), otherwise null.
  function safeUrl(value) {
    try {
      const u = new URL(String(value));
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch (e) { return null; }
  }

  function cssToken(value) {
    return String(value == null ? '' : value).replace(/[^a-zA-Z0-9_-]/g, '');
  }

  function renderOverrideChips(ov, now) {
    if (!ov) return '';
    const tiers = [
      { key: 'genesisPrice',   label: 'GENESIS',   cls: 'genesis' },
      { key: 'corePrice',      label: 'CORE',      cls: 'core' },
      { key: 'supporterPrice', label: 'SUPPORTER', cls: 'supporter' }
    ];
    const expired = ov.expiresAt && ov.expiresAt < now;
    const expiryTag = ov.expiresAt
      ? (expired
        ? ` <span style="color:#ff4d6d;font-size:10px;font-family:'Share Tech Mono',monospace;font-weight:700">[EXPIRED]</span>`
        : ` <span style="color:#a8bfd8;font-size:10px;font-family:'Share Tech Mono',monospace">exp ${escapeHtml(new Date(ov.expiresAt).toLocaleDateString())}</span>`)
      : '';
    return tiers.map(({ key, label, cls }) => {
      const v = ov[key];
      if (v === null || v === undefined) return '';
      const chipStyle = expired ? 'opacity:.45;text-decoration:line-through;' : '';
      return v === 0
        ? `<span class="ov-chip ov-${cls}" style="${chipStyle}">🎁 ${label}: FREE</span>`
        : `<span class="ov-chip ov-${cls}" style="${chipStyle}">⚡ ${label}: $${escapeHtml(v)}</span>`;
    }).join('') + expiryTag;
  }

  function renderOrderRows(orders, fmt) {
    if (!orders.length) return '<tr class="empty-row"><td colspan="9">No orders found in Redis</td></tr>';
    return orders.map(o => {
      const id = escapeHtml(o.orderId || Math.random().toString(36).slice(2));
      const cell = (v) => (v ? escapeHtml(v) : '—');
      const solscan = tx => tx ? `<a href="https://solscan.io/tx/${encodeURIComponent(tx)}" target="_blank" rel="noopener">${escapeHtml(tx)}</a>` : '—';
      const activation = safeUrl(o.avatarActivationUrl);
      const fields = [
        ['ORDER ID',           cell(o.orderId)],
        ['MINTED AT',          escapeHtml(fmt(o.mintedAt))],
        ['PAID AT',            escapeHtml(fmt(o.paidAt))],
        ['MINT TX',            solscan(o.mintTx)],
        ['SEND TX',            solscan(o.sendTx)],
        ['SOL PRICE AT ORDER', o.solPriceUSD ? `$${escapeHtml(Number(o.solPriceUSD).toLocaleString())}` : '—'],
        ['AVATAR ID',          cell(o.avatarId)],
        ['AVATAR CREATED',     o.avatarCreated != null ? escapeHtml(String(o.avatarCreated)) : '—'],
        ['ACTIVATION URL',     activation ? `<a href="${escapeHtml(activation)}" target="_blank" rel="noopener">${escapeHtml(activation)}</a>` : cell(o.avatarActivationUrl)],
        ['ACTIVATION KEY',     cell(o.avatarActivationKey)],
        ['PAYMENT SIG',        cell(o.paymentSignature)]
      ];
      return `
        <tr class="order-row" data-action="toggle-detail" data-id="${id}">
          <td><span class="chevron" id="chevron-${id}">▶</span></td>
          <td class="mono" style="font-size:11px;color:var(--dim);white-space:nowrap">${escapeHtml(fmt(o.createdAt))}</td>
          <td><span class="badge badge-${cssToken(o.tier)}">${escapeHtml((o.tier || '?').toUpperCase())}</span></td>
          <td><span class="badge badge-${o.type === 'sol' ? 'sol' : 'card'}">${escapeHtml((o.type || '?').toUpperCase())}</span></td>
          <td><span class="badge badge-${cssToken(o.status)}">${escapeHtml((o.status || '?').toUpperCase())}</span></td>
          <td class="mono">$${o.priceUSD != null ? escapeHtml(Number(o.priceUSD).toLocaleString()) : '—'}${o.priceSOL ? `<br><span style="color:var(--dim);font-size:10px">${escapeHtml(o.priceSOL)} SOL</span>` : ''}</td>
          <td class="addr">${cell(o.email)}</td>
          <td class="addr">${cell(o.wallet)}</td>
          <td class="addr">${cell(o.signature || o.paymentIntentId)}</td>
        </tr>
        <tr class="detail-row" id="detail-${id}">
          <td colspan="9">
            <div class="detail-panel">
              <div class="detail-grid">
                ${fields.map(([k, v]) => `<div class="detail-field"><div class="detail-key">${k}</div><div class="detail-val">${v}</div></div>`).join('')}
              </div>
              ${o.avatarProvisionWarning ? `<div class="detail-warn">⚠ ${escapeHtml(o.avatarProvisionWarning)}</div>` : ''}
              <div style="margin-top:14px;text-align:right;">
                <button data-action="delete-order" data-id="${escapeHtml(o.orderId)}" style="padding:7px 18px;border-radius:7px;background:rgba(255,50,50,.1);border:1px solid rgba(255,50,50,.3);color:#ff6b6b;font-family:'Orbitron',sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;cursor:pointer;">✕ DELETE ORDER</button>
              </div>
            </div>
          </td>
        </tr>`;
    }).join('');
  }

  function renderWaitlistItems(emails, overrides, now) {
    if (!emails.length) {
      return '<div style="text-align:center;color:var(--dim);font-family:Share Tech Mono,monospace;font-size:12px;padding:20px">No emails in waitlist</div>';
    }
    return emails.map(e => `
      <div class="email-item">
        <span class="email-dot"></span>
        <span class="email-addr">${escapeHtml(e)}</span>
        ${renderOverrideChips((overrides || {})[e], now)}
        <button class="btn-override-edit" data-action="override" data-email="${escapeHtml(e)}">OVERRIDE</button>
        <button class="btn-remove-email" data-action="remove-email" data-email="${escapeHtml(e)}">✕ REMOVE</button>
      </div>`).join('');
  }

  return { escapeHtml, safeUrl, renderOverrideChips, renderOrderRows, renderWaitlistItems };
});
