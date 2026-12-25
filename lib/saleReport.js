// Tells OASIS which NFT each confirmed order minted: one server-to-server call per order, with no buyer details.
// The minted order itself is the queue: an order with no "reported" marker is sent again by the scheduled job.
// Repeating a call is safe. A failure here never changes an order or an answer to a buyer.
const { loadAllOrders } = require('./allOrders');
const { isTestMode, solanaCluster } = require('./serverConfig');
const { mailOwner } = require('./ownerMail');
const { escapeHtml } = require('./escapeHtml');

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SEND_TIMEOUT_MS = 5000;
const RUN_BUDGET_MS = 10000;
const CHAIN_READ_TIMEOUT_MS = 5000;
const TELL_UNREAD_AFTER_MS = 24 * 60 * 60 * 1000;

const reportedKey = (prefix, orderId) => `${prefix}sale_reported:${orderId}`;

const orderKey = (prefix, orderId) => `${prefix}order:${orderId}`;

// One email to the owner per order and problem; a failed send is tried again on the next run.
async function tellOnce({ redis, prefix, order, env, tell, kind, text }) {
  const key = `${prefix}sale_told:${kind}:${order.orderId}`;
  try {
    if (await redis.get(key)) return;
    const send = tell || ((mail) => mailOwner({ ...mail, env }));
    const sent = await send({
      subject: `Founder sale not recorded at OASIS: order ${order.orderId}`,
      html: `<p>Order ${escapeHtml(order.orderId)}: ${escapeHtml(text)}</p>`
    });
    if (sent !== false) await redis.set(key, '1');
  } catch (e) {
    console.warn('[sale] owner not told:', order.orderId, e.name);
  }
}

// The mint address a confirmed mint transaction created: a string, null when the transaction does not create
// exactly one, undefined when the chain cannot be read now.
async function mintCreatedBy(connection, signature, timeoutMs = CHAIN_READ_TIMEOUT_MS) {
  let tx;
  let timer;
  try {
    tx = await Promise.race([
      connection.getParsedTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); })
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
  if (!tx) return undefined;
  if (!tx.meta || tx.meta.err) return null;
  const instructions = [
    ...(tx.transaction?.message?.instructions || []),
    ...(tx.meta.innerInstructions || []).flatMap((inner) => inner.instructions || [])
  ];
  const mints = new Set(instructions
    .filter((i) => (i.program === 'spl-token' || i.program === 'spl-token-2022') && /^initializeMint2?$/.test(i.parsed?.type))
    .map((i) => i.parsed.info?.mint));
  const [mint] = mints;
  return mints.size === 1 && ADDRESS.test(mint || '') ? mint : null;
}

// Stores the address of a minted order that has none, read from its mint transaction.
async function findAddress({ redis, prefix, order, env, connection, tell, now }) {
  const found = order.mintTx ? await mintCreatedBy(connection(), order.mintTx) : null;
  if (found === undefined) {
    // A mistyped transaction looks like an unreachable chain: after a day the owner is told either way.
    if (now() - (Number(order.mintedAt) || 0) >= TELL_UNREAD_AFTER_MS) {
      await tellOnce({ redis, prefix, order, env, tell, kind: 'address', text: 'its mint transaction still cannot be read. Check it, and set the mint address on the admin page.' });
    }
    return false;
  }
  if (found === null) {
    await tellOnce({ redis, prefix, order, env, tell, kind: 'address', text: 'its mint address could not be read from the chain. Set it on the admin page.' });
    return false;
  }
  const stored = await redis.get(orderKey(prefix, order.orderId));
  const current = stored && JSON.parse(stored);
  if (!current || current.status !== 'minted' || current.mintAddress || current.mintTx !== order.mintTx) return false;
  current.mintAddress = found;
  delete current.saleNeedsMintAddress;
  await redis.set(orderKey(prefix, order.orderId), JSON.stringify(current));
  order.mintAddress = found;
  return true;
}

// null when the shop key or the API address is not set: sales then wait.
function target(env) {
  const mode = isTestMode(env) ? 'TEST' : 'LIVE';
  const key = env[`OASIS_SHOP_KEY_${mode}`];
  const base = env[`OASIS_API_URL_${mode}`];
  return key && base ? { key, url: `${base.replace(/\/+$/, '')}/api/founders/sales` } : null;
}

// 'sent', 'refused' (OASIS rejects this sale), 'unavailable' (try later), 'no-address', 'held' or 'skipped'.
async function reportSale({ redis, prefix, order, env = process.env, fetchImpl = fetch, now = Date.now, tell }) {
  try {
    if (!order || order.status !== 'minted') return 'skipped';
    const to = target(env);
    if (!to) return 'held';
    if (!ADDRESS.test(order.mintAddress || '')) return 'no-address';
    if (await redis.get(reportedKey(prefix, order.orderId))) return 'skipped';
    const response = await fetchImpl(to.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OASIS-Shop-Key': to.key },
      body: JSON.stringify({
        orderId: order.orderId,
        mintAddress: order.mintAddress,
        tier: order.tier,
        network: solanaCluster(env) === 'devnet' ? 'devnet' : 'mainnet'
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
    });
    const answer = await response.json().catch(() => null);
    if (response.ok && answer && answer.isError === false) {
      await redis.set(reportedKey(prefix, order.orderId), String(now()));
      return 'sent';
    }
    console.warn('[sale] not recorded:', order.orderId, 'status', response.status);
    if (response.status !== 400) return 'unavailable';
    await tellOnce({ redis, prefix, order, env, tell, kind: 'refused', text: 'OASIS refused the sale. Check the order and its mint address; it is tried again meanwhile.' });
    return 'refused';
  } catch (e) {
    console.warn('[sale] not sent:', order && order.orderId, e.name);
    return 'unavailable';
  }
}

// The scheduled retry. It stops as soon as OASIS is unavailable; a single refused sale does not hold up the rest.
async function reportPendingSales({ redis, prefix, env = process.env, fetchImpl, now = Date.now, tell, connectionFor }) {
  const counts = { sent: 0, refused: 0, noAddress: 0 };
  if (!target(env)) return counts;
  const started = now();
  let chain;
  const connection = () => (chain ||= (connectionFor || require('./verifySolTx').solHistoryConnection)(solanaCluster(env)));
  for (const order of await loadAllOrders(redis, prefix)) {
    if (now() - started >= RUN_BUDGET_MS) break;
    if (order.status === 'minted' && !order.mintAddress) {
      try {
        await findAddress({ redis, prefix, order, env, connection, tell, now });
      } catch (e) {
        console.warn('[sale] address not found:', order.orderId, e.name);
      }
    }
    const result = await reportSale({ redis, prefix, order, env, fetchImpl, now, tell });
    if (result === 'unavailable') break;
    if (result === 'sent') counts.sent++;
    if (result === 'refused') counts.refused++;
    if (result === 'no-address') counts.noAddress++;
  }
  if (counts.sent || counts.refused) console.log('[sale] sent:', counts.sent, 'refused:', counts.refused);
  if (counts.noAddress) console.warn('[sale] minted orders with no mint address, not reported:', counts.noAddress);
  return counts;
}

module.exports = { reportSale, reportPendingSales, mintCreatedBy, reportedKey, ADDRESS };
