const crypto = require('crypto');
const { getRedis } = require('../lib/redisClient');
const { keyPrefix, stripeSecretKey } = require('../lib/serverConfig');
const { safeMessage } = require('../lib/mask');
const { createCardOrder } = require('../lib/orders');
const { limitRoute } = require('../lib/rateLimit');

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  const redisFor = deps.getRedis || getRedis;
  const stripeFor = deps.createStripe || ((key) => new (require('stripe'))(key));

  return async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });
    try {
      // The Stripe account is chosen by server configuration; request fields do not select it.
      const redis = await redisFor();
      const body = req.body || {};
      // Every call creates a live PaymentIntent, so each caller address, email and wallet has a limit.
      if (await limitRoute({ redis, prefix: keyPrefix(env), req, res, route: 'createPayment', who: [body.email, body.wallet], now: deps.now })) return;
      const stripe = stripeFor(stripeSecretKey(env));
      const out = await createCardOrder({
        redis, stripe, prefix: keyPrefix(env), body: req.body, uuid: deps.uuid || crypto.randomUUID
      });
      return res.status(out.status).json(out.body);
    } catch (err) {
      console.error('[createPayment]', safeMessage(err));
      return res.status(500).json({ success: false, error: 'Server error' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
