// Admin password check shared by the admin routes. The comparison takes the same time for any input.
const crypto = require('crypto');

const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();

// Returns null when authorised, otherwise { status, body } to send.
function adminRefusal(password, env = process.env) {
  const expected = env.ADMIN_PASSWORD;
  if (!expected) return { status: 500, body: { error: 'ADMIN_PASSWORD env var not set' } };
  if (typeof password !== 'string' || !crypto.timingSafeEqual(digest(password), digest(expected))) {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
  return null;
}

module.exports = { adminRefusal };
