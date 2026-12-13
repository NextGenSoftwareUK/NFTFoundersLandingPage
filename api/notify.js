const { getRedis } = require('../lib/redisClient');
const { escapeHtml } = require('../lib/escapeHtml');
const { issueCode, checkCode, BAD_CODE } = require('../lib/emailCode');
const { limitRoute } = require('../lib/rateLimit');
const { EMAIL } = require('../lib/orders');
const { sendMail } = require('../lib/mailer');
const { keyPrefix } = require('../lib/serverConfig');
const { safeMessage } = require('../lib/mask');

const TIER_LABELS = { genesis: '⚡ Genesis NFT', core: '🔵 Core NFT', supporter: '🟢 Supporter NFT' };
// One code slot for the list, whatever tier the visitor was looking at.
const LIST = 'list';

// Waitlist sign-up in two steps. Without a code, a code is emailed to the address. With the code, the address
// is added to the waitlist (which also gives the early-bird attribute at mint) and the owner is told.
// deps.now() and deps.wait(ms) are the clock and the pause for the code answer time (replaced in tests).
function createHandler(deps = {}) {
  const env = deps.env || process.env;
  const redisFor = deps.getRedis || getRedis;
  const mail = deps.sendMail || sendMail;

  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { email, tier, code } = req.body || {};
    if (typeof email !== 'string' || !EMAIL.test(email) || email.length > 254) return res.status(400).json({ error: 'Invalid email' });
    const address = email.toLowerCase().trim();
    const tierLabel = TIER_LABELS[tier] || String(tier || 'Unknown').slice(0, 40);
    const prefix = keyPrefix(env);

    try {
      const redis = await redisFor();
      if (await limitRoute({ redis, prefix, req, res, route: 'waitlist', who: [address], now: deps.now })) return;

      const eligible = async () => true;
      if (code === undefined || code === null || code === '') {
        const out = await issueCode({
          redis, prefix, kind: 'waitlist', mail: address, tier: LIST, eligible, sendMail: mail, now: deps.now, wait: deps.wait,
          subject: 'Confirm your place on the OASIS Founders waitlist',
          intro: 'Your confirmation code is'
        });
        return res.status(out.status).json(out.body);
      }

      const checked = await checkCode({ redis, prefix, kind: 'waitlist', mail: address, tier: LIST, code, eligible });
      if (!checked.ok) return res.status(checked.result.status).json(checked.result.body);
      // Deleting the code is the single-use step.
      if ((await redis.del(checked.key)) !== 1) return res.status(BAD_CODE.status).json(BAD_CODE.body);

      const alreadyListed = await redis.sIsMember(`${prefix}waitlist:emails`, address);
      await redis.sAdd(`${prefix}waitlist:emails`, address);

      const notifyTo = (env.OWNER_NOTIFICATION_EMAIL || '').split(',').map((e) => e.trim()).filter(Boolean);
      if (!alreadyListed && notifyTo.length) {
        try {
          await mail({
            to: notifyTo,
            subject: `🌌 NFT Waitlist Sign-up (${tierLabel})`.replace(/\s+/g, ' '),
            html: `
          <div style="background:#01040f;color:#e0e0e0;font-family:sans-serif;padding:40px;max-width:520px;margin:0 auto;border-radius:16px;border:1px solid #00e5ff22">
            <h2 style="color:#00e5ff;margin:0 0 16px">New NFT Waitlist Registration</h2>
            <p style="margin:0 0 8px;font-size:16px">Someone confirmed their address to be notified when OASIS Founder NFT minting opens:</p>
            <p style="background:#0a0f2a;border-radius:8px;padding:14px 18px;font-size:18px;color:#f0a500;margin:16px 0"><strong>${escapeHtml(address)}</strong></p>
            <p style="margin:0 0 8px;font-size:15px">NFT they tried to mint: <strong style="color:#00e5ff">${escapeHtml(tierLabel)}</strong></p>
            <hr style="border:none;border-top:1px solid #ffffff11;margin:24px 0">
            <p style="color:#444;font-size:11px;margin:0">OASIS · Founder Access Program · founders.oasisomniverse.one</p>
          </div>
        `
          });
        } catch (e) {
          console.warn('[notify] owner notice not sent:', safeMessage(e));
        }
      }
      return res.status(200).json({ success: true });
    } catch (e) {
      console.error('[notify]', safeMessage(e));
      return res.status(500).json({ error: 'Failed to register' });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
