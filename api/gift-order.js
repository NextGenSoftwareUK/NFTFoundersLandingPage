const { getRedis } = require('../lib/redisClient');
const { keyPrefix } = require('../lib/serverConfig');
const { safeMessage } = require('../lib/mask');
const { claimGift } = require('../lib/gift');
const { sendMail } = require('../lib/mailer');
const { limitRoute } = require('../lib/rateLimit');

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).end();
    try {
      const redis = await (deps.getRedis || getRedis)();
      const body = req.body || {};
      if (await limitRoute({ redis, prefix: keyPrefix(env), req, res, route: 'giftOrder', who: [typeof body.email === 'string' ? body.email : null, body.wallet], now: deps.now })) return;
      const out = await claimGift({
        redis, prefix: keyPrefix(env), body: req.body, sendMail: deps.sendMail || sendMail, now: deps.now, wait: deps.wait
      });
      return res.status(out.status).json(out.body);
    } catch (e) {
      console.error('[gift-order]', safeMessage(e));
      return res.status(500).json({ error: 'Gift claim failed' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
