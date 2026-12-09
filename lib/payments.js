// Payment settlement. Each order records exactly what must be paid, and each
// payment reference (Stripe PaymentIntent id, Solana signature) settles one order.
const { verifySolPayment } = require('./verifySolTx');

const orderKey = (prefix, id) => `${prefix}order:${id}`;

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

async function markPaid(redis, prefix, order, fields) {
  Object.assign(order, fields, { status: 'paid', paidAt: Date.now() });
  await redis.set(orderKey(prefix, order.orderId), JSON.stringify(order));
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
  if (ref === 'same') return { status: 200, body: { success: true, alreadyPaid: true } };

  await markPaid(redis, prefix, order, {});
  return { status: 200, body: { success: true } };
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
  if (order.used) return { status: 409, body: { success: false, error: 'Order already used' } };
  if (order.status !== 'pending') {
    return order.status === 'paid' && order.signature === signature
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
    notBefore: order.createdAt - 30000
  });
  if (result.pending) return { status: 202, body: { success: false, pending: true, error: result.error } };
  if (!result.ok) return { status: 400, body: { success: false, error: result.error } };

  const ref = await consumeReference(redis, `${prefix}sol_sig:${signature}`, order.orderId);
  if (ref === 'other') return { status: 409, body: { success: false, error: 'Payment already used' } };
  if (ref === 'same') return { status: 200, body: { success: true, alreadyPaid: true } };

  await markPaid(redis, prefix, order, { signature });
  return { status: 200, body: { success: true } };
}

module.exports = { loadOrder, consumeReference, settleCardPayment, verifyCardPayment, verifySolOrderPayment };
