// Fixed confirmation email. Every value comes from the stored order or server configuration,
// and each one is escaped before it is placed in the markup.
const { TIERS } = require('./tiers');
const { escapeHtml, safeHttpUrl } = require('./escapeHtml');
const { sendMail } = require('./mailer');
const { activationLinkForOrder } = require('./activation');

function explorerUrl(txHash, testMode) {
  if (!txHash) return null;
  return `https://explorer.solana.com/tx/${encodeURIComponent(txHash)}${testMode ? '?cluster=devnet' : ''}`;
}

// activationUrl: the link for a newly registered avatar, looked up from the saved activation record.
function buildConfirmationEmail({ order, earlyBird = false, testMode = false, activationUrl: link = null }) {
  const tier = TIERS[order.tier] || TIERS.supporter;
  const activationUrl = safeHttpUrl(link);
  const url = explorerUrl(order.mintTx, testMode);
  const tx = order.mintTx ? `${order.mintTx.slice(0, 24)}...${order.mintTx.slice(-8)}` : '';

  const subject = activationUrl
    ? `Activate your OASIS Avatar — ${tier.label}`
    : `🌌 Your OASIS Founder NFT is confirmed — ${tier.label}`;

  const html = `
    <div style="background:#01040f;color:#e0e0e0;font-family:sans-serif;padding:40px;max-width:560px;margin:0 auto;border-radius:16px;border:1px solid #00e5ff22">
      <h1 style="color:#00e5ff;margin:0 0 8px">${activationUrl ? 'MINT SUCCESSFUL + ACTIVATION REQUIRED' : 'MINT SUCCESSFUL'}</h1>
      <div style="text-align:center;margin-bottom:24px">
        <img src="${escapeHtml(tier.imageUrl)}" alt="Your OASIS Founder NFT" style="max-width:280px;width:100%;border-radius:12px;border:1px solid #00e5ff44" />
      </div>
      <div style="background:#0a0f2a;border-radius:12px;padding:24px;margin-bottom:24px">
        <p style="margin:0 0 8px;font-size:18px"><strong>${escapeHtml(tier.label)}</strong></p>
        <p style="margin:8px 0;color:#888">Chain: Solana SPL</p>
        ${earlyBird ? `<p style="margin:8px 0;color:#00cc44;font-weight:700">🐦 Early Bird Supporter</p>` : ''}
        ${url ? `<p style="margin:8px 0;color:#888">Transaction: <a href="${escapeHtml(url)}" style="color:#00e5ff;text-decoration:none">${escapeHtml(tx)}</a></p>` : ''}
      </div>
      ${activationUrl ? `
      <div style="background:#071022;border-radius:12px;padding:20px;margin-bottom:24px;border:1px solid #00e5ff33">
        <p style="margin:0 0 10px;font-size:16px"><strong>Your OASIS Avatar Needs Activation</strong></p>
        <p style="margin:0 0 14px;color:#f0a500;font-size:12px">This link expires in 30 days.</p>
        <a href="${escapeHtml(activationUrl)}" style="display:inline-block;padding:10px 18px;border:1px solid #00e5ff44;border-radius:8px;color:#00e5ff;text-decoration:none;font-size:13px;font-weight:600" target="_blank" rel="noopener">Activate Your Avatar</a>
      </div>` : ''}
      <p style="color:#a8bfd8;font-size:13px">Questions? Contact us on Telegram: <a href="https://t.me/oasisweb4chat" style="color:#00e5ff;text-decoration:none">https://t.me/oasisweb4chat</a></p>
      <hr style="border:none;border-top:1px solid #ffffff11;margin:24px 0">
      <p style="color:#6a80a8;font-size:11px;margin:0">OASIS · Founder Access Program</p>
    </div>`;

  return { subject, html };
}

// Sends the confirmation for a minted order from the template above, only to the email stored on the order.
// earlyBird is read from the waitlist unless the caller already has it. Returns false when the order has no
// email; a failed send throws. send({ to, subject, html }) defaults to one Resend request.
async function sendOrderConfirmation({ redis, prefix, order, testMode = false, earlyBird, send = sendMail }) {
  const to = String(order.email || '').trim();
  if (!to) return false;
  const isEarlyBird = earlyBird !== undefined
    ? !!earlyBird
    : !!(await redis.sIsMember(`${prefix}waitlist:emails`, to.toLowerCase()));
  const activation = await activationLinkForOrder({ redis, prefix, order, testMode });
  const mail = buildConfirmationEmail({ order, earlyBird: isEarlyBird, testMode, activationUrl: activation && activation.url });
  // Activation credentials must not enter the existing general-purpose queued email store.
  const deliver = activation ? sendMail : send;
  await deliver({ to, subject: mail.subject, html: mail.html });
  return true;
}

module.exports = { buildConfirmationEmail, sendOrderConfirmation };
