const { guardRoute } = require('../lib/testCopy');
const { SALES_PAUSED } = require('../lib/sales');
const { mintAccountReady } = require('../lib/mintAccount');
const { getRedis } = require('../lib/redisClient');
const { adminRefusal } = require('../lib/adminAuth');
const { markOrderMinted, deleteOrder, retryNotBefore, UNKNOWN_STATES } = require('../lib/mint');
const { sendOrderConfirmation } = require('../lib/confirmationEmail');
const { solanaCluster } = require('../lib/serverConfig');
const { reportSale, reportedKey, ADDRESS } = require('../lib/saleReport');
const { loadOrder } = require('../lib/payments');

const TEST_MODE = process.env.TEST_MODE === 'true';
const P = TEST_MODE ? 'test:' : ''; // key prefix — keeps dev/live data separate in same Redis

const MINT_LIMITS = { genesis: 20, core: 50, supporter: 100 };

// Orders are listed settled first: paid, minting, mint_unknown, minted, then every other status.
const STATUS_RANK = { paid: 0, minting: 1, mint_unknown: 2, minted: 3 };
const rankOf = (o) => (o.status in STATUS_RANK ? STATUS_RANK[o.status] : 4);
const OTHER_ORDERS_CAP = 500; // unsettled orders (pending and the like) shown, newest first
const SCAN_PAGE = 500;

// Every key matching the pattern, read through the whole SCAN cursor (a key can be returned more than once).
async function scanKeys(redis, match) {
  const keys = new Set();
  let cursor = '0';
  do {
    const page = await redis.scan(cursor, { MATCH: match, COUNT: SCAN_PAGE });
    cursor = String(page.cursor);
    for (const k of page.keys) keys.add(k);
  } while (cursor !== '0');
  return [...keys];
}

async function deleteKeys(redis, keys) {
  for (let i = 0; i < keys.length; i += SCAN_PAGE) await redis.del(keys.slice(i, i + SCAN_PAGE));
}

async function loadOrders(redis, keys) {
  const orders = [];
  for (let i = 0; i < keys.length; i += SCAN_PAGE) {
    const raws = await redis.mGet(keys.slice(i, i + SCAN_PAGE));
    for (const raw of raws) {
      if (raw) { try { orders.push(JSON.parse(raw)); } catch {} }
    }
  }
  return orders;
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  let redis;
  try { redis = await getRedis(); } catch (e) {
    return res.status(503).json({ error: 'Redis connection failed' });
  }

  // ── Admin POST ──
  if (req.method === 'POST') {
    const { password, action, namespace } = req.body || {};
    const refusal = adminRefusal(password);
    if (refusal) return res.status(refusal.status).json(refusal.body);

    // Resetting counts or deleting every order is for test data only.
    if ((action === 'reset-counts' || action === 'reset-all') && !TEST_MODE) {
      return res.status(403).json({ error: 'Resets are available in test mode only' });
    }

    if (action === 'mark-minted') {
      const { orderId, mintTx } = req.body;
      if (!orderId) return res.status(400).json({ error: 'orderId required' });
      if (mintTx !== undefined && mintTx !== null && (typeof mintTx !== 'string' || mintTx.length > 200)) {
        return res.status(400).json({ error: 'mintTx must be a transaction signature' });
      }
      const out = await markOrderMinted({ redis, prefix: P, orderId, mintTx: mintTx || null });
      if (out.status === 200) {
        await reportSale({ redis, prefix: P, order: out.order });
        // The buyer gets the same confirmation as after a public mint; the admin page reports a failed send.
        try {
          out.body.confirmation = (await sendOrderConfirmation({ redis, prefix: P, order: out.order, testMode: TEST_MODE })) ? 'sent' : 'no-email';
        } catch (e) {
          console.warn('[config] confirmation email not sent:', orderId, e.message);
          out.body.confirmation = 'failed';
        }
      }
      return res.status(out.status).json(out.body);
    }

    if (action === 'reset-counts') {
      await Promise.all([
        redis.set(`${P}mint_count:genesis`, '0'),
        redis.set(`${P}mint_count:core`, '0'),
        redis.set(`${P}mint_count:supporter`, '0'),
      ]);
      return res.json({ success: true, message: 'Mint counts reset to 0' });
    }

    if (action === 'add-emails') {
      const { emails } = req.body;
      if (!Array.isArray(emails) || !emails.length) return res.status(400).json({ error: 'No emails provided' });
      const valid = [...new Set(
        emails.map(e => String(e).trim().toLowerCase()).filter(e => e.includes('@') && e.length < 255)
      )].slice(0, 1000);
      if (valid.length) await redis.sAdd(`${P}waitlist:emails`, valid);
      const total = await redis.sCard(`${P}waitlist:emails`);
      return res.json({ success: true, added: valid.length, total });
    }

    if (action === 'set-override') {
      const { email, genesisPrice, corePrice, supporterPrice, expiresAt } = req.body;
      if (!email) return res.status(400).json({ error: 'email required' });
      const key = email.toLowerCase().trim();
      const meta = {};
      const toNum = v => (v === '' || v === null || v === undefined) ? null : Number(v);
      if (genesisPrice !== undefined) meta.genesisPrice = toNum(genesisPrice);
      if (corePrice !== undefined) meta.corePrice = toNum(corePrice);
      if (supporterPrice !== undefined) meta.supporterPrice = toNum(supporterPrice);
      if (expiresAt) meta.expiresAt = Number(expiresAt);
      await redis.set(`${P}waitlist:meta:${key}`, JSON.stringify(meta));
      return res.json({ success: true });
    }

    if (action === 'remove-override') {
      const { email } = req.body;
      if (!email) return res.status(400).json({ error: 'email required' });
      await redis.del(`${P}waitlist:meta:${email.toLowerCase().trim()}`);
      return res.json({ success: true });
    }

    if (action === 'remove-waitlist-email') {
      const { email } = req.body;
      if (!email) return res.status(400).json({ error: 'email required' });
      const key = email.toLowerCase().trim();
      await redis.sRem(`${P}waitlist:emails`, key);
      await redis.del(`${P}waitlist:meta:${key}`);
      return res.json({ success: true });
    }

    // For a minted order whose address could not be found: the admin reads it from the chain and enters it.
    if (action === 'set-mint-address') {
      const { orderId, mintAddress } = req.body;
      if (!orderId || typeof mintAddress !== 'string' || !ADDRESS.test(mintAddress)) {
        return res.status(400).json({ error: 'orderId and a mint address are required' });
      }
      const order = await loadOrder(redis, P, orderId);
      if (!order) return res.status(404).json({ error: 'Order not found' });
      if (order.status !== 'minted') return res.status(409).json({ error: 'Only a minted order has a mint address' });
      if (await redis.get(reportedKey(P, orderId))) return res.status(409).json({ error: 'OASIS already has this sale' });
      order.mintAddress = mintAddress;
      delete order.saleNeedsMintAddress;
      await redis.set(`${P}order:${orderId}`, JSON.stringify(order));
      return res.json({ success: true, sale: await reportSale({ redis, prefix: P, order }) });
    }

    if (action === 'delete-order') {
      const { orderId, place, confirmUnreported } = req.body;
      if (!orderId) return res.status(400).json({ error: 'orderId required' });
      // An order whose mint outcome is unknown needs place: 'release' or 'keep' (see lib/mint.js).
      const out = await deleteOrder({ redis, prefix: P, orderId, place, confirmUnreported: confirmUnreported === true });
      return res.status(out.status).json(out.body);
    }

    if (action === 'reset-all') {
      await Promise.all([
        redis.set(`${P}mint_count:genesis`, '0'),
        redis.set(`${P}mint_count:core`, '0'),
        redis.set(`${P}mint_count:supporter`, '0'),
      ]);
      const orderKeys = await scanKeys(redis, `${P}order:*`);
      await deleteKeys(redis, orderKeys);
      await deleteKeys(redis, await scanKeys(redis, `${P}lock:*`));
      return res.json({ success: true, message: `Mint counts reset and ${orderKeys.length} orders deleted` });
    }

    // Determine the prefix used for reading data (supports archived: namespace in test mode)
    const VALID_NS = ['test', 'archived'];
    const RP = (TEST_MODE && namespace && VALID_NS.includes(namespace))
      ? `${namespace}:`
      : P;

    const [g, c, s] = await Promise.all([
      redis.get(`${RP}mint_count:genesis`),
      redis.get(`${RP}mint_count:core`),
      redis.get(`${RP}mint_count:supporter`),
    ]);
    const mintCounts = {
      genesis:   parseInt(g || '0'),
      core:      parseInt(c || '0'),
      supporter: parseInt(s || '0'),
    };

    const waitlistEmails = await redis.sMembers(`${RP}waitlist:emails`);

    // Cap mGet to 500 emails to avoid pulling unbounded data into heap
    const EMAIL_CAP = 500;
    const emailsForMeta = waitlistEmails.slice(0, EMAIL_CAP);
    let overrides = {};
    if (emailsForMeta.length > 0) {
      const metaVals = await redis.mGet(emailsForMeta.map(e => `${RP}waitlist:meta:${e}`));
      emailsForMeta.forEach((e, i) => {
        if (metaVals[i]) try { overrides[e] = JSON.parse(metaVals[i]); } catch {}
      });
    }

    // Every order key is read, so no paid order can fall off the list.
    const orderKeys = await scanKeys(redis, `${RP}order:*`);
    const all = await loadOrders(redis, orderKeys);
    all.sort((a, b) => rankOf(a) - rankOf(b) || (b.createdAt || 0) - (a.createdAt || 0));
    const settledCount = all.filter((o) => rankOf(o) < 4).length;
    // An undecided order carries the time from which a retry is allowed (OASIS may still be working until then).
    const orders = all.slice(0, settledCount + OTHER_ORDERS_CAP)
      .map((o) => (UNKNOWN_STATES.has(o.status) ? { ...o, retryAfter: retryNotBefore(o) } : o));

    return res.json({
      testMode: TEST_MODE,
      cluster: solanaCluster(),
      namespace: RP.replace(/:$/, '') || 'live',
      mintCounts,
      limits: MINT_LIMITS,
      waitlist: { count: waitlistEmails.length, emails: emailsForMeta.slice().sort(), overrides, truncated: waitlistEmails.length > EMAIL_CAP },
      orders,
      orderCount: orderKeys.length,
      ordersTruncated: orders.length < all.length,
    });
  }

  // ── Public GET ──

  // Per-email override data is not served publicly; gifts are claimed through /api/gift-order.

  let mintCounts = { genesis: 0, core: 0, supporter: 0 };
  try {
    const [genesis, core, supporter] = await Promise.all([
      redis.get(`${P}mint_count:genesis`),
      redis.get(`${P}mint_count:core`),
      redis.get(`${P}mint_count:supporter`),
    ]);
    mintCounts = {
      genesis:   parseInt(genesis   || '0', 10),
      core:      parseInt(core      || '0', 10),
      supporter: parseInt(supporter || '0', 10),
    };
  } catch (e) {
    console.warn('mint-counts fetch failed:', e.message);
  }

  res.status(200).json({
    testMode: TEST_MODE,
    mintOpen: !SALES_PAUSED && process.env.MINT_OPEN === 'true' && await mintAccountReady(),
    stripePk: TEST_MODE ? process.env.STRIPE_PK_TEST : process.env.STRIPE_PK_LIVE,
    solAddr: process.env.TREASURY_WALLET_SOL,
    oasis: {
      //apiUrl: TEST_MODE ? process.env.OASIS_API_URL_TEST : process.env.OASIS_API_URL_LIVE, // DO NOT expose internal API URL to clients
      imageUrl: process.env.OASIS_IMAGE_URL,
    },
    mintCounts,
    mintLimits: MINT_LIMITS,
  });
}

module.exports = guardRoute(handler);
