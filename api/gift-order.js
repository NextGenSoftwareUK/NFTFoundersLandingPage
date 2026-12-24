const { guardRoute } = require('../lib/testCopy');
const { getRedis } = require('../lib/redisClient');
const { SALES_PAUSED, refuseWhenPaused, refuseWhenCannotMint } = require('../lib/sales');
const { mintAccountReady } = require('../lib/mintAccount');
const { keyPrefix } = require('../lib/serverConfig');
const { claimGift } = require('../lib/gift');
const { sendMail } = require('../lib/mailer');

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).end();
    if (refuseWhenPaused(deps.salesPaused, res)) return;
    if (await refuseWhenCannotMint(deps.mintReady, res)) return;
    try {
      const redis = await (deps.getRedis || getRedis)();
      const out = await claimGift({
        redis, prefix: keyPrefix(env), body: req.body, sendMail: deps.sendMail || sendMail, now: deps.now, wait: deps.wait
      });
      return res.status(out.status).json(out.body);
    } catch (e) {
      console.error('[gift-order]', e.message);
      return res.status(500).json({ error: 'Gift claim failed' });
    }
  };
}

module.exports = guardRoute(createHandler({ salesPaused: SALES_PAUSED, mintReady: mintAccountReady }));
module.exports.createHandler = createHandler;
