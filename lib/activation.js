// Avatar activation. When an avatar is registered for a buyer, its record is saved at once, tied to the order and
// to the buyer's email. The record holds no password: the avatar is activated by the buyer, who follows the emailed
// link, proves the email with the stored verification token, and chooses a password. The key is never put in a
// response; it travels only in the email that is sent to the email stored on the order.
const crypto = require('crypto');

const ACTIVATION_TTL_SECONDS = 60 * 60 * 24 * 30;

const portalUrl = (testMode) => (testMode
  ? 'https://dev.oportal.oasisomniverse.one/activate.html'
  : 'https://oportal.oasisomniverse.one/activate.html');

const recordKey = (prefix, key) => `${prefix}avatar-activation:${key}`;
const orderKey = (prefix, orderId) => `${prefix}avatar-activation-order:${orderId}`;
const emailKey = (prefix, email) => `${prefix}avatar-activation-email:${String(email).toLowerCase().trim()}`;

function buildActivationUrl({ email, key, testMode }) {
  const url = new URL(portalUrl(testMode));
  url.searchParams.set('email', email);
  url.searchParams.set('key', key);
  return url.toString();
}

// Saves the record for a newly registered avatar and the two pointers that find it again: by order (for the
// confirmation email, whichever attempt minted the order) and by email (for a resend). Returns the key.
async function storeActivation({ redis, prefix, orderId, email, username, avatarId, verificationToken, testMode, now = Date.now }) {
  const key = crypto.randomBytes(32).toString('base64url');
  const record = { email, username, avatarId, verificationToken, orderId, testMode: !!testMode, createdAt: now() };
  await redis.set(recordKey(prefix, key), JSON.stringify(record), { EX: ACTIVATION_TTL_SECONDS });
  await redis.set(orderKey(prefix, orderId), key, { EX: ACTIVATION_TTL_SECONDS });
  await redis.set(emailKey(prefix, email), orderId, { EX: ACTIVATION_TTL_SECONDS });
  return key;
}

async function loadRecord(redis, prefix, key) {
  const raw = await redis.get(recordKey(prefix, key));
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

// The link for an order's avatar, only while its record is still waiting and was made for the order's email.
async function activationLinkForOrder({ redis, prefix, order, testMode }) {
  if (!order || !order.orderId || !order.email) return null;
  const key = await redis.get(orderKey(prefix, order.orderId));
  if (!key) return null;
  const record = await loadRecord(redis, prefix, key);
  if (!record || String(record.email).toLowerCase() !== String(order.email).toLowerCase().trim()) return null;
  return { key, url: buildActivationUrl({ email: record.email, key, testMode }) };
}

// The key already saved for an order's avatar, or null.
const activationKeyForOrder = (redis, prefix, orderId) => redis.get(orderKey(prefix, orderId));

// The order that holds the pending activation for an email, or null.
async function orderIdForEmail({ redis, prefix, email }) {
  return redis.get(emailKey(prefix, email));
}

// The key is single use: the record and both pointers go once it is redeemed.
async function removeActivation({ redis, prefix, key, record }) {
  await redis.del(recordKey(prefix, key));
  if (record && record.orderId) await redis.del(orderKey(prefix, record.orderId));
  if (record && record.email) await redis.del(emailKey(prefix, record.email));
}

module.exports = {
  ACTIVATION_TTL_SECONDS, portalUrl, buildActivationUrl, storeActivation, loadRecord,
  activationLinkForOrder, activationKeyForOrder, orderIdForEmail, removeActivation, recordKey
};
