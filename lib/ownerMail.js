// Emails the shop owner. The addresses come from OWNER_NOTIFICATION_EMAIL (comma separated).
const { sendMail } = require('./mailer');
const { safeMessage } = require('./mask');

const ownerAddresses = (env = process.env) => (env.OWNER_NOTIFICATION_EMAIL || '').split(',').map((e) => e.trim()).filter(Boolean);

// Resolves to false when no address is configured; rejects when the send fails.
async function mailOwner({ subject, html, env = process.env, send = sendMail }) {
  const to = ownerAddresses(env);
  if (!to.length) {
    console.warn('[owner-mail] OWNER_NOTIFICATION_EMAIL is not set, so nobody was told:', safeMessage(subject));
    return false;
  }
  await send({ to, subject, html });
  return true;
}

module.exports = { mailOwner };
