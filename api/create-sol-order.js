const { guardRoute } = require('../lib/testCopy');
const crypto = require('crypto');
const { getRedis } = require('../lib/redisClient');
const { SALES_PAUSED, refuseWhenPaused, refuseWhenCannotMint } = require('../lib/sales');
const { mintAccountReady } = require('../lib/mintAccount');
const { keyPrefix } = require('../lib/serverConfig');
const { createSolOrder } = require('../lib/orders');

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  const redisFor = deps.getRedis || getRedis;
  const priceFor = deps.getSolPriceUSD || (() => require('../lib/solPrice').getSolPriceUSD());

  return async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).end();
    if (refuseWhenPaused(deps.salesPaused, res)) return;
    if (await refuseWhenCannotMint(deps.mintReady, res)) return;
    try {
      const redis = await redisFor();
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
      console.error('[create-sol-order]', err.message);
      return res.status(500).json({ error: 'Server error' });
    }
  };
}

module.exports = guardRoute(createHandler({ salesPaused: SALES_PAUSED, mintReady: mintAccountReady }));
module.exports.createHandler = createHandler;
