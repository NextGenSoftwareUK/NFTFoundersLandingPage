// Payment settlement. Each order records exactly what must be paid, and each
// payment reference (Stripe PaymentIntent id, Solana signature) settles one order.
const { verifySolPayment } = require('./verifySolTx');
const { SOL_PAYMENT_WINDOW_MS } = require('./orders');

const orderKey = (prefix, id) => `${prefix}order:${id}`;

const solClaimKey = (prefix, orderId) => `${prefix}sol_claim:${orderId}`;
const SOL_CLAIM_SECONDS = 48 * 60 * 60;

async function loadOrder(redis, prefix, orderId) {
  if (typeof orderId !== 'string' || !orderId) return null;
  const raw = await redis.get(orderKey(prefix, orderId));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Records `reference` as used by `orderId`. Returns 'first', 'same' (already recorded for this order) or 'other'.
async function consumeReference(redis, key, orderId) {
  const set = await redis.set(key, orderId, { NX: true });
  if (set === 'OK') return 'first';
  return (await redis.get(key)) === orderId ? 'same' : 'other';
}

// Statuses an order can have once its payment is recorded. 'mint_unknown' is paid too: the page checks the
// payment again while the mint is confirmed, and must keep it rather than pay a second order.
const SETTLED = new Set(['paid', 'minting', 'mint_unknown', 'minted']);

// Replaces KEYS[1] with ARGV[2] only while it still holds ARGV[1]. The SET has no expiry
// option, so the paid order is stored without the expiry the pending order had.
const COMPARE_AND_SET =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2]) return 1 end return 0";

async function compareAndSet(redis, key, expected, next) {
  return Number(await redis.sendCommand(['EVAL', COMPARE_AND_SET, '1', key, expected, next])) === 1;
}

// Moves the stored order from pending to paid in one compare-and-set, so a write based on
// an older copy never replaces a newer status (for example minting). Returns the stored
// order afterwards: the paid order, the order as it already was if it is no longer
// pending, or null if it does not exist.
async function markPaid(redis, prefix, orderId, fields, now = Date.now) {
  const key = orderKey(prefix, orderId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await redis.get(key);
    if (!raw) return null;
    const order = JSON.parse(raw);
    if (order.status !== 'pending') return order;
    const next = { ...order, ...fields, status: 'paid', paidAt: now() };
    if (await compareAndSet(redis, key, raw, JSON.stringify(next))) return next;
  }
  throw new Error('Order changed during settlement');
}

// Applies `change` to the stored order as it is now, retrying when another write came first. Null when it is gone.
async function updateOrder(redis, prefix, orderId, change) {
  const key = orderKey(prefix, orderId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await redis.get(key);
    if (!raw) return null;
    const next = change(JSON.parse(raw));
    if (await compareAndSet(redis, key, raw, JSON.stringify(next))) return next;
  }
  throw new Error('Order kept changing');
}

// The answer once the payment reference is recorded for this order. "alreadyPaid" is
// given only when the reference was recorded before and the order is stored as settled.
function settledResponse(stored, ref) {
  if (!stored) return { status: 404, body: { success: false, error: 'Order not found' } };
  if (!SETTLED.has(stored.status)) return { status: 409, body: { success: false, error: 'Order is not awaiting payment' } };
  return { status: 200, body: ref === 'same' ? { success: true, alreadyPaid: true } : { success: true } };
}

// Settles a card order from a PaymentIntent object.
async function settleCardPayment({ redis, prefix, paymentIntent, orderId }) {
  const order = await loadOrder(redis, prefix, orderId);
  if (!order) return { status: 404, body: { success: false, error: 'Order not found' } };
  if (order.type !== 'card') return { status: 409, body: { success: false, error: 'Order is not a card order' } };

  if (paymentIntent.status !== 'succeeded') return { status: 403, body: { success: false, error: 'Not paid' } };
  if (
    paymentIntent.id !== order.paymentIntentId ||
    !paymentIntent.metadata || paymentIntent.metadata.orderId !== order.orderId ||
    paymentIntent.amount !== order.amountCents ||
    paymentIntent.currency !== order.currency
  ) {
    return { status: 409, body: { success: false, error: 'Payment does not match the order' } };
  }

  const ref = await consumeReference(redis, `${prefix}pi_used:${paymentIntent.id}`, order.orderId);
  if (ref === 'other') return { status: 409, body: { success: false, error: 'Payment already used' } };

  // On 'same' an earlier call recorded the reference; it may have stopped before the order
  // was stored as paid, so finish that step here.
  return settledResponse(await markPaid(redis, prefix, order.orderId, {}), ref);
}

async function verifyCardPayment({ redis, stripe, prefix, paymentIntentId, orderId }) {
  if (typeof paymentIntentId !== 'string' || !paymentIntentId) {
    return { status: 400, body: { success: false, error: 'paymentIntentId required' } };
  }
  const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
  return settleCardPayment({ redis, prefix, paymentIntent, orderId });
}

async function verifySolOrderPayment({ redis, connection, prefix, cluster, signature, orderId, verify = verifySolPayment }) {
  if (typeof signature !== 'string' || !signature) {
    return { status: 400, body: { success: false, error: 'signature required' } };
  }
  const order = await loadOrder(redis, prefix, orderId);
  if (!order) return { status: 404, body: { success: false, error: 'Invalid order' } };
  if (order.type !== 'sol') return { status: 409, body: { success: false, error: 'Order is not a SOL order' } };
  // A settled order (also one already minted) answers paid again for its own payment, so a page that resumes
  // the payment can finish; any other signature is refused.
  if (order.status !== 'pending' || order.used) {
    return SETTLED.has(order.status) && order.signature === signature
      ? { status: 200, body: { success: true, alreadyPaid: true } }
      : { status: 409, body: { success: false, error: 'Order is not awaiting payment' } };
  }

  const result = await verify({
    signature,
    expectedRecipient: order.treasury,
    expectedLamports: order.lamports,
    expectedSender: order.wallet,
    expectedMemo: order.orderId,
    cluster,
    connection,
    notBefore: order.createdAt - 30000,
    notAfter: order.createdAt + SOL_PAYMENT_WINDOW_MS
  });
  // A payment that cannot be confirmed yet is remembered, so the 10-minute job finishes it if the page is closed.
  if (result.pending || result.retry) await redis.set(solClaimKey(prefix, order.orderId), signature, { EX: SOL_CLAIM_SECONDS });
  if (result.pending) return { status: 202, body: { success: false, pending: true, error: result.error } };
  // The check itself failed (not the payment): the page keeps the payment and asks again.
  if (result.retry) return { status: 503, body: { success: false, error: 'The payment could not be checked right now. Please try again shortly.' } };
  if (!result.ok) return { status: 400, body: { success: false, error: result.error } };

  const ref = await consumeReference(redis, `${prefix}sol_sig:${signature}`, order.orderId);
  if (ref === 'other') return { status: 409, body: { success: false, error: 'Payment already used' } };

  return settledResponse(await markPaid(redis, prefix, order.orderId, { signature }), ref);
}

module.exports = { solClaimKey, updateOrder, loadOrder, consumeReference, settleCardPayment, verifyCardPayment, verifySolOrderPayment, COMPARE_AND_SET };
