// Finishes what a closed browser tab leaves behind. Safe to run at any time: a payment settles only through the same
// checks as the buyer's own page, nothing is minted here, and the owner is told once per order.
const { verifySolOrderPayment, updateOrder } = require('./payments');
const { escapeHtml } = require('./escapeHtml');
const { TIERS } = require('./tiers');

const UNFINISHED_AFTER_MS = 15 * 60 * 1000;
const SIGNATURE_PAGE = 1000;
const SIGNATURE_PAGES = 5;
const CLOCK_MARGIN_MS = 5 * 60 * 1000;

async function loadAllOrders(redis, prefix) {
  const keys = new Set();
  let cursor = '0';
  do {
    const page = await redis.scan(cursor, { MATCH: `${prefix}order:*`, COUNT: 500 });
    cursor = String(page.cursor);
    for (const key of page.keys) keys.add(key);
  } while (cursor !== '0');
  if (!keys.size) return [];
  return (await redis.mGet([...keys])).flatMap((raw) => {
    try { const order = JSON.parse(raw); return order && order.orderId ? [order] : []; } catch { return []; }
  });
}

// Order id -> signatures of the treasury's incoming transactions whose memo names it, back to `since`.
async function signaturesByOrder({ connection, toPublicKey, treasury, orderIds, since }) {
  const found = new Map();
  let before;
  for (let page = 0; page < SIGNATURE_PAGES; page++) {
    const batch = await connection.getSignaturesForAddress(toPublicKey(treasury), { limit: SIGNATURE_PAGE, before }, 'finalized');
    for (const entry of batch) {
      if (entry.err || !entry.memo) continue;
      const orderId = orderIds.find((id) => entry.memo.includes(id));
      if (orderId) found.set(orderId, [...(found.get(orderId) || []), entry.signature]);
    }
    const last = batch[batch.length - 1];
    if (batch.length < SIGNATURE_PAGE || !last || (last.blockTime && last.blockTime * 1000 < since)) return found;
    before = last.signature;
  }
  console.warn('[reconcile] more treasury transactions than one run reads; older payments were not checked');
  return found;
}

async function settleLostSolPayments({ redis, prefix, cluster, orders, connectionFor, toPublicKey, verify }) {
  const byTreasury = new Map();
  for (const order of orders) {
    if (order.type !== 'sol' || order.status !== 'pending' || !order.treasury) continue;
    byTreasury.set(order.treasury, [...(byTreasury.get(order.treasury) || []), order]);
  }
  let settled = 0;
  const refused = new Map();
  if (!byTreasury.size) return { settled, refused };
  const connection = connectionFor(cluster);
  for (const [treasury, pending] of byTreasury) {
    const since = Math.min(...pending.map((o) => o.createdAt)) - CLOCK_MARGIN_MS;
    const found = await signaturesByOrder({ connection, toPublicKey, treasury, orderIds: pending.map((o) => o.orderId), since });
    for (const [orderId, signatures] of found) {
      for (const signature of signatures) {
        const out = await verifySolOrderPayment({ redis, connection, prefix, cluster, signature, orderId, verify });
        if (out.status === 200) { settled++; refused.delete(orderId); break; }
        // 202 and 503 are asked again in the next run. Any other answer is final: SOL arrived that this order cannot use.
        if (out.status !== 202 && out.status !== 503) refused.set(orderId, `${out.body.error} (${signature})`);
      }
    }
  }
  return { settled, refused };
}

function problemOf(order, now, refused) {
  if (order.used || order.ownerToldAt) return null;
  if (order.status === 'pending' && refused.has(order.orderId)) return `SOL was received for it, but it cannot settle the order: ${refused.get(order.orderId)}. Refund it or finish the order by hand.`;
  if (order.status === 'paid' && now - (order.paidAt || order.createdAt || 0) > UNFINISHED_AFTER_MS) return 'It is paid, but no NFT has been minted.';
  const mintAt = Math.max(Number(order.mintUnknownAt) || 0, Number(order.mintStartedAt) || 0);
  if ((order.status === 'minting' || order.status === 'mint_unknown') && now - mintAt > UNFINISHED_AFTER_MS) return 'The mint was started, but its result was never confirmed.';
  return null;
}

async function tellOwner({ redis, prefix, orders, mailOwner, now, testMode, refused }) {
  let told = 0;
  for (const order of orders) {
    const problem = problemOf(order, now(), refused);
    if (!problem) continue;
    try {
      const tier = (TIERS[order.tier] || {}).label || order.tier;
      const sent = await mailOwner({
        subject: `Founder order needs attention: ${tier}${testMode ? ' (test)' : ''}`,
        html: `<p>Order ${escapeHtml(order.orderId)} (${escapeHtml(tier)}) needs a decision. ${escapeHtml(problem)}</p>` +
          (order.lastMintError ? `<p>Last attempt: ${escapeHtml(order.lastMintError)}</p>` : '') +
          '<p>Open the admin page to finish it.</p>'
      });
      if (!sent) return told;
      told++;
      // Only the note is added, and only to the order as it is now, so a mint in progress is never overwritten.
      await updateOrder(redis, prefix, order.orderId, (stored) => ({ ...stored, ownerToldAt: now() }));
    } catch (e) {
      console.error('[reconcile] owner not told:', order.orderId, e.message);
    }
  }
  return told;
}

async function reconcileOrders({ redis, prefix, cluster, connectionFor, toPublicKey, mailOwner, testMode = false, verify, now = Date.now }) {
  let settled = 0;
  let refused = new Map();
  try {
    ({ settled, refused } = await settleLostSolPayments({
      redis, prefix, cluster, connectionFor, toPublicKey, verify, orders: await loadAllOrders(redis, prefix)
    }));
  } catch (e) {
    // The chain could not be read. The orders stay as they are and the next run tries again.
    console.error('[reconcile] SOL payments not checked:', e.message);
  }
  const told = await tellOwner({ redis, prefix, mailOwner, now, testMode, refused, orders: await loadAllOrders(redis, prefix) });
  return { settled, told };
}

module.exports = { reconcileOrders, UNFINISHED_AFTER_MS };
