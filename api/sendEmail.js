const { guardRoute, mailFetch } = require('../lib/testCopy');
const crypto = require("crypto");
const { sendOrderConfirmation } = require("../lib/confirmationEmail");
const { getRedis } = require("../lib/redisClient");

// Constant-time comparison of a supplied secret with the configured one; false when either is missing.
function secretMatches(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string' || !supplied || !expected) return false;
  const digest = (v) => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(digest(supplied), digest(expected));
}

const TEST_MODE = process.env.TEST_MODE === 'true';
const P = TEST_MODE ? 'test:' : '';

// The client comes from lib/redisClient.js, which replaces a dropped connection.
const ensureRedis = () => getRedis();

const OASIS_API_URL = TEST_MODE
  ? process.env.OASIS_API_URL_TEST
  : process.env.OASIS_API_URL_LIVE;
console.log('[sendEmail] OASIS_API_URL:', OASIS_API_URL, '| TEST_MODE:', TEST_MODE);
const ACTIVATION_PORTAL_URL = TEST_MODE
  ? "https://dev.oportal.oasisomniverse.one/activate.html"
  : "https://oportal.oasisomniverse.one/activate.html";
const ACTIVATION_TTL_SECONDS = 60 * 60 * 24 * 30;

function randomPassword(length = 20) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%";
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

function randomUUID() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

async function resendWithRetry(payload, maxAttempts = 3) {
  let lastErr;
  // One key for every attempt at this message, queued ones included, so the mail service sends it once.
  const idempotencyKey = crypto.randomUUID();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await mailFetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.RESEND_API_KEY}`, "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(payload)
    });
    if (res.ok) return res;
    lastErr = `Resend error: HTTP ${res.status}`;
    console.warn(`[sendEmail] Resend attempt ${attempt} failed (${res.status})`);
    if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 2000 * attempt));
  }
  // All retries exhausted — push to queue for later retry
  await queueFailedEmail(payload, idempotencyKey).catch(e => console.error('[sendEmail] failed to queue email:', e.message));
  throw new Error(lastErr);
}

async function queueFailedEmail(payload, idempotencyKey) {
  const redisClient = await ensureRedis();
  const entry = { payload, idempotencyKey, queuedAt: Date.now(), attempts: 0 };
  await redisClient.lPush(`${P}email-queue`, JSON.stringify(entry));
  console.warn('[sendEmail] email queued for later retry:', payload.subject);
}

// Open when neither secret is set. Otherwise the caller needs the scheduler's bearer header or the queue secret.
function mayRunQueue(req, supplied) {
  const queueSecret = process.env.EMAIL_QUEUE_SECRET;
  const cronSecret = process.env.CRON_SECRET;
  if (!queueSecret && !cronSecret) return true;
  if (cronSecret && secretMatches(req.headers?.authorization, `Bearer ${cronSecret}`)) return true;
  return secretMatches(supplied, queueSecret);
}

// Entries queued before keys were stored get one derived from their content, the same on every run.
const entryKey = (entry) => entry.idempotencyKey
  || crypto.createHash('sha256').update(JSON.stringify([entry.queuedAt, entry.payload])).digest('hex');

async function drainQueue(res) {
  const redisClient = await ensureRedis();
  const results = { sent: 0, failed: 0, remaining: 0 };

  // Process up to 20 queued emails per call
  for (let i = 0; i < 20; i++) {
    const raw = await redisClient.rPop(`${P}email-queue`);
    if (!raw) break;

    let entry;
    try { entry = JSON.parse(raw); } catch { results.failed++; continue; }

    try {
      const res2 = await mailFetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.RESEND_API_KEY}`, "Idempotency-Key": entryKey(entry) },
        body: JSON.stringify(entry.payload)
      });
      if (res2.ok) {
        results.sent++;
        console.log('[sendEmail] queued email sent ok:', entry.payload.subject);
      } else {
        entry.attempts = (entry.attempts || 0) + 1;
        if (entry.attempts < 10) {
          await redisClient.lPush(`${P}email-queue`, JSON.stringify(entry));
          console.warn(`[sendEmail] queued email still failing (attempt ${entry.attempts}), re-queued: HTTP ${res2.status}`);
        } else {
          console.error('[sendEmail] queued email exceeded max attempts, dropping:', entry.payload.subject, 'HTTP', res2.status);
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


async function handleProcessEmailQueue(req, res) {
  if (!mayRunQueue(req, req.body?.secret)) return res.status(401).json({ error: 'Unauthorized' });
  return drainQueue(res);
}

async function handleResendConfirmation(req, res) {
  const { orderId, secret } = req.body || {};
  if (!secretMatches(secret, process.env.EMAIL_QUEUE_SECRET)) return res.status(401).json({ error: 'Unauthorized' });
  if (!orderId) return res.status(400).json({ error: 'Missing orderId' });

  const redisClient = await ensureRedis();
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
  "https://dev.oportal.oasisomniverse.one"
]);

function getCorsHeaders(req) {
  const origin = req.headers.origin || '';
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://oportal.oasisomniverse.one",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  };
}

// Only a short code-shaped value from a reply is ever logged, never its text.
function safeErrorCode(data) {
  const code = data?.result?.errorCode ?? data?.errorCode;
  return /^[A-Z0-9_]{1,64}$/.test(String(code ?? '')) ? String(code) : 'none';
}

async function handleActivate(req, res) {
  const { email, key, newPassword } = req.body || {};
  console.log('[activate] start');

  if (!email || !key || !newPassword) {
    return res.status(400).json({ error: "Missing email, key, or newPassword" });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters" });
  }

  const redisClient = await ensureRedis();

  const raw = await redisClient.get(`${P}avatar-activation:${key}`);
  console.log('[activate] redis record found:', !!raw);
  if (!raw) {
    return res.status(404).json({ error: "Activation link has expired or already been used. Please contact support." });
  }

  let record;
  try { record = JSON.parse(raw); } catch {
    return res.status(500).json({ error: "Corrupt activation record" });
  }

  console.log('[activate] record loaded, hasTempPassword:', !!record.tempPassword, 'hasVerificationToken:', !!record.verificationToken);

  if (record.email?.toLowerCase() !== email.toLowerCase()) {
    return res.status(403).json({ error: "Email does not match activation record" });
  }

  const { username, tempPassword, verificationToken, avatarId } = record;
  if (!username || !tempPassword || !verificationToken || !avatarId) {
    console.log('[activate] incomplete record — username:', !!username, 'tempPassword:', !!tempPassword, 'verificationToken:', !!verificationToken, 'avatarId:', !!avatarId);
    return res.status(500).json({ error: "Incomplete activation record — please contact support" });
  }

  const testMode = process.env.TEST_MODE === 'true';
  const wizardUsername = testMode ? process.env.OASIS_AVATAR_USERNAME_TEST : process.env.OASIS_AVATAR_USERNAME_LIVE;
  const wizardPassword = testMode ? process.env.OASIS_AVATAR_PASSWORD_TEST : process.env.OASIS_AVATAR_PASSWORD_LIVE;
  console.log('[activate] testMode:', testMode, 'wizardPassword set:', !!wizardPassword);

  // Authenticate as Wizard — can update any avatar regardless of verification status
  const wizardAuthRes = await fetch(`${OASIS_API_URL}/api/avatar/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: wizardUsername, password: wizardPassword })
  });

  console.log('[activate] wizard auth status:', wizardAuthRes.status);
  if (!wizardAuthRes.ok) throw new Error(`Wizard auth failed (${wizardAuthRes.status})`);
  const wizardData = await wizardAuthRes.json();
  console.log('[activate] wizard auth isError:', !!wizardData?.result?.isError, 'code:', safeErrorCode(wizardData));
  if (wizardData?.result?.isError) throw new Error("Wizard authentication failed");
  const wizardJwt = wizardData?.result?.result?.jwtToken ?? wizardData?.result?.jwtToken;
  console.log('[activate] wizard JWT obtained:', !!wizardJwt);
  if (!wizardJwt) throw new Error("No JWT returned from Wizard auth");

  // Update the avatar's password using the Wizard JWT (backend now hashes via BCrypt)
  console.log('[activate] calling update-by-id for avatarId:', avatarId);
  const updateRes = await fetch(`${OASIS_API_URL}/api/Avatar/update-by-id/${avatarId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${wizardJwt}` },
    body: JSON.stringify({ password: newPassword, confirmPassword: newPassword })
  });

  const updateText = await updateRes.text();
  console.log('[activate] update-by-id status:', updateRes.status);
  let updateData;
  try { updateData = JSON.parse(updateText); } catch {
    throw new Error(`Unexpected response from OASIS (HTTP ${updateRes.status})`);
  }

  if (!updateRes.ok || updateData?.result?.isError || updateData?.isError) {
    const msg = updateData?.result?.message || updateData?.message || `HTTP ${updateRes.status}`;
    // The reply's wording goes to the caller only, not to the log.
    console.error('[activate] password update failed: HTTP', updateRes.status, 'code:', safeErrorCode(updateData));
    return res.status(500).json({ error: `Password update failed: ${msg}` });
  }

  // Now authenticate as the user with their new password to get their own JWT for the portal
  console.log('[activate] re-authenticating as the user');
  const authRes = await fetch(`${OASIS_API_URL}/api/avatar/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: newPassword })
  });

  const authText = await authRes.text();
  let authData;
  try { authData = JSON.parse(authText); } catch { authData = null; }
  console.log('[activate] user auth status:', authRes.status, 'isError:', !!authData?.result?.isError, 'code:', safeErrorCode(authData));

  let freshJwt = authData?.result?.result?.jwtToken ?? authData?.result?.jwtToken;
  let avatarObj = authData?.result?.result ?? authData?.result ?? null;

  // If username auth failed, retry with email (some OASIS builds accept email as username)
  if (!freshJwt || authData?.result?.isError) {
    console.log('[activate] username auth failed, retrying with email');
    const authRes2 = await fetch(`${OASIS_API_URL}/api/avatar/authenticate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: email, password: newPassword })
    });
    const authText2 = await authRes2.text();
    let authData2;
    try { authData2 = JSON.parse(authText2); } catch { authData2 = null; }
    console.log('[activate] email auth status:', authRes2.status, 'isError:', !!authData2?.result?.isError, 'code:', safeErrorCode(authData2));
    if (!authData2?.result?.isError) {
      freshJwt = authData2?.result?.result?.jwtToken ?? authData2?.result?.jwtToken;
      avatarObj = authData2?.result?.result ?? authData2?.result ?? null;
    }
  }

  // Preserve the stored username so the portal shows the correct identity
  const portalAvatar = (avatarObj && freshJwt)
    ? { ...avatarObj, jwtToken: freshJwt, username: username || avatarObj.username || avatarObj.UserName }
    : null;
  console.log('[activate] jwtToken set:', !!portalAvatar?.jwtToken);

  await redisClient.del(`${P}avatar-activation:${key}`);
  console.log('[activate] success — redis key deleted');

  return res.status(200).json({ success: true, avatar: portalAvatar });
}

async function handleResendActivation(req, res) {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: "Missing email" });

  const redisClient = await ensureRedis();

  // Look up the avatar by email using Wizard JWT
  const wizardAuthRes = await fetch(`${OASIS_API_URL}/api/avatar/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: process.env.TEST_MODE === 'true' ? process.env.OASIS_AVATAR_USERNAME_TEST : process.env.OASIS_AVATAR_USERNAME_LIVE, password: process.env.TEST_MODE === 'true' ? process.env.OASIS_AVATAR_PASSWORD_TEST : process.env.OASIS_AVATAR_PASSWORD_LIVE })
  });
  if (!wizardAuthRes.ok) throw new Error("Wizard auth failed");
  const wizardData = await wizardAuthRes.json();
  const wizardJwt = wizardData?.result?.result?.jwtToken ?? wizardData?.result?.jwtToken;
  if (!wizardJwt) throw new Error("No wizard JWT");

  const avatarRes = await fetch(`${OASIS_API_URL}/api/Avatar/GetAvatarByEmail/${encodeURIComponent(email)}`, {
    headers: { "Authorization": `Bearer ${wizardJwt}` }
  });
  if (!avatarRes.ok) return res.status(404).json({ error: "No avatar found for this email. Please contact support." });
  const avatarData = await avatarRes.json();
  const avatar = avatarData?.result?.result ?? avatarData?.result ?? null;
  if (!avatar) return res.status(404).json({ error: "No avatar found for this email." });

  const avatarId = avatar.id || avatar.avatarId;
  const username = avatar.username;
  if (!avatarId || !username) return res.status(500).json({ error: "Incomplete avatar record — please contact support." });

  // Generate a new temp password and update the avatar
  const tempPassword = randomPassword(20);
  const updateRes = await fetch(`${OASIS_API_URL}/api/Avatar/update-by-id/${avatarId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${wizardJwt}` },
    body: JSON.stringify({ password: tempPassword, confirmPassword: tempPassword })
  });
  if (!updateRes.ok) throw new Error(`Failed to reset temp password: HTTP ${updateRes.status}`);

  // Store fresh activation record
  const activationKey = randomUUID();
  const record = { email, username, avatarId, tempPassword, verificationToken: avatar.verificationToken || "", testMode: false, createdAt: Date.now() };
  await redisClient.set(`${P}avatar-activation:${activationKey}`, JSON.stringify(record), { EX: ACTIVATION_TTL_SECONDS });

  // Build activation URL and resend email
  const activationUrl = `${ACTIVATION_PORTAL_URL}?email=${encodeURIComponent(email)}&key=${activationKey}`;

  await resendWithRetry({
    from: process.env.EMAIL_FROM,
    to: email,
    subject: "Activate your OASIS Avatar — new link",
    html: `
      <div style="background:#01040f;color:#e0e0e0;font-family:sans-serif;padding:40px;max-width:560px;margin:0 auto;border-radius:16px;border:1px solid #00e5ff22">
        <h1 style="color:#00e5ff;margin:0 0 8px">NEW ACTIVATION LINK</h1>
        <p style="color:#a8bfd8;margin:0 0 24px">Your previous link expired. Here is a fresh one — valid for 30 days.</p>
        <div style="background:#071022;border-radius:12px;padding:20px;margin-bottom:24px;border:1px solid #00e5ff33">
          <p style="margin:0 0 10px;font-size:16px"><strong>Activate Your OASIS Avatar</strong></p>
          <p style="margin:0 0 14px;color:#888;font-size:13px">Click below to set your password and access the portal.</p>
          <p style="margin:0 0 14px;color:#f0a500;font-size:12px">⚠️ This link expires in 30 days.</p>
          <a href="${activationUrl}" style="display:inline-block;padding:10px 18px;background:#00e5ff11;border:1px solid #00e5ff44;border-radius:8px;color:#00e5ff;text-decoration:none;font-size:13px;font-weight:600" target="_blank" rel="noopener">Activate Your Avatar</a>
        </div>
        <p style="color:#a8bfd8;font-size:13px">Questions? Contact us on Telegram: <a href="https://t.me/oasisweb4chat" style="color:#00e5ff;text-decoration:none">https://t.me/oasisweb4chat</a></p>
        <hr style="border:none;border-top:1px solid #ffffff11;margin:24px 0">
        <p style="color:#6a80a8;font-size:11px;margin:0">OASIS · Founder Access Program</p>
      </div>
    `
  });

  return res.status(200).json({ success: true });
}

async function handler(req, res) {
  Object.entries(getCorsHeaders(req)).forEach(([k, v]) => res.setHeader(k, v));
  if (req.method === "OPTIONS") return res.status(204).end();

  // Vercel cron fires GET — use it to drain the email queue
  if (req.method === "GET") {
    if (!mayRunQueue(req, req.query?.secret)) return res.status(401).json({ error: 'Unauthorized' });
    return await drainQueue(res);
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    if (req.body?.action === 'activate') return await handleActivate(req, res);
    if (req.body?.action === 'resend-activation') return await handleResendActivation(req, res);
    if (req.body?.action === 'resend-confirmation') return await handleResendConfirmation(req, res);
    if (req.body?.action === 'process-email-queue') return await handleProcessEmailQueue(req, res);
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('[sendEmail] error:', e.message);
    return res.status(500).json({ error: e.message });
  }
}

module.exports = guardRoute(handler);
