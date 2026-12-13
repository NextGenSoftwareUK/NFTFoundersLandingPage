// Secret checks shared by the admin routes and the queue routes. The comparison takes the same time for any
// input, and failed attempts are counted in Redis: one caller address that fails too often is locked out for a
// time that doubles with each repeat, and a high number of failures from anywhere locks the check for everyone.
const crypto = require('crypto');
const { digest: idDigest, clientIp } = require('./rateLimit');
const { keyPrefix } = require('./serverConfig');

const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();

const IP_FAILURES = 10;          // failed attempts one address may make inside the window
const GLOBAL_FAILURES = 60;      // failed attempts from all addresses inside the window
const WINDOW_SECONDS = 15 * 60;
const BASE_LOCK_SECONDS = 15 * 60;
const MAX_LOCK_SECONDS = 24 * 60 * 60;

function secretMatches(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string' || !supplied || !expected) return false;
  return crypto.timingSafeEqual(digest(supplied), digest(expected));
}

const lockedAnswer = (seconds) => ({
  status: 429,
  headers: { 'Retry-After': String(seconds) },
  body: { error: 'Too many failed attempts. Try again later.', retryAfter: seconds }
});

// Counts one attempt (member) in the window and returns how many the window holds.
async function countAttempt(redis, key, member, t) {
  await redis.zAdd(key, { score: t, value: member });
  await redis.zRemRangeByScore(key, 0, t - WINDOW_SECONDS * 1000);
  await redis.expire(key, WINDOW_SECONDS + 1);
  return redis.zCard(key);
}

// Locks one address. Only the request that places the lock adds a strike, so a burst counts once; the lock
// time doubles with each strike inside a day.
async function lockAddress(redis, p, ip, ipLock, scope) {
  if ((await redis.set(ipLock, '1', { NX: true, EX: BASE_LOCK_SECONDS })) !== 'OK') return;
  const strikesKey = `${p}:strikes:ip:${ip}`;
  const strikes = await redis.incr(strikesKey);
  await redis.expire(strikesKey, MAX_LOCK_SECONDS);
  const seconds = Math.min(BASE_LOCK_SECONDS * 2 ** (strikes - 1), MAX_LOCK_SECONDS);
  await redis.set(ipLock, '1', { EX: seconds });
  console.warn(`[${scope}] address ${ip.slice(0, 8)} locked for ${seconds}s`);
}

// Returns null when the supplied secret is right, otherwise { status, body, headers? } to send.
// While a lock holds, the answer is 429 whatever the secret is.
async function checkSecret({ redis, req, scope, supplied, expected, now = Date.now, env = process.env, unset }) {
  if (!expected) return { status: 500, body: { error: unset } };
  const p = `${keyPrefix(env)}guard:${scope}`;
  const ip = idDigest(clientIp(req));
  const ipLock = `${p}:lock:ip:${ip}`;
  const globalLock = `${p}:lock:all`;
  for (const key of [ipLock, globalLock]) {
    const ttl = Number(await redis.ttl(key));
    if (ttl > 0) return lockedAnswer(ttl);
  }
  // The attempt is counted before the secret is judged, so parallel attempts are all counted before any of
  // them is judged, and an attempt past a limit is refused without being judged. A right secret takes its
  // count back, so only failures stay in the window.
  const t = now();
  const member = `${t}:${crypto.randomBytes(6).toString('hex')}`;
  const ipKey = `${p}:fail:ip:${ip}`;
  const allKey = `${p}:fail:all`;
  const fromIp = await countAttempt(redis, ipKey, member, t);
  const fromAnywhere = await countAttempt(redis, allKey, member, t);
  const overLimit = fromIp > IP_FAILURES || fromAnywhere > GLOBAL_FAILURES;
  if (!overLimit && secretMatches(supplied, expected)) {
    await redis.zRem(ipKey, member);
    await redis.zRem(allKey, member);
    return null;
  }

  // The attempt is logged without what was typed.
  console.warn(`[${scope}] failed attempt from ${ip.slice(0, 8)}`);
  if (fromAnywhere >= GLOBAL_FAILURES) await redis.set(globalLock, '1', { NX: true, EX: BASE_LOCK_SECONDS });
  if (fromIp >= IP_FAILURES) await lockAddress(redis, p, ip, ipLock, scope);
  if (overLimit) {
    const ttl = Math.max(Number(await redis.ttl(ipLock)), Number(await redis.ttl(globalLock)));
    return lockedAnswer(ttl > 0 ? ttl : BASE_LOCK_SECONDS);
  }
  return { status: 401, body: { error: 'Unauthorized' } };
}

// The admin password. Returns null when authorised, otherwise { status, body, headers? } to send.
function adminRefusal(password, { redis, req, env = process.env, now } = {}) {
  return checkSecret({
    redis, req, scope: 'admin', supplied: password, expected: env.ADMIN_PASSWORD, now, env, unset: 'ADMIN_PASSWORD env var not set'
  });
}

// Sends a refusal returned by adminRefusal or checkSecret.
function sendRefusal(res, refusal) {
  for (const [k, v] of Object.entries(refusal.headers || {})) res.setHeader(k, v);
  return res.status(refusal.status).json(refusal.body);
}

module.exports = { adminRefusal, checkSecret, secretMatches, sendRefusal, IP_FAILURES, GLOBAL_FAILURES };
