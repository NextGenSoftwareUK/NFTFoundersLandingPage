// Sliding-window request limits kept in Redis. Each window is a sorted set of request times; a request is
// counted before it is judged, so a caller that keeps sending stays limited until it stops.
const crypto = require('crypto');

const digest = (v) => crypto.createHash('sha256').update(String(v).toLowerCase().trim()).digest('hex').slice(0, 32);

// The caller's address as the hosting platform reports it; requests without one share one bucket.
function clientIp(req) {
  const headers = (req && req.headers) || {};
  const first = (v) => String(Array.isArray(v) ? v[0] : v || '').split(',')[0].trim();
  return first(headers['x-real-ip']) || first(headers['x-forwarded-for']) || 'unknown';
}

// Counts one request in the window. Returns { allowed, retryAfter } with retryAfter in whole seconds.
// Only the newest limit + 1 requests decide the answer and the wait, so older ones are dropped: a caller
// that keeps sending cannot make its window grow without bound.
async function slidingWindowHit(redis, key, { limit, windowSeconds, now = Date.now }) {
  const t = now();
  const windowMs = windowSeconds * 1000;
  await redis.zAdd(key, { score: t, value: `${t}:${crypto.randomBytes(6).toString('hex')}` });
  await redis.zRemRangeByScore(key, 0, t - windowMs);
  await redis.zRemRangeByRank(key, 0, -(limit + 2));
  await redis.expire(key, windowSeconds + 1);
  const count = await redis.zCard(key);
  if (count <= limit) return { allowed: true, retryAfter: 0 };
  // This request is counted too, so the next one is let in once the window holds at most limit - 1 of the
  // requests counted so far: when the request at rank count - limit has left it.
  const [oldest] = await redis.zRangeWithScores(key, count - limit, count - limit);
  const frees = oldest ? Number(oldest.score) + windowMs : t + windowMs;
  return { allowed: false, retryAfter: Math.max(1, Math.ceil((frees - t) / 1000)) };
}

// rules: [{ scope, id, limit, windowSeconds }], the caller's address first. Rules with an id are counted in
// order until one is over its limit; the rest are not counted, so a caller past its address limit adds no
// key for each new email or wallet it names. Returns true after sending the 429 answer when a rule is over
// its limit, otherwise false.
async function rateLimited({ redis, prefix = '', req, res, rules, now }) {
  let retryAfter = 0;
  for (const rule of rules) {
    if (rule.id === undefined || rule.id === null || rule.id === '') continue;
    const key = `${prefix}rl:${rule.scope}:${digest(rule.id)}`;
    const hit = await slidingWindowHit(redis, key, { limit: rule.limit, windowSeconds: rule.windowSeconds, now });
    if (!hit.allowed) { retryAfter = hit.retryAfter; break; }
  }
  if (!retryAfter) return false;
  res.setHeader('Retry-After', String(retryAfter));
  res.status(429).json({ success: false, error: 'Too many requests. Please wait and try again.', retryAfter });
  return true;
}

// Limits per payment route: [per caller address, per second identifier]. Windows are in seconds.
const LIMITS = {
  createPayment: { ip: { limit: 10, windowSeconds: 600 }, who: { limit: 10, windowSeconds: 600 } },
  createSolOrder: { ip: { limit: 20, windowSeconds: 600 }, who: { limit: 10, windowSeconds: 600 } },
  verifyCard: { ip: { limit: 60, windowSeconds: 60 }, who: { limit: 40, windowSeconds: 60 } },
  verifySol: { ip: { limit: 60, windowSeconds: 60 }, who: { limit: 40, windowSeconds: 60 } },
  giftOrder: { ip: { limit: 20, windowSeconds: 600 }, who: { limit: 10, windowSeconds: 600 } },
  waitlist: { ip: { limit: 10, windowSeconds: 3600 }, who: { limit: 5, windowSeconds: 3600 } },
  activate: { ip: { limit: 10, windowSeconds: 600 }, who: { limit: 5, windowSeconds: 600 } },
  resendActivation: { ip: { limit: 5, windowSeconds: 3600 }, who: { limit: 3, windowSeconds: 3600 } }
};

// Applies LIMITS[route] to the caller's address and to each identifier in `who` (an email, wallet or order id).
function limitRoute({ redis, prefix, req, res, route, who = [], now }) {
  const cfg = LIMITS[route];
  const rules = [{ scope: `${route}:ip`, id: clientIp(req), ...cfg.ip }];
  who.filter((v) => typeof v === 'string' && v).forEach((v) => rules.push({ scope: `${route}:who`, id: v, ...cfg.who }));
  return rateLimited({ redis, prefix, req, res, rules, now });
}

module.exports = { clientIp, slidingWindowHit, rateLimited, limitRoute, LIMITS, digest };
