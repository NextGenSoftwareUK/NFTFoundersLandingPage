const { sendOrderConfirmation } = require("../lib/confirmationEmail");
const { getRedis } = require("../lib/redisClient");
const { checkSecret, sendRefusal } = require("../lib/adminAuth");
const { limitRoute } = require("../lib/rateLimit");
const { maskEmail, safeMessage } = require("../lib/mask");
const { loadRecord, removeActivation, activationLinkForOrder, orderIdForEmail } = require("../lib/activation");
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

// The link in the buyer's email is the only way to activate the avatar. Redeeming it proves the email: the
// stored verification token verifies it, then the buyer's own password is set. A platform login is used only
// here, for the holder of an unspent key, and nothing is logged that identifies the key or the password.
async function oasisJson(path, init) {
  const r = await fetch(`${OASIS_API_URL}${path}`, init);
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { ok: r.ok, status: r.status, data };
}
const oasisFailed = (r) => !r.ok || !r.data || r.data.result?.isError || r.data.isError;

async function handleActivate(req, res) {
  const { email, key, newPassword } = req.body || {};
  if (typeof email !== 'string' || typeof key !== 'string' || typeof newPassword !== 'string' || !email || !key || !newPassword) {
    return res.status(400).json({ error: "Missing email, key, or newPassword" });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters" });
  }

  const redisClient = await ensureRedis();
  if (await limitRoute({ redis: redisClient, prefix: P, req, res, route: 'activate', who: [email] })) return;

  const record = await loadRecord(redisClient, P, key);
  if (!record) {
    return res.status(404).json({ error: "Activation link has expired or already been used. Please contact support." });
  }
  if (String(record.email || '').toLowerCase() !== email.toLowerCase().trim()) {
    return res.status(403).json({ error: "Email does not match activation record" });
  }

  const { username, verificationToken, avatarId } = record;
  // A record saved at registration names its order, and its key has only ever been emailed. Older records
  // (no order) were also handed to the caller in the mint answer, so they still need their stored token.
  const emailedOnly = !!record.orderId;
  if (!username || !avatarId || (!verificationToken && !emailedOnly)) {
    console.error('[activate] incomplete activation record for order', record.orderId);
    return res.status(500).json({ error: "Incomplete activation record — please contact support" });
  }

  const testMode = process.env.TEST_MODE === 'true';
  const wizardUsername = testMode ? process.env.OASIS_AVATAR_USERNAME_TEST : process.env.OASIS_AVATAR_USERNAME_LIVE;
  const wizardPassword = testMode ? process.env.OASIS_AVATAR_PASSWORD_TEST : process.env.OASIS_AVATAR_PASSWORD_LIVE;
  const json = { "Content-Type": "application/json" };

  const login = await oasisJson('/api/avatar/authenticate', { method: "POST", headers: json, body: JSON.stringify({ username: wizardUsername, password: wizardPassword }) });
  if (oasisFailed(login)) throw new Error(`platform login failed (${login.status})`);
  const wizardJwt = login.data?.result?.result?.jwtToken ?? login.data?.result?.jwtToken;
  if (!wizardJwt) throw new Error('platform login returned no token');

  // The email is proven by the emailed key, so it is verified now. The stored token is used when WEB4 gave
  // one at registration. WEB4 leaves the token out of its register answer, so the avatar of a record that was
  // only ever emailed is verified through the platform's own verify route instead; WEB4 refuses the sign-in of
  // an unverified avatar, so if that fails no password is set and the key is kept for another try.
  // For an older record, a token that was already used does not stop the buyer from choosing a password.
  let verified = false;
  if (verificationToken) {
    verified = !oasisFailed(await oasisJson(`/api/avatar/verify-email?token=${encodeURIComponent(verificationToken)}`, { method: "GET" }));
  }
  if (!verified && emailedOnly) {
    const platformVerify = await oasisJson(`/api/avatar/${encodeURIComponent(avatarId)}/verify`, {
      method: "POST",
      headers: { ...json, "Authorization": `Bearer ${wizardJwt}` }
    });
    verified = !oasisFailed(platformVerify) && platformVerify.data.result?.result !== false;
    if (!verified) throw new Error(`email verification failed (${platformVerify.status})`);
  }
  if (!verified) console.warn('[activate] email verification was not accepted for order', record.orderId);

  const update = await oasisJson(`/api/Avatar/update-by-id/${encodeURIComponent(avatarId)}`, {
    method: "POST",
    headers: { ...json, "Authorization": `Bearer ${wizardJwt}` },
    body: JSON.stringify({ password: newPassword, confirmPassword: newPassword })
  });
  if (oasisFailed(update)) throw new Error(`password update failed (${update.status})`);

  // Sign the buyer in with the new password for the portal; some OASIS builds accept the email as the username.
  let freshJwt = null;
  let avatarObj = null;
  for (const name of [username, email]) {
    const auth = await oasisJson('/api/avatar/authenticate', { method: "POST", headers: json, body: JSON.stringify({ username: name, password: newPassword }) });
    if (auth.data && !auth.data.result?.isError) {
      freshJwt = auth.data.result?.result?.jwtToken ?? auth.data.result?.jwtToken ?? null;
      avatarObj = auth.data.result?.result ?? auth.data.result ?? null;
      if (freshJwt) break;
    }
  }

  // Preserve the stored username so the portal shows the correct identity
  const portalAvatar = (avatarObj && freshJwt)
    ? { ...avatarObj, jwtToken: freshJwt, username: username || avatarObj.username || avatarObj.UserName }
    : null;

  await removeActivation({ redis: redisClient, prefix: P, key, record });
  return res.status(200).json({ success: true, avatar: portalAvatar });
}

// Sends the activation link again, and nothing else: no avatar is changed and no platform login is used.
// The link goes only to the email stored on a minted order whose avatar is still waiting. Every answer is the
// same, and is sent no sooner than CODE_ANSWER_MS after the request passed the limits, whether or not a link
// was emailed (sending takes a few hundred milliseconds) and whether or not sending worked, so neither its
// content nor its timing shows which addresses have a waiting avatar. now() and wait(ms) are the clock and
// the pause (replaced in tests).
async function handleResendActivation(req, res, { now = Date.now, wait = pause } = {}) {
  const { email } = req.body || {};
  if (typeof email !== 'string' || !email.includes('@') || email.length > 254) return res.status(400).json({ error: "Missing email" });

  const redisClient = await ensureRedis();
  if (await limitRoute({ redis: redisClient, prefix: P, req, res, route: 'resendActivation', who: [email], now })) return;

  const started = now();
  const done = async () => {
    const left = CODE_ANSWER_MS - (now() - started);
    if (left > 0) await wait(left);
    return res.status(200).json({ success: true });
  };
  const orderId = await orderIdForEmail({ redis: redisClient, prefix: P, email });
  if (!orderId) return done();
  const raw = await redisClient.get(`${P}order:${orderId}`);
  let order = null;
  try { order = raw ? JSON.parse(raw) : null; } catch { order = null; }
  if (!order || order.status !== 'minted' || String(order.email || '').toLowerCase() !== email.toLowerCase().trim()) return done();
  if (!(await activationLinkForOrder({ redis: redisClient, prefix: P, order, testMode: TEST_MODE }))) return done();

  try {
    await sendOrderConfirmation({
      redis: redisClient, prefix: P, order, testMode: TEST_MODE,
      send: (mail) => resendWithRetry({ from: process.env.EMAIL_FROM, ...mail })
    });
  } catch (e) {
    console.warn('[resend-activation] link not sent:', safeMessage(e));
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
