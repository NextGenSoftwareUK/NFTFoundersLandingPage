const { guardRoute } = require('../lib/testCopy');
const crypto = require('crypto');
const { getRedis } = require('../lib/redisClient');
const { SALES_PAUSED, refuseWhenPaused, refuseWhenCannotMint } = require('../lib/sales');
const { mintAccountReady } = require('../lib/mintAccount');
const { keyPrefix, stripeSecretKey } = require('../lib/serverConfig');
const { createCardOrder } = require('../lib/orders');

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  const redisFor = deps.getRedis || getRedis;
  const stripeFor = deps.createStripe || ((key) => new (require('stripe'))(key));

  return async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });
    if (refuseWhenPaused(deps.salesPaused, res)) return;
    if (await refuseWhenCannotMint(deps.mintReady, res)) return;
    try {
      // The Stripe account is chosen by server configuration; request fields do not select it.
      const stripe = stripeFor(stripeSecretKey(env));
      const redis = await redisFor();
      const out = await createCardOrder({
        redis, stripe, prefix: keyPrefix(env), body: req.body, uuid: deps.uuid || crypto.randomUUID
      });
      return res.status(out.status).json(out.body);
    } catch (err) {
      console.error('[createPayment]', err.message);
      return res.status(500).json({ success: false, error: 'Server error' });
    }
  };
}

module.exports = guardRoute(createHandler({ salesPaused: SALES_PAUSED, mintReady: mintAccountReady }));
module.exports.createHandler = createHandler;
