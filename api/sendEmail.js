const { sendOrderConfirmation } = require("../lib/confirmationEmail");
const { getRedis } = require("../lib/redisClient");
const { checkSecret, sendRefusal } = require("../lib/adminAuth");
const { limitRoute } = require("../lib/rateLimit");
const { maskEmail, safeMessage } = require("../lib/mask");
const crypto = require('crypto');
const { createActivationClient, buildActivationUrl } = require("../lib/activation");
const { sendMail } = require('../lib/mailer');
const { escapeHtml } = require('../lib/escapeHtml');
const { CODE_ANSWER_MS } = require("../lib/emailCode");

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The scheduled job (Vercel cron) sends Authorization: Bearer <CRON_SECRET>. It is checked here, once, in
// constant time; while CRON_SECRET is not set every request for the queue is refused.
async function cronRefusal(req, redis) {
  const header = String((req.headers && req.headers.authorization) || '');
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  return checkSecret({
    redis, req, scope: 'cron', supplied, expected: process.env.CRON_SECRET, unset: 'CRON_SECRET env var not set'
  });
}

const TEST_MODE = process.env.TEST_MODE === 'true';
const P = TEST_MODE ? 'test:' : '';

// The client comes from lib/redisClient.js, which replaces a dropped connection.
const ensureRedis = () => getRedis();

const OASIS_API_URL = TEST_MODE
  ? process.env.OASIS_API_URL_TEST
  : process.env.OASIS_API_URL_LIVE;

async function resendWithRetry(payload, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.RESEND_API_KEY}` },
      body: JSON.stringify(payload)
    });
    if (res.ok) return res;
    lastErr = `Resend error (${res.status})`;
    console.warn(`[sendEmail] Resend attempt ${attempt} failed (${res.status})`);
    if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 2000 * attempt));
  }
  // All retries exhausted — push to queue for later retry
  await queueFailedEmail(payload).catch(e => console.error('[sendEmail] failed to queue email:', safeMessage(e)));
  throw new Error(lastErr);
}

async function queueFailedEmail(payload) {
  const redisClient = await ensureRedis();
  const entry = { payload, queuedAt: Date.now(), attempts: 0 };
  await redisClient.lPush(`${P}email-queue`, JSON.stringify(entry));
  console.warn('[sendEmail] email queued for later retry:', maskEmail(payload.to));
}

async function handleProcessEmailQueue(req, res) {
  const redisClient = await ensureRedis();
  const refusal = await cronRefusal(req, redisClient);
  if (refusal) return sendRefusal(res, refusal);
  const results = { sent: 0, failed: 0, remaining: 0 };

  // Process up to 20 queued emails per call
  for (let i = 0; i < 20; i++) {
    const raw = await redisClient.rPop(`${P}email-queue`);
    if (!raw) break;

    let entry;
    try { entry = JSON.parse(raw); } catch { results.failed++; continue; }

    try {
      const res2 = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.RESEND_API_KEY}` },
        body: JSON.stringify(entry.payload)
      });
      if (res2.ok) {
        results.sent++;
        console.log('[sendEmail] queued email sent ok:', maskEmail(entry.payload.to));
      } else {
        entry.attempts = (entry.attempts || 0) + 1;
        if (entry.attempts < 10) {
          await redisClient.lPush(`${P}email-queue`, JSON.stringify(entry));
          console.warn(`[sendEmail] queued email still failing (attempt ${entry.attempts}), re-queued (status ${res2.status})`);
        } else {
          console.error('[sendEmail] queued email exceeded max attempts, dropping:', maskEmail(entry.payload.to), res2.status);
        }
        results.failed++;
      }
    } catch (e) {
      entry.attempts = (entry.attempts || 0) + 1;
      if (entry.attempts < 10) await redisClient.lPush(`${P}email-queue`, JSON.stringify(entry));
      results.failed++;
    }
  }

  results.remaining = await redisClient.lLen(`${P}email-queue`);
  return res.status(200).json({ success: true, ...results });
}


async function handleResendConfirmation(req, res) {
  const { orderId, secret } = req.body || {};
  const redisClient = await ensureRedis();
  if (!process.env.EMAIL_QUEUE_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  const refusal = await checkSecret({ redis: redisClient, req, scope: 'mailsecret', supplied: secret, expected: process.env.EMAIL_QUEUE_SECRET });
  if (refusal) return sendRefusal(res, refusal);
  if (!orderId) return res.status(400).json({ error: 'Missing orderId' });

  const raw = await redisClient.get(`${P}order:${orderId}`);
  if (!raw) return res.status(404).json({ error: 'Order not found' });

  const order = JSON.parse(raw);
  if (order.status !== 'minted') return res.status(400).json({ error: `Order status is '${order.status}', not minted` });

  if (!order.email) return res.status(400).json({ error: 'Order has no email address' });

  await sendOrderConfirmation({
    redis: redisClient, prefix: P, order, testMode: TEST_MODE,
    send: (mail) => resendWithRetry({ from: process.env.EMAIL_FROM, ...mail })
  });
  return res.status(200).json({ success: true });
}

const ALLOWED_ORIGINS = new Set([
  "https://oportal.oasisomniverse.one",
  "https://dev.oportal.oasisomniverse.one",
  ...(TEST_MODE ? ["http://dev.localhost:4173"] : [])
]);

function getCorsHeaders(req) {
  const origin = req.headers.origin || '';
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://oportal.oasisomniverse.one",
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  };
}

// The emailed key is claimed atomically by WEB4 before the buyer's credentials are changed.
async function oasisJson(path, init) {
  const r = await fetch(new URL(path, OASIS_API_URL), { ...init, redirect: 'error' });
  const data = await r.json();
  return { ok: r.ok, status: r.status, data };
}
const oasisFailed = r => !r.ok || !r.data || r.data.result?.isError || r.data.isError;

async function handleActivate(req, res) {
  const { email, key, newPassword } = req.body || {};
  if (typeof email !== 'string' || typeof key !== 'string' || typeof newPassword !== 'string' ||
      !email || !key || newPassword.length < 8) {
    return res.status(400).json({ error: 'Email, activation key, and password of at least 8 characters are required' });
  }

  const redisClient = await ensureRedis();
  if (await limitRoute({ redis: redisClient, prefix: P, req, res, route: 'activate', who: [email] })) return;
  const client = await createActivationClient(TEST_MODE);
  const claimId = crypto.randomUUID();
  const record = await client.post('claim', { email, key, claimId });
  if (!record) return res.status(404).json({ error: 'Activation link has expired or already been used. Request a new link.' });

  const avatarId = record.buyerAvatarId;
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + client.token };
  try {
    const verify = await oasisJson('/api/avatar/' + encodeURIComponent(avatarId) + '/verify', { method: 'POST', headers });
    if (oasisFailed(verify) || verify.data.result?.result !== true)
      throw new Error('Email verification was not acknowledged');
  } catch (error) {
    // No password operation has started. Release eligibility for a new emailed link.
    await client.post('finish', { email, claimId, activated: false });
    throw error;
  }

  // If the password operation loses its acknowledgement, independently authenticate the exact buyer
  // before consuming the claim. An uncertain result stays claimed, preventing a concurrent reset.
  let acknowledged = false;
  try {
    const update = await oasisJson('/api/Avatar/update-by-id/' + encodeURIComponent(avatarId), {
      method: 'POST', headers, body: JSON.stringify({ password: newPassword, confirmPassword: newPassword })
    });
    acknowledged = !oasisFailed(update);
  } catch {}
  const auth = await oasisJson('/api/avatar/authenticate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: record.username, password: newPassword })
  });
  const avatar = auth.data?.result?.result;
  const jwt = avatar?.jwtToken;
  if (oasisFailed(auth) || !jwt || (avatar.id || avatar.avatarId) !== avatarId) {
    throw new Error(acknowledged ? 'Password confirmation could not be read back' : 'Password operation could not be confirmed');
  }
  await client.post('finish', { email, claimId, activated: true });
  return res.status(200).json({ success: true, avatar: { ...avatar, username: record.username } });
}

// Always return the same public response. A durable issued record can be reissued after its original link expires.
async function handleResendActivation(req, res, { now = Date.now, wait = pause } = {}) {
  const { email } = req.body || {};
  if (typeof email !== 'string' || !email.includes('@') || email.length > 254)
    return res.status(400).json({ error: 'Missing email' });
  const to = email.trim().toLowerCase();
  const redisClient = await ensureRedis();
  if (await limitRoute({ redis: redisClient, prefix: P, req, res, route: 'resendActivation', who: [to], now })) return;

  const started = now();
  const done = async () => {
    const left = CODE_ANSWER_MS - (now() - started);
    if (left > 0) await wait(left);
    return res.status(200).json({ success: true });
  };

  try {
    const client = await createActivationClient(TEST_MODE);
    const pending = await client.post('read', { email: to });
    if (!pending || !['registered', 'issued', 'minted'].includes(pending.state)) return done();
    let confirmMinted = false;
    if (pending.state === 'registered') {
      // Initial issuance may have failed after a successful mint. Confirm the existing paid order before issuing.
      const raw = await redisClient.get(P + 'order:' + pending.orderId);
      const order = raw ? JSON.parse(raw) : null;
      if (!order || order.status !== 'minted' || String(order.email || '').trim().toLowerCase() !== to) return done();
      confirmMinted = true;
    }
    const key = await client.post('issue', { email: to, orderId: pending.orderId, confirmMinted });
    const activationUrl = buildActivationUrl({ email: to, key, testMode: TEST_MODE });
    await sendMail({
      to, subject: 'Activate your OASIS Avatar',
      html: '<p>Your replacement activation link expires in 30 days.</p><p><a href="' +
        escapeHtml(activationUrl) + '">Activate your OASIS Avatar</a></p>'
    });
  } catch (error) {
    console.warn('[resend-activation] link not sent:', safeMessage(error));
  }
  return done();
}

// deps.now() and deps.wait(ms): the clock and the pause for the resend-activation answer time.
function createHandler(deps = {}) {
  return async function handler(req, res) {
    Object.entries(getCorsHeaders(req)).forEach(([k, v]) => res.setHeader(k, v));
    if (req.method === "OPTIONS") return res.status(204).end();

    // Vercel cron fires GET — use it to drain the email queue
    if (req.method === "GET") return await handleProcessEmailQueue(req, res);

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    try {
      if (req.body?.action === 'activate') return await handleActivate(req, res);
      if (req.body?.action === 'resend-activation') return await handleResendActivation(req, res, deps);
      if (req.body?.action === 'resend-confirmation') return await handleResendConfirmation(req, res);
      if (req.body?.action === 'process-email-queue') return await handleProcessEmailQueue(req, res);
      return res.status(400).json({ error: 'Unknown action' });
    } catch (e) {
      console.error('[sendEmail] error:', safeMessage(e));
      return res.status(500).json({ error: 'Request failed' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
