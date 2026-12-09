// Gift claims: an override priced at exactly 0, not expired, claimed once, by the owner of the email
// (proved with a single-use code sent to that address).
const crypto = require('crypto');
const { TIERS, MINT_LIMITS } = require('./tiers');
const { EMAIL, isSolanaAddress } = require('./orders');
const { escapeHtml } = require('./escapeHtml');

const CODE_TTL_SECONDS = 15 * 60;
const MAX_CODE_ATTEMPTS = 5;
const NOT_AVAILABLE = { status: 403, body: { error: 'No gift is available for this email and tier' } };

const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest();
const newCode = () => String(crypto.randomInt(0, 100000000)).padStart(8, '0');

async function claimGift({ redis, prefix, body, sendMail, now = Date.now, makeCode = newCode, makeId = () => crypto.randomBytes(8).toString('hex') }) {
  const { email, tier, wallet, name, code } = body || {};
  if (typeof email !== 'string' || !EMAIL.test(email) || !TIERS[tier]) {
    return { status: 400, body: { error: 'email and valid tier required' } };
  }
  if (!isSolanaAddress(wallet)) return { status: 400, body: { error: 'A valid wallet is required' } };

  const mail = email.toLowerCase().trim();
  const raw = await redis.get(`${prefix}waitlist:meta:${mail}`);
  let meta = null;
  try { meta = raw ? JSON.parse(raw) : null; } catch { meta = null; }
  if (!meta || meta[`${tier}Price`] !== 0) return NOT_AVAILABLE;
  if (meta.expiresAt && meta.expiresAt < now()) return NOT_AVAILABLE;

  const usedKey = `${prefix}gift_used:${mail}:${tier}`;
  if (await redis.get(usedKey)) return { status: 409, body: { error: 'This gift has already been claimed' } };

  const codeKey = `${prefix}gift_code:${mail}:${tier}`;

  if (!code) {
    // Step 1: send a single-use code to the address.
    if ((await redis.set(`${prefix}gift_code_sent:${mail}`, '1', { NX: true, EX: 60 })) !== 'OK') {
      return { status: 429, body: { error: 'A code was sent recently. Please wait a minute.' } };
    }
    const fresh = makeCode();
    await redis.set(codeKey, sha256(fresh).toString('hex'), { EX: CODE_TTL_SECONDS });
    await redis.del(`${prefix}gift_try:${mail}:${tier}`);
    await sendMail({
      to: mail,
      subject: 'Your OASIS Founders gift code',
      html: `<p>Your gift claim code is <strong>${escapeHtml(fresh)}</strong>. It expires in 15 minutes.</p>`
    });
    return { status: 202, body: { codeSent: true } };
  }

  // Step 2: check the code.
  const tries = await redis.incr(`${prefix}gift_try:${mail}:${tier}`);
  if (tries === 1) await redis.expire(`${prefix}gift_try:${mail}:${tier}`, CODE_TTL_SECONDS);
  if (tries > MAX_CODE_ATTEMPTS) return { status: 429, body: { error: 'Too many attempts' } };

  const stored = await redis.get(codeKey);
  const supplied = sha256(String(code).trim());
  if (!stored || !crypto.timingSafeEqual(Buffer.from(stored, 'hex'), supplied)) {
    return { status: 403, body: { error: 'Invalid or expired code' } };
  }

  const orderId = makeId();
  if ((await redis.set(usedKey, orderId, { NX: true })) !== 'OK') {
    return { status: 409, body: { error: 'This gift has already been claimed' } };
  }
  await redis.del(codeKey);

  const count = parseInt((await redis.get(`${prefix}mint_count:${tier}`)) || '0', 10);
  if (count >= MINT_LIMITS[tier]) {
    await redis.del(usedKey);
    return { status: 409, body: { error: 'This tier is sold out' } };
  }

  const order = {
    orderId, tier, type: 'gift', status: 'paid', email: mail,
    name: name ? String(name).slice(0, 100) : null, wallet,
    priceUSD: 0, originalPriceUSD: TIERS[tier].priceUSD, priceOverride: true,
    createdAt: now(), paidAt: now()
  };
  await redis.set(`${prefix}order:${orderId}`, JSON.stringify(order), { EX: 60 * 60 * 24 * 90 });
  return { status: 200, body: { success: true, orderId, priceUSD: 0 } };
}

module.exports = { claimGift };
