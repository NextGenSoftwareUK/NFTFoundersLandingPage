// Secrets sent by scheduled callers, compared in constant time.
const crypto = require('crypto');

// False when either value is missing.
function secretMatches(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string' || !supplied || !expected) return false;
  const digest = (v) => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(digest(supplied), digest(expected));
}

// Vercel's scheduler sends the project's CRON_SECRET as a bearer token.
const isScheduler = (req, env = process.env) =>
  Boolean(env.CRON_SECRET) && secretMatches(req.headers?.authorization, `Bearer ${env.CRON_SECRET}`);

module.exports = { secretMatches, isScheduler };
