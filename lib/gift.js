// Gift claims: an override priced at exactly 0, not expired, claimed once, by the owner of the email
// (proved with a single-use code sent to that address). A gift that was claimed but not minted returns its
// existing order for the retry. The same emailed code also unlocks a discounted price (kind 'discount').
const crypto = require('crypto');
const { TIERS, MINT_LIMITS } = require('./tiers');
const { EMAIL, isSolanaAddress } = require('./orders');
const { loadOverride, discountPrice, issueCode, checkCode } = require('./emailCode');

// A gift is offered while the override for the tier is exactly 0 and has not expired.
async function giftOffered(redis, prefix, mail, tier, now) {
  const meta = await loadOverride(redis, prefix, mail);
  if (!meta || meta[`${tier}Price`] !== 0) return false;
  return !(meta.expiresAt && meta.expiresAt < now());
}

// 'open': not claimed yet. 'retry': claimed, and its order has not been minted. 'closed': minted or gone.
async function claimState(redis, prefix, mail, tier) {
  const orderId = await redis.get(`${prefix}gift_used:${mail}:${tier}`);
  if (!orderId) return { state: 'open' };
  const raw = await redis.get(`${prefix}order:${orderId}`);
  let order = null;
  try { order = raw ? JSON.parse(raw) : null; } catch { order = null; }
  if (!order || order.type !== 'gift' || order.used || order.status === 'minted') return { state: 'closed' };
  return { state: 'retry', order };
}

async function discountStep({ redis, prefix, body, sendMail, now, wait, makeCode }) {
  const { email, tier, code } = body;
  if (typeof email !== 'string' || !EMAIL.test(email) || !TIERS[tier]) {
    return { status: 400, body: { error: 'email and valid tier required' } };
  }
  const mail = email.toLowerCase().trim();
  const eligible = async () => (await discountPrice(redis, prefix, mail, tier, now)) !== null;
  if (!code) {
    return issueCode({
      redis, prefix, kind: 'discount', mail, tier, eligible, sendMail, makeCode, now, wait,
      subject: 'Your OASIS Founders discount code',
      intro: 'Your discount code is'
    });
  }
  const checked = await checkCode({ redis, prefix, kind: 'discount', mail, tier, code, eligible });
  if (!checked.ok) return checked.result;
  // The code is kept: the order that uses it consumes it.
  return { status: 200, body: { success: true, priceUSD: await discountPrice(redis, prefix, mail, tier, now) } };
}

// now() and wait(ms) are the clock and the pause (replaced in tests).
async function claimGift({ redis, prefix, body, sendMail, now = Date.now, wait, makeCode, makeId = () => crypto.randomBytes(8).toString('hex') }) {
  if (body && body.kind === 'discount') return discountStep({ redis, prefix, body, sendMail, now, wait, makeCode });

  const { email, tier, wallet, name, code } = body || {};
  if (typeof email !== 'string' || !EMAIL.test(email) || !TIERS[tier]) {
    return { status: 400, body: { error: 'email and valid tier required' } };
  }
  if (!isSolanaAddress(wallet)) return { status: 400, body: { error: 'A valid wallet is required' } };

  const mail = email.toLowerCase().trim();
  const usedKey = `${prefix}gift_used:${mail}:${tier}`;
  // A code is useful while the gift is unclaimed, or claimed with an order that still has to be minted.
  const eligible = async () => (await giftOffered(redis, prefix, mail, tier, now)) && (await claimState(redis, prefix, mail, tier)).state !== 'closed';

  if (!code) {
    return issueCode({
      redis, prefix, kind: 'gift', mail, tier, eligible, sendMail, makeCode, now, wait,
      subject: 'Your OASIS Founders gift code',
      intro: 'Your gift claim code is'
    });
  }

  const checked = await checkCode({ redis, prefix, kind: 'gift', mail, tier, code, eligible });
  if (!checked.ok) return checked.result;

  const claimed = await claimState(redis, prefix, mail, tier);
  if (claimed.state === 'retry') {
    await redis.del(checked.key);
    return { status: 200, body: { success: true, orderId: claimed.order.orderId, priceUSD: 0, resumed: true } };
  }

  const orderId = makeId();
  if ((await redis.set(usedKey, orderId, { NX: true })) !== 'OK') {
    return { status: 409, body: { error: 'This gift has already been claimed' } };
  }
  await redis.del(checked.key);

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
  try {
    // Paid orders are kept without expiry: the claim is single use, so an expired order would lose the gift.
    await redis.set(`${prefix}order:${orderId}`, JSON.stringify(order));
  } catch (e) {
    // No order was stored, so the gift stays unclaimed.
    await redis.del(usedKey);
    throw e;
  }
  return { status: 200, body: { success: true, orderId, priceUSD: 0 } };
}

module.exports = { claimGift };
