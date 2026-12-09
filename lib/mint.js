// Mint settlement. The paid order is the only source of what is minted and for whom.
const { TIERS } = require('./tiers');
const { loadOrder } = require('./payments');

const orderKey = (prefix, id) => `${prefix}order:${id}`;

function buildMintPayload(order) {
  const t = TIERS[order.tier];
  return {
    Title: t.title,
    Description: `OASIS Founder Access NFT — ${t.badge}`,
    Symbol: 'OASISFNDR',
    OnChainProvider: 'SolanaOASIS',
    NFTStandardType: 'SPL',
    OffChainProvider: 'MongoDBOASIS',
    NFTOffChainMetaType: 'ExternalJSONURL',
    JSONMetaDataURL: t.metadataUrl,
    ImageUrl: t.imageUrl,
    ThumbnailUrl: t.imageUrl,
    NumberToMint: 1,
    StoreNFTMetaDataOnChain: false,
    SendToAddressAfterMinting: order.wallet,
    WaitTillNFTSent: true,
    WaitForNFTToSendInSeconds: 60,
    AttemptToSendEveryXSeconds: 5,
    MetaData: {
      tier: order.tier,
      badge: t.badge,
      email: order.email || null,
      orderId: order.orderId,
      paymentSignature: order.signature || order.paymentIntentId || (order.type === 'gift' ? 'GIFT' : null)
    }
  };
}

const writeOrder = (redis, prefix, order) => redis.set(orderKey(prefix, order.orderId), JSON.stringify(order));

// deps.prepare(order, payload): adds server-side fields (avatar, collection) to the payload.
// deps.mint(payload): performs the mint and returns { txHash, sendTx, raw }.
// deps.afterMint(order, outcome): optional follow-up work; failures are logged, not fatal.
async function mintPaidOrder({ redis, prefix, orderId, deps }) {
  const first = await loadOrder(redis, prefix, orderId);
  if (!first) return { status: 404, body: { error: 'Order not found' } };
  if (first.status === 'minting') return { status: 409, body: { error: 'Mint already in progress' } };
  if (first.status !== 'paid' || first.used) return { status: 403, body: { error: 'Payment required' } };
  const tier = TIERS[first.tier];
  if (!tier || typeof first.wallet !== 'string' || !first.wallet) {
    return { status: 400, body: { error: 'Order cannot be minted' } };
  }

  // One caller wins the paid -> minting step.
  // Kept outside order:*, which the admin dashboard and scripts read as orders.
  const lockKey = `${prefix}mintlock:${orderId}`;
  if ((await redis.set(lockKey, '1', { NX: true, EX: 900 })) !== 'OK') {
    return { status: 409, body: { error: 'Mint already in progress' } };
  }

  const order = await loadOrder(redis, prefix, orderId);
  if (!order || order.status !== 'paid' || order.used || order.tier !== first.tier || order.wallet !== first.wallet) {
    return { status: 409, body: { error: 'Order is not payable for minting' } };
  }

  const counterKey = `${prefix}mint_count:${order.tier}`;
  const reserved = await redis.incr(counterKey);
  if (reserved > tier.cap) {
    await redis.decr(counterKey);
    await redis.del(lockKey);
    return { status: 409, body: { error: 'This tier is sold out' } };
  }

  // Until the mint call returns, nothing has been minted: any failure releases the place and the order.
  let payload;
  let outcome;
  try {
    order.status = 'minting';
    await writeOrder(redis, prefix, order);
    payload = buildMintPayload(order);
    await deps.prepare(order, payload);
    outcome = await deps.mint(payload);
  } catch (e) {
    await redis.decr(counterKey);
    order.status = 'paid';
    await writeOrder(redis, prefix, order);
    await redis.del(lockKey);
    console.error('[mint] failed:', e.message);
    return { status: 500, body: { error: e.message || 'Mint failed' } };
  }

  // The NFT now exists. Its place stays taken and the order never returns to 'paid'.
  Object.assign(order, {
    used: true, status: 'minted', mintedAt: Date.now(),
    mintTx: outcome.txHash || null, sendTx: outcome.sendTx || null,
    paymentSignature: payload.MetaData.paymentSignature
  });
  Object.assign(order, deps.orderFields ? deps.orderFields(payload) : {});
  try {
    await writeOrder(redis, prefix, order);
  } catch (e) {
    // The stored order stays 'minting', which refuses any further mint; this line identifies it for reconciliation.
    console.error('[mint] minted but the order was not saved:', order.orderId, order.mintTx, e.message);
  }

  let extra = {};
  if (deps.afterMint) {
    try { extra = (await deps.afterMint(order, outcome, payload)) || {}; } catch (e) { console.warn('[mint] follow-up failed:', e.message); }
  }
  return { status: 200, body: { success: true, result: outcome.raw, ...extra } };
}

module.exports = { buildMintPayload, mintPaidOrder };
