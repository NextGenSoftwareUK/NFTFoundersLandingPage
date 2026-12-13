// Single-use codes emailed to an address, proving the buyer owns it. Gift claims and discounted prices
// both rely on this proof. Each kind ('gift', 'discount') keeps its own keys and limits.
// Every answer is the same whether or not the address has anything to claim, so none reveals an override.
const crypto = require('crypto');
const { escapeHtml } = require('./escapeHtml');
const { safeMessage } = require('./mask');

const CODE_TTL_SECONDS = 15 * 60;
const MAX_CODE_ATTEMPTS = 5;
const MAX_CODES_PER_DAY = 10;
const CODE_SENT = { status: 202, body: { codeSent: true } };
const BAD_CODE = { status: 403, body: { error: 'Invalid or expired code' } };
// A code request is answered no sooner than this after it arrives, whether or not a code is emailed, so the
// time of the answer does not show it either (sending the email takes a few hundred milliseconds).
const CODE_ANSWER_MS = 1500;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest();
const newCode = () => String(crypto.randomInt(0, 100000000)).padStart(8, '0');

const codeKey = (prefix, kind, mail, tier) => `${prefix}${kind}_code:${mail}:${tier}`;
const triesKey = (prefix, kind, mail, tier) => `${prefix}${kind}_try:${mail}:${tier}`;

// The override record for the address, or null.
async function loadOverride(redis, prefix, mail) {
  const raw = await redis.get(`${prefix}waitlist:meta:${mail}`);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

// A discount exists when the override for the tier is a price above zero and has not expired.
// (A price of exactly zero is a gift and goes through the gift claim.)
async function discountPrice(redis, prefix, mail, tier, now = Date.now) {
  const meta = await loadOverride(redis, prefix, mail);
  if (!meta) return null;
  const price = meta[`${tier}Price`];
  if (typeof price !== 'number' || !(price > 0)) return null;
  if (meta.expiresAt && meta.expiresAt < now()) return null;
  return price;
}

// Step 1: send a code. One per minute and MAX_CODES_PER_DAY per address, counted for every address so the
// limits do not reveal which ones qualify. `eligible()` decides whether a code is actually issued.
// now() and wait(ms) are the clock and the pause used for the answer time (replaced in tests).
async function issueCode({ redis, prefix, kind, mail, tier, eligible, subject, intro, sendMail, makeCode = newCode, now = Date.now, wait = pause }) {
  const started = now();
  const codeSent = async () => {
    const left = CODE_ANSWER_MS - (now() - started);
    if (left > 0) await wait(left);
    return CODE_SENT;
  };
  if ((await redis.set(`${prefix}${kind}_code_sent:${mail}`, '1', { NX: true, EX: 60 })) !== 'OK') {
    return { status: 429, body: { error: 'A code was sent recently. Please wait a minute.' } };
  }
  const dayKey = `${prefix}${kind}_code_day:${mail}`;
  const today = await redis.incr(dayKey);
  if (today === 1) await redis.expire(dayKey, 24 * 60 * 60);
  if (today > MAX_CODES_PER_DAY) {
    return { status: 429, body: { error: 'Too many codes requested today. Please try again tomorrow.' } };
  }

  // A new code request starts the attempt count again for every address: resetting it only where a code is
  // issued would let the next check reveal which addresses qualify.
  await redis.del(triesKey(prefix, kind, mail, tier));
  if (!(await eligible())) return codeSent();
  const fresh = makeCode();
  await redis.set(codeKey(prefix, kind, mail, tier), sha256(fresh).toString('hex'), { EX: CODE_TTL_SECONDS });
  try {
    await sendMail({
      to: mail,
      subject,
      html: `<p>${escapeHtml(intro)} <strong>${escapeHtml(fresh)}</strong>. It expires in 15 minutes.</p>`
    });
  } catch (e) {
    // The requester can ask again after a minute; a different answer here would reveal that the address qualifies.
    console.error(`[${kind}] code email failed:`, safeMessage(e));
  }
  return codeSent();
}

// Step 2: check a code. Returns { ok: true, key } or { ok: false, result } with the answer to send.
// Every wrong, expired or unavailable case gets the same answer; attempts are counted for every address.
async function checkCode({ redis, prefix, kind, mail, tier, code, eligible }) {
  const tries = await redis.incr(triesKey(prefix, kind, mail, tier));
  if (tries === 1) await redis.expire(triesKey(prefix, kind, mail, tier), CODE_TTL_SECONDS);
  if (tries > MAX_CODE_ATTEMPTS) return { ok: false, result: { status: 429, body: { error: 'Too many attempts' } } };
  const eligibleNow = await eligible();

  const key = codeKey(prefix, kind, mail, tier);
  const stored = await redis.get(key);
  const supplied = sha256(String(code).trim());
  const match = !!stored && stored.length === supplied.length * 2 && crypto.timingSafeEqual(Buffer.from(stored, 'hex'), supplied);
  if (!eligibleNow || !match) return { ok: false, result: BAD_CODE };
  return { ok: true, key };
}

module.exports = { CODE_SENT, BAD_CODE, CODE_ANSWER_MS, loadOverride, discountPrice, issueCode, checkCode };
