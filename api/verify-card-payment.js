const { getRedis } = require('../lib/redisClient');
const { keyPrefix, stripeSecretKey } = require('../lib/serverConfig');
const { safeMessage } = require('../lib/mask');
const { verifyCardPayment } = require('../lib/payments');
const { limitRoute } = require('../lib/rateLimit');

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  const redisFor = deps.getRedis || getRedis;
  const stripeFor = deps.createStripe || ((key) => new (require('stripe'))(key));

  return async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).end();
    try {
      const { paymentIntentId, orderId } = req.body || {};
      const redis = await redisFor();
      if (await limitRoute({ redis, prefix: keyPrefix(env), req, res, route: 'verifyCard', who: [orderId], now: deps.now })) return;
      const stripe = stripeFor(stripeSecretKey(env));
      const out = await verifyCardPayment({ redis, stripe, prefix: keyPrefix(env), paymentIntentId, orderId });
      return res.status(out.status).json(out.body);
    } catch (e) {
      console.error('[verify-card-payment]', safeMessage(e));
      return res.status(500).json({ success: false, error: 'Verification failed' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
