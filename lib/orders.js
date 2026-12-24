// Order creation. Prices, amounts and recipients are fixed here, on the server.
const { TIERS, TIER_PRICES_USD } = require('./tiers');
const { discountPrice, checkCode, BAD_CODE } = require('./emailCode');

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

// Checked before any payment. The place itself is taken when the order is minted.
const SOLD_OUT = 'This tier is sold out';
const soldOut = async (redis, prefix, tier) => parseInt((await redis.get(`${prefix}mint_count:${tier}`)) || '0', 10) >= TIERS[tier].cap;

const isSolanaAddress = (v) => typeof v === 'string' && BASE58_ADDRESS.test(v);

// The price for an order. The list price applies unless the order carries the code emailed to its address:
// a discount is a price the buyer has proved they hold, never something looked up from the email alone.
// A code is checked the same way for every address, so a refusal does not reveal whether a discount exists.
async function resolvePriceUSD({ redis, prefix, email, tier, listPrice, code, now }) {
  if (code === undefined || code === null || code === '') return { priceUSD: listPrice };
  if (typeof email !== 'string' || !email) return { refusal: BAD_CODE };
  const mail = email.toLowerCase().trim();
  const eligible = async () => (await discountPrice(redis, prefix, mail, tier, now)) !== null;
  const checked = await checkCode({ redis, prefix, kind: 'discount', mail, tier, code, eligible });
  if (!checked.ok) return { refusal: checked.result };
  // Deleting the code is the single-use step: only one order gets it.
  if ((await redis.del(checked.key)) !== 1) return { refusal: BAD_CODE };
  return { priceUSD: await discountPrice(redis, prefix, mail, tier, now) };
}

async function createCardOrder({ redis, stripe, prefix, body, uuid, now = Date.now }) {
  const { tier, name, email, wallet, code } = body || {};
  const listPrice = TIER_PRICES_USD[tier];
  if (!listPrice) return { status: 400, body: { success: false, error: 'Invalid tier' } };
  // The NFT is sent to this wallet after payment, so it is required before any payment is taken.
  if (!isSolanaAddress(wallet)) return { status: 400, body: { success: false, error: 'A valid wallet is required' } };
  // The NFT goes to the OASIS avatar of this email, so it too is required before payment.
  if (typeof email !== 'string' || !EMAIL.test(email)) return { status: 400, body: { success: false, error: 'A valid email is required' } };
  if (await soldOut(redis, prefix, tier)) return { status: 409, body: { success: false, error: SOLD_OUT } };

  const priced = await resolvePriceUSD({ redis, prefix, email, tier, listPrice, code, now });
  if (priced.refusal) return { status: priced.refusal.status, body: { success: false, error: priced.refusal.body.error } };
  const { priceUSD } = priced;
  const amountCents = Math.round(priceUSD * 100);
  const orderId = uuid();

  const paymentIntent = await stripe.paymentIntents.create({
    amount: amountCents,
    currency: 'usd',
    automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    receipt_email: email || undefined,
    description: `OASIS ${tier} NFT Mint`,
    metadata: { orderId, tier, wallet, email: email || '', name: String(name || '').slice(0, 100) }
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
  const { wallet, tier, email, code } = body || {};
  if (!wallet || tier === undefined) return { status: 400, body: { error: 'Missing wallet or tier' } };
  if (!isSolanaAddress(wallet)) return { status: 400, body: { error: 'Invalid wallet' } };
  const listPrice = TIER_PRICES_USD[tier];
  if (!listPrice) return { status: 400, body: { error: 'Invalid tier' } };
  if (typeof email !== 'string' || !EMAIL.test(email)) return { status: 400, body: { error: 'A valid email is required' } };
  if (await soldOut(redis, prefix, tier)) return { status: 409, body: { error: SOLD_OUT } };
  if (!isSolanaAddress(treasury)) return { status: 500, body: { error: 'Treasury wallet is not configured' } };

  // The SOL rate comes first: a discount code is single use, so it is consumed only by an order that is created.
  const solPriceUSD = await getSolPriceUSD();
  if (!solPriceUSD) return { status: 500, body: { error: 'Unable to fetch SOL price' } };
  const priced = await resolvePriceUSD({ redis, prefix, email, tier, listPrice, code, now });
  if (priced.refusal) return { status: priced.refusal.status, body: { error: priced.refusal.body.error } };
  const { priceUSD } = priced;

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
