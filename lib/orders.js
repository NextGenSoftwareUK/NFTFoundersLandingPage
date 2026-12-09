// Order creation. Prices, amounts and recipients are fixed here, on the server.
const { TIER_PRICES_USD } = require('./tiers');

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// The local part may hold any printable character except markup characters and quotes;
// an apostrophe is common there (o'neil@...). The domain keeps the stricter set.
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"']{1,255}$/;
// A SOL order's amount is a quote for this long: only a payment made on chain inside the window settles it.
const SOL_PAYMENT_WINDOW_MS = 15 * 60 * 1000;
// A SOL payment sent near the end of its window may be checked later (finality, a retry, an RPC failure),
// so the unpaid order is kept for a day; settling stores it without expiry.
const SOL_ORDER_TTL_SECONDS = 24 * 60 * 60;
// A card order is bound to its PaymentIntent from creation, and the intent can still succeed after 15
// minutes. Keep the order for a day so a late payment settles it; settling stores it without expiry.
const CARD_ORDER_TTL_SECONDS = 24 * 60 * 60;

const isSolanaAddress = (v) => typeof v === 'string' && BASE58_ADDRESS.test(v);

async function overridePriceUSD(redis, prefix, email, tier) {
  if (!email) return null;
  try {
    const raw = await redis.get(`${prefix}waitlist:meta:${email.toLowerCase().trim()}`);
    if (!raw) return null;
    const meta = JSON.parse(raw);
    if (meta.expiresAt && meta.expiresAt < Date.now()) return null;
    const op = meta[`${tier}Price`];
    return op !== null && op !== undefined && op > 0 ? op : null;
  } catch (e) {
    console.warn('[override-lookup]', e.message);
    return null;
  }
}

async function createCardOrder({ redis, stripe, prefix, body, uuid, now = Date.now }) {
  const { tier, name, email, wallet } = body || {};
  const listPrice = TIER_PRICES_USD[tier];
  if (!listPrice) return { status: 400, body: { success: false, error: 'Invalid tier' } };
  // The NFT is sent to this wallet after payment, so it is required before any payment is taken.
  if (!isSolanaAddress(wallet)) return { status: 400, body: { success: false, error: 'A valid wallet is required' } };
  if (email && !EMAIL.test(email)) return { status: 400, body: { success: false, error: 'Invalid email' } };

  const priceUSD = (await overridePriceUSD(redis, prefix, email, tier)) ?? listPrice;
  const amountCents = Math.round(priceUSD * 100);
  const orderId = uuid();

  const paymentIntent = await stripe.paymentIntents.create({
    amount: amountCents,
    currency: 'usd',
    automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    receipt_email: email || undefined,
    description: `OASIS ${tier} NFT Mint`,
    metadata: { orderId, tier, email: email || '', name: String(name || '').slice(0, 100) }
  });

  const order = {
    type: 'card',
    orderId,
    wallet,
    email: email || null,
    tier,
    priceUSD,
    amountCents,
    currency: 'usd',
    paymentIntentId: paymentIntent.id,
    priceSOL: null,
    solPriceUSD: null,
    status: 'pending',
    used: false,
    createdAt: now()
  };
  await redis.set(`${prefix}order:${orderId}`, JSON.stringify(order), { EX: CARD_ORDER_TTL_SECONDS });

  return {
    status: 200,
    body: { success: true, clientSecret: paymentIntent.client_secret, paymentIntentId: paymentIntent.id, orderId }
  };
}

async function createSolOrder({ redis, prefix, body, treasury, getSolPriceUSD, uuid, now = Date.now }) {
  const { wallet, tier, email } = body || {};
  if (!wallet || tier === undefined) return { status: 400, body: { error: 'Missing wallet or tier' } };
  if (!isSolanaAddress(wallet)) return { status: 400, body: { error: 'Invalid wallet' } };
  const listPrice = TIER_PRICES_USD[tier];
  if (!listPrice) return { status: 400, body: { error: 'Invalid tier' } };
  if (email && !EMAIL.test(email)) return { status: 400, body: { error: 'Invalid email' } };
  if (!isSolanaAddress(treasury)) return { status: 500, body: { error: 'Treasury wallet is not configured' } };

  const priceUSD = (await overridePriceUSD(redis, prefix, email, tier)) ?? listPrice;
  const solPriceUSD = await getSolPriceUSD();
  if (!solPriceUSD) return { status: 500, body: { error: 'Unable to fetch SOL price' } };

  const priceSOL = Number((priceUSD / solPriceUSD).toFixed(4));
  const lamports = Math.round(priceSOL * 1e9);
  if (!Number.isSafeInteger(lamports) || lamports <= 0) return { status: 400, body: { error: 'Invalid price' } };
  const orderId = uuid();

  const order = {
    type: 'sol',
    orderId,
    wallet,
    email: email || null,
    tier,
    priceUSD,
    priceSOL,
    lamports,
    treasury,
    solPriceUSD,
    status: 'pending',
    used: false,
    createdAt: now()
  };
  await redis.set(`${prefix}order:${orderId}`, JSON.stringify(order), { EX: SOL_ORDER_TTL_SECONDS });

  return { status: 200, body: { orderId, priceUSD, priceSOL, lamports } };
}

module.exports = { EMAIL, SOL_PAYMENT_WINDOW_MS, isSolanaAddress, createCardOrder, createSolOrder };
