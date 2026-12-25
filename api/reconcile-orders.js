// Runs every 10 minutes (vercel.json). It takes no input, answers no order data, and runs at most once every 4 minutes.
const { guardRoute } = require('../lib/testCopy');
const { getRedis } = require('../lib/redisClient');
const { keyPrefix, solanaCluster, isTestMode } = require('../lib/serverConfig');
const { reconcileOrders } = require('../lib/reconcile');
const { solConnection, solHistoryConnection, solPublicKey } = require('../lib/verifySolTx');
const { mailOwner } = require('../lib/ownerMail');
const { isScheduler } = require('../lib/cronAuth');
const { reportPendingSales } = require('../lib/saleReport');

const RUN_SECONDS = 240;

function createHandler(deps = {}) {
  const env = deps.env || process.env;
  return async function handler(req, res) {
    if (req.method !== 'GET') return res.status(405).end();
    // Without CRON_SECRET the job stays open: it recovers paid orders and must not stop over a missing setting.
    if (env.CRON_SECRET && !isScheduler(req, env)) return res.status(401).json({ success: false });
    try {
      const redis = await (deps.getRedis || getRedis)();
      const prefix = keyPrefix(env);
      if ((await redis.set(`${prefix}reconcile:lock`, '1', { NX: true, EX: RUN_SECONDS })) !== 'OK') return res.status(200).json({ success: true, skipped: true });
      const out = await reconcileOrders({
        redis, prefix, cluster: solanaCluster(env), testMode: isTestMode(env), verify: deps.verify, now: deps.now, chainBudgetMs: deps.chainBudgetMs,
        connectionFor: deps.connectionFor || solConnection, historyFor: deps.historyFor || solHistoryConnection, toPublicKey: deps.toPublicKey || solPublicKey,
        mailOwner: deps.mailOwner || ((mail) => mailOwner({ ...mail, env }))
      });
      if (out.settled || out.told) console.log('[reconcile] settled:', out.settled, 'owner told:', out.told);
      // Sales that could not be reported when they were minted.
      try {
        await reportPendingSales({
          redis, prefix, env, fetchImpl: deps.fetchImpl, now: deps.now, tell: deps.mailOwner,
          connectionFor: deps.historyFor
        });
      } catch (e) {
        console.warn('[sale] retry failed:', e.message);
      }
      return res.status(200).json({ success: true });
    } catch (e) {
      console.error('[reconcile]', e.message);
      return res.status(500).json({ success: false });
    }
  };
}

module.exports = guardRoute(createHandler());
module.exports.createHandler = createHandler;
