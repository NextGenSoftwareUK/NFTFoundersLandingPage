const { guardRoute } = require('../lib/testCopy');
const { getRedis } = require('../lib/redisClient');
const { keyPrefix, stripeSecretKey } = require('../lib/serverConfig');
const { verifyCardPayment } = require('../lib/payments');

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  const redisFor = deps.getRedis || getRedis;
  const stripeFor = deps.createStripe || ((key) => new (require('stripe'))(key));

  return async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).end();
    try {
      const { paymentIntentId, orderId } = req.body || {};
      const stripe = stripeFor(stripeSecretKey(env));
      const redis = await redisFor();
      const out = await verifyCardPayment({ redis, stripe, prefix: keyPrefix(env), paymentIntentId, orderId });
      return res.status(out.status).json(out.body);
    } catch (e) {
      console.error('[verify-card-payment]', e.message);
      return res.status(500).json({ success: false, error: 'Verification failed' });
    }
  };
}

module.exports = guardRoute(createHandler());
module.exports.createHandler = createHandler;
