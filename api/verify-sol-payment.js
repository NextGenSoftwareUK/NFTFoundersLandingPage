const { getRedis } = require('../lib/redisClient');
const { keyPrefix, solanaCluster } = require('../lib/serverConfig');
const { safeMessage } = require('../lib/mask');
const { verifySolOrderPayment } = require('../lib/payments');
const { limitRoute } = require('../lib/rateLimit');

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  const redisFor = deps.getRedis || getRedis;

  return async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).end();
    try {
      const { signature, orderId } = req.body || {};
      // The network is chosen by server configuration; request fields do not select it.
      const cluster = solanaCluster(env);
      const redis = await redisFor();
      if (await limitRoute({ redis, prefix: keyPrefix(env), req, res, route: 'verifySol', who: [orderId], now: deps.now })) return;
      const out = await verifySolOrderPayment({
        redis, connection: deps.connection || null, prefix: keyPrefix(env), cluster, signature, orderId, verify: deps.verify || undefined
      });
      return res.status(out.status).json(out.body);
    } catch (e) {
      console.error('[verify-sol-payment]', safeMessage(e));
      return res.status(500).json({ success: false, error: 'Verification failed' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
