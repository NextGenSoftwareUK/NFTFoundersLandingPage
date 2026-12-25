// Mint settlement. The paid order is the only source of what is minted and for whom.
const { TIERS } = require('./tiers');
const { loadOrder } = require('./payments');
const { safeMessage } = require('./mask');
const { reportedKey, mintCreatedBy } = require('./saleReport');

const orderKey = (prefix, id) => `${prefix}order:${id}`;
const mintLockKey = (prefix, id) => `${prefix}mintlock:${id}`;

// What the mint request asks OASIS to wait for: the mint, the collection check, then the transfer to the
// buyer's wallet. With a minute left for sign-in and the avatar they fit inside the function time limit
// (maxDuration 300 s in vercel.json, which every Vercel plan allows), so the function can report the result.
const MINT_WAIT_SECONDS = 120;
const VERIFY_WAIT_SECONDS = 60;
const SEND_WAIT_SECONDS = 60;
// The mint lock is taken before the request is sent and is kept after an unknown outcome. It has to outlast
// the function (300 s) plus everything OASIS may still do with a request that reached it just before the
// function stopped (120 s + 60 s + 60 s): 540 s, plus a margin for the chain itself.
const MINT_LOCK_TTL_SECONDS = 900;

function buildMintPayload(order) {
  const t = TIERS[order.tier];
  return {
    // One key per NFT: an order holds exactly one, so every attempt for the order sends the same key.
    IdempotencyKey: order.orderId,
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
    WaitTillNFTVerified: true,
    WaitForNFTToVerifyInSeconds: VERIFY_WAIT_SECONDS,
    WaitTillNFTSent: true,
    WaitForNFTToSendInSeconds: SEND_WAIT_SECONDS,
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

// The mint transaction and the mint address describe one NFT: a new transaction never keeps another's address.
function setMint(order, mintTx, mintAddress) {
  if (mintAddress) order.mintAddress = mintAddress;
  else if ((mintTx || null) !== (order.mintTx || null)) delete order.mintAddress;
  order.mintTx = mintTx;
}

const writeOrder = (redis, prefix, order) => redis.set(orderKey(prefix, order.orderId), JSON.stringify(order));

// Only answers OASIS gives before it starts a mint are refusals: sign-in (401), permission (403), the rate limit
// (429) and request validation (400 with the field errors of a ValidationProblemDetails body). Anything else leaves
// the outcome unknown, other 4xx included: OASIS can turn an error that happens after the mint was sent into a
// 400 or 404, and a retry would then mint a second NFT.
function isClearRefusal({ statusCode, raw } = {}) {
  if (statusCode === 401 || statusCode === 403 || statusCode === 429) return true;
  return statusCode === 400 && !!raw && typeof raw.errors === 'object' && raw.errors !== null;
}

// An order in one of these states may hold an NFT that nobody has confirmed: 'minting' is included because a
// function that was stopped mid-mint leaves it behind. The mint lock tells an active mint from a stale one.
const UNKNOWN_STATES = new Set(['mint_unknown', 'minting']);

const unknownBody = {
  success: false, pending: true, status: 'mint_unknown',
  error: 'Your payment is confirmed and your mint is being confirmed. Please do not pay again.'
};

// The earliest time an admin may send the mint request again for an undecided order: OASIS may still finish
// the last request it received until the lock time has passed since that request.
function retryNotBefore(order) {
  const last = Math.max(Number(order.mintUnknownAt) || 0, Number(order.mintStartedAt) || 0);
  return last ? last + MINT_LOCK_TTL_SECONDS * 1000 : 0;
}

// An order can hold a mint transaction without being minted: OASIS made the NFT but could not send it to the buyer.
const ALREADY_EXISTS = 'The NFT for this order already exists. Send it to the buyer, then mark the order minted.';
const BUYER_FAILURE = 'The mint did not go through. Your payment is safe; please contact support.';

const waitAnswer = (until) => ({
  status: 409,
  body: {
    error: `A mint may still be running at OASIS. Wait until ${new Date(until).toISOString()}, check the wallet on chain, then decide.`,
    retryAfter: until
  }
});

// The answer while the mint lock is held, with the time it expires when Redis reports one.
async function lockedAnswer(redis, lockKey, now) {
  const ttl = Number(await redis.ttl(lockKey));
  return ttl > 0 ? waitAnswer(now() + ttl * 1000) : { status: 409, body: { error: 'Mint already in progress' } };
}

const takeMintLock = async (redis, lockKey) =>
  (await redis.set(lockKey, '1', { NX: true, EX: MINT_LOCK_TTL_SECONDS })) === 'OK';

// deps.check(order): optional; returns a message when the order can never be minted as it stands. It runs before
//   the lock and the supply place are taken.
// deps.prepare(order, payload): adds server-side fields (avatar, collection) to the payload.
// deps.mint(payload): performs the mint and returns { txHash, sendTx, raw }. It throws an error with
//   `refused: true` when the provider clearly refused the request (see isClearRefusal), and `mintTx` when the NFT was
//   made but its delivery was not confirmed.
// deps.onProblem(order, reason): optional; tells the owner about a paid order that was not minted, or not confirmed.
// deps.afterMint(order, outcome): optional follow-up work; failures are logged, not fatal.
//
// Where a failure leaves things:
//   - before the mint request is sent, or a clear refusal: nothing was minted. The order goes back to 'paid'
//     and its supply place is released.
//   - any other failure of the mint request: the NFT may exist, and OASIS may still be working on it. The order
//     becomes 'mint_unknown', keeps its supply place, and the mint lock is kept until it expires.
// retryUnknown is the admin retry: it works on an order whose outcome is unknown once retryNotBefore has
// passed, keeps the place the order already holds, and leaves the order mint_unknown again if the retry's
// outcome is unknown. A retry that fails before anything reached OASIS leaves the order as it was.
async function mintPaidOrder({ redis, prefix, orderId, deps, retryUnknown = false, now = Date.now }) {
  const first = await loadOrder(redis, prefix, orderId);
  if (!first) return { status: 404, body: { error: 'Order not found' } };
  if (retryUnknown) {
    if (!UNKNOWN_STATES.has(first.status) || first.used) return { status: 409, body: { error: 'Order is not waiting for a mint retry' } };
    if (first.mintTx) return { status: 409, body: { error: ALREADY_EXISTS } };
    if (now() < retryNotBefore(first)) return waitAnswer(retryNotBefore(first));
  } else {
    // A page that resumes a payment after the mint finished: the answer names the transactions, so the page can
    // end its stored payment and show the NFT. Nothing else of the order is returned.
    if (first.status === 'minted') {
      return { status: 200, body: { success: true, alreadyMinted: true, mintTx: first.mintTx || null, sendTx: first.sendTx || null } };
    }
    if (first.status === 'mint_unknown') return { status: 202, body: unknownBody };
    if (first.status === 'minting') return { status: 409, body: { error: 'Mint already in progress' } };
    if (first.status !== 'paid' || first.used) return { status: 403, body: { error: 'Payment required' } };
  }
  const tier = TIERS[first.tier];
  if (!tier || typeof first.wallet !== 'string' || !first.wallet) {
    return { status: 400, body: { error: 'Order cannot be minted' } };
  }
  const refusal = deps.check ? deps.check(first) : null;
  if (refusal) {
    if (deps.onProblem) {
      try { await deps.onProblem(first, refusal); } catch (e) { console.warn('[mint] owner not told:', orderId, e.message); }
    }
    return { status: 400, body: { error: refusal } };
  }

  // One caller wins the paid -> minting step.
  // Kept outside order:*, which the admin dashboard and scripts read as orders.
  const lockKey = mintLockKey(prefix, orderId);
  if (!(await takeMintLock(redis, lockKey))) {
    return retryUnknown ? lockedAnswer(redis, lockKey, now) : { status: 409, body: { error: 'Mint already in progress' } };
  }

  const order = await loadOrder(redis, prefix, orderId);
  const expected = retryUnknown ? !!order && UNKNOWN_STATES.has(order.status) : !!order && order.status === 'paid';
  if (!expected || order.used || order.tier !== first.tier || order.wallet !== first.wallet) {
    await redis.del(lockKey);
    return { status: 409, body: { error: 'Order is not payable for minting' } };
  }
  if (retryUnknown && now() < retryNotBefore(order)) {
    await redis.del(lockKey);
    return waitAnswer(retryNotBefore(order));
  }
  const report = async (reason) => {
    if (!deps.onProblem) return;
    try { await deps.onProblem(order, reason); } catch (e) { console.warn('[mint] owner not told:', order.orderId, e.message); }
  };
  // The stored order before this attempt, put back when a retry fails before anything reached OASIS.
  const stored = JSON.stringify(order);

  const counterKey = `${prefix}mint_count:${order.tier}`;
  if (!retryUnknown) {
    const reserved = await redis.incr(counterKey);
    if (reserved > tier.cap) {
      await redis.decr(counterKey);
      order.lastMintError = 'Tier sold out after payment: refund the buyer or offer another tier';
      await writeOrder(redis, prefix, order);
      await redis.del(lockKey);
      await report(order.lastMintError);
      return { status: 409, body: { error: 'This tier has just sold out. Your payment is safe; please contact support.' } };
    }
  }

  // Until the mint request is sent, nothing has been minted.
  let payload;
  let outcome;
  let requestSent = false;
  try {
    order.status = 'minting';
    order.mintStartedAt = now();
    await writeOrder(redis, prefix, order);
    payload = buildMintPayload(order);
    await deps.prepare(order, payload);
    requestSent = true;
    outcome = await deps.mint(payload);
  } catch (e) {
    const nothingMinted = !requestSent || e.refused === true;
    if (nothingMinted) {
      if (retryUnknown) {
        // Nothing reached OASIS (or it refused the request): the order waits for a decision exactly as before.
        await redis.set(orderKey(prefix, orderId), stored);
      } else {
        await redis.decr(counterKey);
        order.status = 'paid';
        delete order.mintStartedAt;
        // Why nothing was minted, for the admin page; no full email or wallet address is stored.
        if (e.recordOnOrder) order.lastMintError = safeMessage(e);
        await writeOrder(redis, prefix, order);
      }
      await redis.del(lockKey);
      console.error('[mint] failed:', e.message);
      await report(safeMessage(e));
      // Only messages written for the buyer are shown; any other detail stays in the log.
      return { status: 500, body: { error: e.recordOnOrder ? e.message : BUYER_FAILURE } };
    }
    // The NFT may exist and OASIS may still be working on the request. The place stays taken, and the lock is
    // kept until it expires, so no mint can start before OASIS has finished; the status keeps public mints away.
    order.status = 'mint_unknown';
    order.mintUnknownAt = now();
    order.mintUnknownReason = String(e.message || 'unknown').slice(0, 300);
    if (e.mintTx) setMint(order, e.mintTx, e.mintAddress);
    console.error('[mint] outcome unknown:', order.orderId, order.mintUnknownReason);
    try {
      await writeOrder(redis, prefix, order);
    } catch (writeError) {
      // The stored order stays 'minting' until an admin decides; the admin list shows it.
      console.error('[mint] unknown outcome not saved:', order.orderId, 'mint tx:', order.mintTx || 'none', writeError.message);
    }
    await report(safeMessage(e));
    return { status: 202, body: unknownBody };
  }

  // The NFT now exists. Its place stays taken and the order never returns to 'paid'.
  Object.assign(order, {
    used: true, status: 'minted', mintedAt: now(),
    sendTx: outcome.sendTx || null,
    paymentSignature: payload.MetaData.paymentSignature
  });
  setMint(order, outcome.txHash || null, outcome.mintAddress);
  delete order.mintUnknownAt;
  delete order.mintUnknownReason;
  delete order.lastMintError;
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

// Admin: the NFT for an order with an unknown outcome was confirmed on chain, so the order is closed as minted.
// It takes the same lock as a mint, so it cannot run beside one or before OASIS has finished the last request.
async function markOrderMinted({ redis, prefix, orderId, mintTx, sendTx, now = Date.now }) {
  const waiting = (o) => !!o && UNKNOWN_STATES.has(o.status) && !o.used;
  const first = await loadOrder(redis, prefix, orderId);
  if (!first) return { status: 404, body: { error: 'Order not found' } };
  if (!waiting(first)) return { status: 409, body: { error: 'Order is not waiting for a mint result' } };
  const lockKey = mintLockKey(prefix, orderId);
  if (!(await takeMintLock(redis, lockKey))) return lockedAnswer(redis, lockKey, now);
  try {
    const order = await loadOrder(redis, prefix, orderId);
    if (!waiting(order)) return { status: 409, body: { error: 'Order is not waiting for a mint result' } };
    Object.assign(order, {
      used: true, status: 'minted', mintedAt: now(), markedMintedByAdmin: true,
      sendTx: sendTx || order.sendTx || null
    });
    delete order.mintUnknownAt;
    delete order.mintUnknownReason;
    setMint(order, mintTx || order.mintTx || null);
    // Without the address the sale cannot be reported to OASIS; it is not guessed.
    if (!order.mintAddress) order.saleNeedsMintAddress = true;
    await writeOrder(redis, prefix, order);
    // order: the closed order, for the buyer confirmation (not sent to the admin page).
    return { status: 200, body: { success: true }, order };
  } finally {
    await redis.del(lockKey);
  }
}

// Admin: enters the mint address of a minted order that has none. The order's mint transaction decides when it
// shows one clearly; otherwise the admin has to confirm. It holds the mint lock while saving.
async function setMintAddress({ redis, prefix, orderId, mintAddress, confirmed = false, connection }) {
  const refusal = async (order) => {
    if (!order) return { status: 404, body: { error: 'Order not found' } };
    if (order.status !== 'minted') return { status: 409, body: { error: 'Only a minted order has a mint address' } };
    if (await redis.get(reportedKey(prefix, orderId))) return { status: 409, body: { error: 'OASIS already has this sale' } };
    return null;
  };
  const lockKey = mintLockKey(prefix, orderId);
  if (!(await takeMintLock(redis, lockKey))) return lockedAnswer(redis, lockKey, Date.now);
  try {
    const order = await loadOrder(redis, prefix, orderId);
    const refused = await refusal(order);
    if (refused) return refused;
    let created;
    if (order.mintTx) {
      try {
        created = await mintCreatedBy(connection(), order.mintTx);
      } catch {
        created = undefined;
      }
    }
    if (created && created !== mintAddress) {
      return { status: 409, body: { error: `The mint transaction of this order created ${created}, not that address` } };
    }
    if (!created && confirmed !== true) {
      return { status: 409, body: { error: 'This address cannot be checked against the mint transaction.', confirmAddress: true } };
    }
    order.mintAddress = mintAddress;
    delete order.saleNeedsMintAddress;
    await writeOrder(redis, prefix, order);
    return { status: 200, body: { success: true }, order };
  } finally {
    await redis.del(lockKey);
  }
}

// Admin: removes an order record. An order whose mint outcome is unknown holds a supply place, so the admin
// chooses to release it (the wallet shows no NFT for the order) or to keep it (the NFT exists, or it is not
// clear). It takes the mint lock, so it cannot run beside a mint, and releasing the place also waits until
// OASIS can no longer finish the last mint request.
async function deleteOrder({ redis, prefix, orderId, place, confirmUnreported = false, now = Date.now }) {
  const first = await loadOrder(redis, prefix, orderId);
  if (!first) return { status: 404, body: { error: 'Order not found' } };
  // A minted order is also the only record of a sale that OASIS has not accepted yet.
  if (first.status === 'minted' && confirmUnreported !== true && !(await redis.get(reportedKey(prefix, orderId)))) {
    return { status: 409, body: { error: 'OASIS has not accepted this sale yet. Deleting the order loses it.', confirmUnreported: true } };
  }
  if (!UNKNOWN_STATES.has(first.status)) {
    // Any other order holds no place that a delete should change: a paid order has none yet, and a minted
    // order's place belongs to its NFT.
    if (!(await redis.del(orderKey(prefix, orderId)))) return { status: 404, body: { error: 'Order not found' } };
    return { status: 200, body: { success: true } };
  }
  if (place !== 'release' && place !== 'keep') {
    return { status: 400, body: { error: 'Choose whether to release the supply place of this order or keep it', choosePlace: true } };
  }
  const lockKey = mintLockKey(prefix, orderId);
  if (!(await takeMintLock(redis, lockKey))) return lockedAnswer(redis, lockKey, now);
  try {
    const order = await loadOrder(redis, prefix, orderId);
    if (!order || !UNKNOWN_STATES.has(order.status)) return { status: 409, body: { error: 'The order has changed; reload the list' } };
    if (place === 'release' && order.mintTx) return { status: 409, body: { error: ALREADY_EXISTS } };
    if (place === 'release' && now() < retryNotBefore(order)) return waitAnswer(retryNotBefore(order));
    await redis.del(orderKey(prefix, orderId));
    if (place === 'release') await redis.decr(`${prefix}mint_count:${order.tier}`);
    return { status: 200, body: { success: true, placeReleased: place === 'release' } };
  } finally {
    await redis.del(lockKey);
  }
}

module.exports = {
  buildMintPayload, mintPaidOrder, markOrderMinted, setMintAddress, deleteOrder, isClearRefusal, retryNotBefore,
  UNKNOWN_STATES, MINT_WAIT_SECONDS, VERIFY_WAIT_SECONDS, SEND_WAIT_SECONDS, MINT_LOCK_TTL_SECONDS
};
