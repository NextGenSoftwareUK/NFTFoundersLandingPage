const { getRedis } = require('../lib/redisClient');
const { keyPrefix, stripeSecretKey, stripeWebhookSecret } = require('../lib/serverConfig');
const { settleCardPayment } = require('../lib/payments');

async function readRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  const redisFor = deps.getRedis || getRedis;
  const stripeFor = deps.createStripe || ((key) => new (require('stripe'))(key));

  async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).end();

    let secret;
    try { secret = stripeWebhookSecret(env); } catch {
      return res.status(500).json({ error: 'Webhook is not configured' });
    }

    let event;
    try {
      const stripe = stripeFor(stripeSecretKey(env));
      const raw = await readRawBody(req);
      event = stripe.webhooks.constructEvent(raw, req.headers['stripe-signature'], secret);
    } catch {
      return res.status(400).json({ error: 'Invalid signature' });
    }

    if (event.type !== 'payment_intent.succeeded') return res.status(200).json({ received: true });

    try {
      const paymentIntent = event.data.object;
      const redis = await redisFor();
      const out = await settleCardPayment({
        redis, prefix: keyPrefix(env), paymentIntent, orderId: paymentIntent.metadata && paymentIntent.metadata.orderId
      });
      if (out.status >= 400) console.warn('[stripe-webhook] not settled:', paymentIntent.id, out.body.error);
      return res.status(200).json({ received: true, settled: out.body.success === true });
    } catch (e) {
      console.error('[stripe-webhook]', e.message);
      return res.status(500).json({ error: 'Processing failed' });
    }
  }
  handler.config = { api: { bodyParser: false } };
  return handler;
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
