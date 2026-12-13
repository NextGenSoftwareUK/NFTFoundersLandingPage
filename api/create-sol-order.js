const crypto = require('crypto');
const { getRedis } = require('../lib/redisClient');
const { keyPrefix } = require('../lib/serverConfig');
const { safeMessage } = require('../lib/mask');
const { createSolOrder } = require('../lib/orders');
const { limitRoute } = require('../lib/rateLimit');

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  const redisFor = deps.getRedis || getRedis;
  const priceFor = deps.getSolPriceUSD || (() => require('../lib/solPrice').getSolPriceUSD());

  return async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).end();
    try {
      const redis = await redisFor();
      const body = req.body || {};
      if (await limitRoute({ redis, prefix: keyPrefix(env), req, res, route: 'createSolOrder', who: [body.email, body.wallet], now: deps.now })) return;
      const out = await createSolOrder({
        redis,
        prefix: keyPrefix(env),
        body: req.body,
        treasury: env.TREASURY_WALLET_SOL,
        getSolPriceUSD: priceFor,
        uuid: deps.uuid || crypto.randomUUID
      });
      return res.status(out.status).json(out.body);
    } catch (err) {
      console.error('[create-sol-order]', safeMessage(err));
      return res.status(500).json({ error: 'Server error' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
