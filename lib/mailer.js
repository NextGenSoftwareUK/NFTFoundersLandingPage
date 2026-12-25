const { mailFetch } = require('./testCopy');
// Sends one email through Resend. Used only with server-built content and recipients.
async function sendMail({ to, subject, html }) {
  const res = await mailFetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
    body: JSON.stringify({ from: process.env.EMAIL_FROM, to, subject, html })
  });
  if (!res.ok) throw new Error(`Mail send failed (${res.status})`);
}

module.exports = { sendMail };
