// Finishes what a closed browser tab leaves behind. Safe to run at any time: a payment settles only through the same
// checks as the buyer's own page, nothing is minted here, and the owner is told once per order.
const { verifySolOrderPayment, updateOrder, solClaimKey } = require('./payments');
const { SOL_PAYMENT_WINDOW_MS } = require('./orders');
const { escapeHtml } = require('./escapeHtml');
const { receivedLamports, MEMO_PROGRAM_ID } = require('./verifySolTx');
const { TIERS } = require('./tiers');

const UNFINISHED_AFTER_MS = 15 * 60 * 1000;
const SIGNATURE_PAGE = 1000;
const SIGNATURE_PAGES = 5;
const CLOCK_MARGIN_MS = 5 * 60 * 1000;
const CHAIN_BUDGET_MS = 35 * 1000; // the route may run for 60 seconds, and the owner must still be told
const HISTORY_FAILURES_BEFORE_MAIL = 3;
const RECENT_MS = 48 * 60 * 60 * 1000;

// "<signature>: received 0.5 SOL of 1 SOL". Anyone can send a tiny payment that names an order, so the owner sees the amount.
const sol = (lamports) => `${(lamports / 1e9).toFixed(9).replace(/\.?0+$/, '')} SOL`;
async function describePayment(connection, signature, order) {
  const got = await receivedLamports(connection, signature, order.treasury);
  const due = Number.isSafeInteger(order.lamports) ? ` (the order's price is ${sol(order.lamports)})` : '';
  return `${signature}: ${got === null ? 'amount could not be read, check it on chain' : `received ${sol(got)}`}${due}`;
}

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

// A pending order may still be settled. A recently settled one is watched for a second payment that names it.
function worthReading(order, now) {
  if (order.type !== 'sol' || !order.treasury) return false;
  if (order.status === 'pending') return !order.ownerToldAt || now < order.createdAt + SOL_PAYMENT_WINDOW_MS + RECENT_MS;
  return !!order.signature && !order.extraPaymentToldAt && now < order.createdAt + RECENT_MS;
}

// Fills `result` as it goes, so what was learned before a slow chain ran out of time is still used.
async function settleLostSolPayments({ redis, prefix, cluster, orders, connectionFor, historyFor, toPublicKey, verify, now, result }) {
  const byTreasury = new Map();
  for (const order of orders) {
    if (!worthReading(order, now())) continue;
    byTreasury.set(order.treasury, [...(byTreasury.get(order.treasury) || []), order]);
  }
  if (!byTreasury.size) return;
  const connection = connectionFor(cluster);
  const settled = new Set();
  const settle = async (orderId, signature) => {
    const out = await verifySolOrderPayment({ redis, connection, prefix, cluster, signature, orderId, verify });
    if (out.status !== 200) return out;
    settled.add(orderId);
    result.settled++;
    result.refused.delete(orderId);
    return out;
  };

  // First the payments the pages reported: these need no history. A refused one is reported below, when history shows
  // that it really names the order.
  for (const order of [...byTreasury.values()].flat()) {
    if (order.status !== 'pending') continue;
    const claimed = await redis.get(solClaimKey(prefix, order.orderId));
    if (claimed) await settle(order.orderId, claimed);
  }

  // Then the treasury's history, for a page that closed before it could report. A service without history answers with an
  // empty list, so the memo program, which is used all the time, is asked first.
  result.historyRead = false;
  const history = historyFor(cluster);
  if (!(await history.getSignaturesForAddress(toPublicKey(MEMO_PROGRAM_ID), { limit: 1 }, 'finalized')).length) {
    throw new Error('the Solana service gave no transaction history');
  }
  for (const [treasury, watched] of byTreasury) {
    const since = Math.min(...watched.map((o) => o.createdAt)) - CLOCK_MARGIN_MS;
    const found = await signaturesByOrder({ connection: history, toPublicKey, treasury, orderIds: watched.map((o) => o.orderId), since });
    for (const [orderId, signatures] of found) {
      const order = watched.find((o) => o.orderId === orderId);
      if (settled.has(orderId)) continue; // read again in the next run, as a settled order
      if (order.status !== 'pending') {
        const extra = signatures.filter((s) => s !== order.signature);
        if (extra.length) result.extra.set(orderId, await Promise.all(extra.slice(0, 5).map((s) => describePayment(connection, s, order))));
        continue;
      }
      for (const signature of signatures) {
        const out = await settle(orderId, signature);
        if (out.status === 200) break;
        console.warn('[reconcile] payment not settled:', orderId, out.body.error);
        // 202 and 503 are asked again in the next run. Any other answer is final: SOL arrived that this order cannot use.
        if (out.status !== 202 && out.status !== 503 && order.ownerToldFor !== 'pending') {
          result.refused.set(orderId, `${out.body.error}. ${await describePayment(connection, signature, order)}`);
        }
      }
    }
  }
  result.historyRead = true;
}

function problemOf(order, now, refused) {
  if (order.used || order.ownerToldFor === order.status) return null;
  if (order.status === 'pending' && refused.has(order.orderId)) return `SOL was received for it, but it cannot settle the order: ${refused.get(order.orderId)}. Check the amount, then refund it or finish the order by hand.`;
  if (order.status === 'paid' && now - (order.paidAt || order.createdAt || 0) > UNFINISHED_AFTER_MS) return 'It is paid, but no NFT has been minted.';
  const mintAt = Math.max(Number(order.mintUnknownAt) || 0, Number(order.mintStartedAt) || 0);
  if ((order.status === 'minting' || order.status === 'mint_unknown') && now - mintAt > UNFINISHED_AFTER_MS) return 'The mint was started, but its result was never confirmed.';
  return null;
}

// Tells the owner once when history cannot be read several runs in a row (`read` is null when no run needed it).
async function watchHistory({ redis, prefix, mailOwner, testMode, read }) {
  if (read === null) return;
  const key = `${prefix}reconcile:history-failures`;
  if (read) { await redis.del(key); return; }
  if (await redis.incr(key) !== HISTORY_FAILURES_BEFORE_MAIL) return;
  try {
    await mailOwner({
      subject: `Founder shop cannot check SOL payments${testMode ? ' (test)' : ''}`,
      html: '<p>The shop could not read the treasury wallet history three times in a row. A buyer who closed the page while paying would be missed. ' +
        'Please compare the wallet with the orders on the admin page until this is fixed.</p>'
    });
  } catch (e) {
    console.error('[reconcile] owner not told about history:', e.message);
  }
}

async function tellOwner({ redis, prefix, orders, mailOwner, now, testMode, refused, extra }) {
  let told = 0;
  for (const order of orders) {
    let problem = problemOf(order, now(), refused);
    let note = { ownerToldAt: now(), ownerToldFor: order.status };
    if (!problem && extra.has(order.orderId)) {
      problem = `More than one payment names this order. Refund a real second payment; ignore a tiny one. ${extra.get(order.orderId).join('; ')}`;
      note = { extraPaymentToldAt: now() };
    }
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
      await updateOrder(redis, prefix, order.orderId, (stored) => ({ ...stored, ...note }));
    } catch (e) {
      console.error('[reconcile] owner not told:', order.orderId, e.message);
    }
  }
  return told;
}

async function reconcileOrders({ redis, prefix, cluster, connectionFor, historyFor, toPublicKey, mailOwner, testMode = false, verify, now = Date.now, chainBudgetMs = CHAIN_BUDGET_MS }) {
  const found = { settled: 0, refused: new Map(), extra: new Map(), historyRead: null };
  let timer;
  const outOfTime = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the chain was too slow')), chainBudgetMs); });
  try {
    const work = settleLostSolPayments({
      redis, prefix, cluster, connectionFor, historyFor, toPublicKey, verify, now, result: found, orders: await loadAllOrders(redis, prefix)
    });
    await Promise.race([work, outOfTime]);
  } catch (e) {
    // The chain could not be read. The orders stay as they are and the next run tries again.
    console.error('[reconcile] SOL payments not checked:', e.message);
  } finally {
    clearTimeout(timer);
  }
  await watchHistory({ redis, prefix, mailOwner, testMode, read: found.historyRead });
  const told = await tellOwner({ redis, prefix, mailOwner, now, testMode, refused: found.refused, extra: found.extra, orders: await loadAllOrders(redis, prefix) });
  return { settled: found.settled, told };
}

module.exports = { reconcileOrders, UNFINISHED_AFTER_MS };
