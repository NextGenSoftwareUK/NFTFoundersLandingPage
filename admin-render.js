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

  function renderOrderRows(orders, fmt, now, cluster) {
    if (now === undefined) now = Date.now();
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
        ['MINT ADDRESS',       cell(o.mintAddress)],
        ['SOL PRICE AT ORDER', o.solPriceUSD ? `$${escapeHtml(Number(o.solPriceUSD).toLocaleString())}` : '—'],
        ['AVATAR ID',          cell(o.avatarId)],
        ['AVATAR CREATED',     o.avatarCreated != null ? escapeHtml(String(o.avatarCreated)) : '—'],
        ['ACTIVATION URL',     activation ? `<a href="${escapeHtml(activation)}" target="_blank" rel="noopener">${escapeHtml(activation)}</a>` : cell(o.avatarActivationUrl)],
        ['ACTIVATION KEY',     cell(o.avatarActivationKey)],
        ['PAYMENT SIG',        cell(o.paymentSignature)],
        ['MINT UNKNOWN SINCE', o.mintUnknownAt ? escapeHtml(fmt(o.mintUnknownAt)) : '—'],
        ['MINT UNKNOWN REASON', cell(o.mintUnknownReason)]
      ];
      // A mint whose outcome is unknown (or a mint that was stopped half way) needs a decision from the admin.
      const decision = o.status === 'mint_unknown' || o.status === 'minting';
      // OASIS may still finish the last mint request until retryAfter; the server refuses a retry before then.
      const waitUntil = decision && Number(o.retryAfter) > now ? Number(o.retryAfter) : null;
      const walletUrl = `https://solscan.io/account/${encodeURIComponent(o.wallet || '')}${cluster === 'devnet' ? '?cluster=devnet' : ''}`;
      // A retry is sent only after the admin ticks that both wallets were checked.
      const walletCheck = decision && !o.mintTx
        ? `<div class="detail-warn">Buyer wallet: <code>${cell(o.wallet)}</code>${o.wallet ? ` · <a href="${escapeHtml(walletUrl)}" target="_blank" rel="noopener">View on Solscan</a>` : ''}<br><label><input type="checkbox" id="retry-checked-${id}"> I checked the buyer's wallet and the OASIS minting wallet, and the NFT for this order is in neither.</label><div id="retry-status-${id}" role="status"></div></div>`
        : '';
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
              ${o.status === 'paid' ? `<div class="detail-warn">⚠ This order is paid but has no NFT yet.${o.lastMintError ? ` Last attempt: ${escapeHtml(o.lastMintError)}` : ''}</div>` : ''}
              ${decision && o.mintTx ? `<div class="detail-warn">⚠ The NFT was made but its delivery to the buyer was not confirmed. Check the buyer's wallet; if it is not there, send it, then mark the order minted.</div>` : ''}
              ${decision && !o.mintTx ? `<div class="detail-warn">⚠ The mint request was sent but its result is not known. Check both the buyer's wallet and the OASIS minting wallet on chain. If the NFT is with the buyer, mark the order minted. If it is in the OASIS wallet, or the reason says it was minted, send it to the buyer and do not retry. Retry only when neither wallet holds it.</div>` : ''}
              ${waitUntil ? `<div class="detail-warn">⏳ Wait until ${escapeHtml(fmt(waitUntil))} before you decide: OASIS may still finish the last mint request until then.</div>` : ''}
              ${walletCheck}
              <div style="margin-top:14px;text-align:right;">
                ${decision ? `<button data-action="mark-minted" data-id="${escapeHtml(o.orderId)}" style="padding:7px 18px;margin-right:8px;border-radius:7px;background:rgba(0,204,68,.1);border:1px solid rgba(0,204,68,.3);color:#00cc44;font-family:'Orbitron',sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;cursor:pointer;">✓ MARK MINTED</button>${o.mintTx ? '' : `<button data-action="retry-mint" data-id="${escapeHtml(o.orderId)}" style="padding:7px 18px;margin-right:8px;border-radius:7px;background:rgba(240,165,0,.1);border:1px solid rgba(240,165,0,.3);color:#f0a500;font-family:'Orbitron',sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;cursor:pointer;">↻ RETRY MINT</button>`}` : ''}
                ${o.status === 'minted' && !o.mintAddress ? `<button data-action="set-mint-address" data-id="${escapeHtml(o.orderId)}" style="padding:7px 18px;margin-right:8px;border-radius:7px;background:rgba(240,165,0,.1);border:1px solid rgba(240,165,0,.3);color:#f0a500;font-family:'Orbitron',sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;cursor:pointer;">SET MINT ADDRESS</button>` : ''}
                ${o.status === 'paid' ? `<button data-action="mint-paid" data-id="${escapeHtml(o.orderId)}" style="padding:7px 18px;margin-right:8px;border-radius:7px;background:rgba(240,165,0,.1);border:1px solid rgba(240,165,0,.3);color:#f0a500;font-family:'Orbitron',sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;cursor:pointer;">↻ MINT NOW</button>` : ''}
                ${decision
                  ? `<button data-action="delete-order" data-id="${escapeHtml(o.orderId)}" data-place="keep" title="The tier keeps counting this place (the NFT exists, or it is not clear)" style="padding:7px 18px;margin-right:8px;border-radius:7px;background:rgba(255,50,50,.1);border:1px solid rgba(255,50,50,.3);color:#ff6b6b;font-family:'Orbitron',sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;cursor:pointer;">✕ DELETE · KEEP PLACE</button><button data-action="delete-order" data-id="${escapeHtml(o.orderId)}" data-place="release" title="Only when the wallet on chain shows no NFT for this order" style="padding:7px 18px;border-radius:7px;background:rgba(255,50,50,.1);border:1px solid rgba(255,50,50,.3);color:#ff6b6b;font-family:'Orbitron',sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;cursor:pointer;">✕ DELETE · RELEASE PLACE</button>`
                  : `<button data-action="delete-order" data-id="${escapeHtml(o.orderId)}" style="padding:7px 18px;border-radius:7px;background:rgba(255,50,50,.1);border:1px solid rgba(255,50,50,.3);color:#ff6b6b;font-family:'Orbitron',sans-serif;font-size:10px;font-weight:700;letter-spacing:.1em;cursor:pointer;">✕ DELETE ORDER</button>`}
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
