const { guardRoute, mailFetch } = require('../lib/testCopy');
const crypto = require("crypto");
const { sendOrderConfirmation } = require("../lib/confirmationEmail");
const { getRedis } = require("../lib/redisClient");
const { secretMatches, isScheduler } = require("../lib/cronAuth");
const { sendOrQueue } = require("../lib/mailQueue");
const { loadAllOrders } = require("../lib/allOrders");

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

const resendWithRetry = (payload) => sendOrQueue(payload, { getRedis: ensureRedis, prefix: P, tag: 'sendEmail' });

// Open when neither secret is set. Otherwise the caller needs the scheduler's bearer header or the queue secret.
function mayRunQueue(req, supplied) {
  const queueSecret = process.env.EMAIL_QUEUE_SECRET;
  const cronSecret = process.env.CRON_SECRET;
  if (!queueSecret && !cronSecret) return true;
  if (isScheduler(req)) return true;
  return secretMatches(supplied, queueSecret);
}

// Entries queued before keys were stored get one derived from their content, the same on every run.
const entryKey = (entry) => entry.idempotencyKey
  || crypto.createHash('sha256').update(JSON.stringify([entry.queuedAt, entry.payload])).digest('hex');

async function drainQueue(res) {
  const redisClient = await ensureRedis();
  const results = { sent: 0, failed: 0, held: 0, remaining: 0 };

  // Up to 20 per call, and each at most once: a failed one goes back on the queue for a later run.
  const count = Math.min(20, await redisClient.lLen(`${P}email-queue`));
  for (let i = 0; i < count; i++) {
    const raw = await redisClient.rPop(`${P}email-queue`);
    if (!raw) break;

    let entry;
    try { entry = JSON.parse(raw); } catch { results.failed++; continue; }

    // Older messages may be out of date, and the mail service forgets its duplicate check after 24 hours.
    // They are kept aside, never sent as they are.
    if (!(Date.now() - Number(entry?.queuedAt) < 24 * 60 * 60 * 1000)) {
      await redisClient.lPush(`${P}email-queue-held`, raw);
      results.held++;
      continue;
    }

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

  if (results.held) {
    await redisClient.expire(`${P}email-queue-held`, 30 * 24 * 60 * 60);
    console.warn(`[sendEmail] ${results.held} queued email(s) older than 24 hours held, not sent`);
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

  console.log('[activate] record loaded');

  if (record.email?.toLowerCase() !== email.toLowerCase()) {
    return res.status(403).json({ error: "Email does not match activation record" });
  }

  const { username, avatarId } = record;
  // A link made before the account was last activated no longer works.
  const activatedAt = Number(await redisClient.get(`${P}avatar-activated:${avatarId}`) || 0);
  if (activatedAt && !(Number(record.createdAt) > activatedAt)) {
    return res.status(404).json({ error: "Activation link has expired or already been used. Please contact support." });
  }
  if (!username || !avatarId) {
    console.log('[activate] incomplete record — username:', !!username, 'avatarId:', !!avatarId);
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

  // Kept as long as any earlier link could still be stored.
  await redisClient.set(`${P}avatar-activated:${avatarId}`, String(Date.now()), { EX: ACTIVATION_TTL_SECONDS });
  await redisClient.del(`${P}avatar-activation:${key}`);
  console.log('[activate] success — redis key deleted');

  return res.status(200).json({ success: true, avatar: portalAvatar });
}

// The shop's own orders for this address that created an avatar; an activation key is only set for one it created.
// Returns null when there are none, otherwise a test for the avatar id the lookup returns.
async function shopAvatar(redisClient, email) {
  const wanted = email.trim().toLowerCase();
  const orders = (await loadAllOrders(redisClient, P))
    .filter((o) => (o.avatarCreated || o.avatarActivationKey) && String(o.email || '').trim().toLowerCase() === wanted);
  if (!orders.length) return null;
  // Some stored orders carry no avatar id: for those the address alone identifies the avatar.
  return (id) => Boolean(id) && orders.some((o) => !o.avatarId || o.avatarId === id);
}

// Sends a fresh activation link. Anyone may ask, so asking changes nothing on the account: the link goes only to the
// address itself, only for an avatar the shop created, and the password is set when the link is used.
async function handleResendActivation(req, res) {
  const { email } = req.body || {};
  if (typeof email !== 'string' || !email.trim()) return res.status(400).json({ error: "Missing email" });
  // The same answer for every address.
  const done = () => res.status(200).json({ success: true });

  const redisClient = await ensureRedis();
  // At most 10 requests per caller every 10 minutes, checked before any order is read.
  const caller = String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || 'unknown').trim();
  const callerKey = `${P}resend-activation-caller:${crypto.createHash('sha256').update(caller).digest('hex')}`;
  await redisClient.set(callerKey, '0', { NX: true, EX: 600 });
  const calls = await redisClient.incr(callerKey);
  // A count of 1 here means the key expired after the set above, so it needs its expiry again.
  if (calls === 1) await redisClient.expire(callerKey, 600);
  if (calls > 10) {
    return res.status(429).json({ error: 'Too many requests. Please try again in a few minutes.' });
  }
  const isShopAvatar = await shopAvatar(redisClient, email);
  if (!isShopAvatar) return done();
  // At most one link per address every 10 minutes.
  const cooldown = `${P}resend-activation:${crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex')}`;
  if ((await redisClient.set(cooldown, '1', { NX: true, EX: 600 })) !== 'OK') return done();

  // A failure gives the usual answer and releases the limit, so the buyer can ask again.
  try {
    await sendActivationLink(redisClient, email, isShopAvatar);
  } catch (e) {
    await redisClient.del(cooldown);
    console.error('[sendEmail] activation link not sent:', e.message);
  }
  return done();
}

async function sendActivationLink(redisClient, email, isShopAvatar) {

  // Look up the username using the Wizard JWT
  const wizardAuthRes = await fetch(`${OASIS_API_URL}/api/avatar/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: process.env.TEST_MODE === 'true' ? process.env.OASIS_AVATAR_USERNAME_TEST : process.env.OASIS_AVATAR_USERNAME_LIVE, password: process.env.TEST_MODE === 'true' ? process.env.OASIS_AVATAR_PASSWORD_TEST : process.env.OASIS_AVATAR_PASSWORD_LIVE })
  });
  if (!wizardAuthRes.ok) throw new Error("Wizard auth failed");
  const wizardData = await wizardAuthRes.json().catch(() => null);
  const wizardJwt = wizardData?.result?.result?.jwtToken ?? wizardData?.result?.jwtToken;
  if (!wizardJwt) throw new Error("No wizard JWT");

  // Do not change this route name without the checks above: a lookup that works is what makes this handler send mail.
  const avatarRes = await fetch(`${OASIS_API_URL}/api/avatar/get-by-email/${encodeURIComponent(email.trim())}`, {
    headers: { "Authorization": `Bearer ${wizardJwt}` }
  });
  if (!avatarRes.ok) throw new Error(`Avatar lookup failed: HTTP ${avatarRes.status}`);
  const avatarData = await avatarRes.json().catch(() => null);
  const avatar = avatarData?.result?.result ?? avatarData?.result ?? null;
  const username = avatar?.username;
  const avatarId = avatar?.id || avatar?.avatarId;
  if (!username || !isShopAvatar(avatarId)) return;

  // Store fresh activation record
  const activationKey = crypto.randomUUID();
  const record = { email: email.trim(), username, avatarId, testMode: TEST_MODE, createdAt: Date.now() };
  await redisClient.set(`${P}avatar-activation:${activationKey}`, JSON.stringify(record), { EX: ACTIVATION_TTL_SECONDS });

  // Build activation URL and resend email
  const activationUrl = `${ACTIVATION_PORTAL_URL}?email=${encodeURIComponent(record.email)}&key=${activationKey}`;

  // A failed send is queued and retried, so the answer stays the same.
  await resendWithRetry({
    from: process.env.EMAIL_FROM,
    to: record.email,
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
