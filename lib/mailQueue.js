// Sends one email, trying a few times. A message that still fails is queued for the scheduled run.
const crypto = require('crypto');
const { mailFetch } = require('./testCopy');

async function sendOrQueue(payload, { getRedis, prefix, tag, maxAttempts = 3 }) {
  let lastErr;
  // One key for every attempt at this message, queued ones included, so the mail service sends it once.
  const idempotencyKey = crypto.randomUUID();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // A request that gets no reply counts as a failed attempt, so the message still reaches the queue.
    const res = await mailFetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.RESEND_API_KEY}`, "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(payload)
    }).catch(() => ({ ok: false, status: 'no reply' }));
    if (res.ok) return res;
    lastErr = `Resend error: HTTP ${res.status}`;
    console.warn(`[${tag}] Resend attempt ${attempt} failed (${res.status})`);
    if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 2000 * attempt));
  }
  let queued = false;
  try {
    const redis = await getRedis();
    await redis.lPush(`${prefix}email-queue`, JSON.stringify({ payload, idempotencyKey, queuedAt: Date.now(), attempts: 0 }));
    queued = true;
    console.warn(`[${tag}] email queued for later retry:`, payload.subject);
  } catch (e) {
    console.error(`[${tag}] failed to queue email:`, e.message);
  }
  throw Object.assign(new Error(lastErr), { queued });
}

module.exports = { sendOrQueue };
