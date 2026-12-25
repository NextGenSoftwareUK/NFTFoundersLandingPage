// Vercel "preview" and "development" deployments are copies of the shop. A copy handles requests only when it is
// set up entirely for testing; otherwise every route that takes orders, settles payments, mints, sends mail or
// changes stored data answers that sales are off. Deployments Vercel calls "production" (the live shop and the
// dev shop project) and runs outside Vercel are not affected.
const MESSAGE = 'This is a test copy of the shop; sales are off here';
const LIVE_API_HOST = 'api.web4.oasisomniverse.one';

const isCopy = (env = process.env) => env.VERCEL_ENV === 'preview' || env.VERCEL_ENV === 'development';

const unsetOrStarts = (value, ...starts) => !value || starts.some((s) => value.startsWith(s));

// The test API address must be set, and must not be the live one. An address that cannot be read counts as live.
function isTestApi(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '') !== LIVE_API_HOST;
  } catch {
    return false;
  }
}

function isTestSetup(env = process.env) {
  return env.TEST_MODE === 'true'
    && (!env.SOLANA_CLUSTER || env.SOLANA_CLUSTER === 'devnet')
    && unsetOrStarts(env.STRIPE_SECRET_KEY_TEST, 'sk_test_', 'rk_test_')
    && unsetOrStarts(env.STRIPE_PK_TEST, 'pk_test_')
    && isTestApi(env.OASIS_API_URL_TEST);
}

const salesOffHere = (env = process.env) => isCopy(env) && !isTestSetup(env);

// Wraps a route. Settings such as handler.config and handler.createHandler are kept.
function guardRoute(handler) {
  const guarded = function (req, res) {
    if (salesOffHere()) {
      res.setHeader?.('Cache-Control', 'no-store');
      return res.status(503).json({ success: false, error: MESSAGE, salesPaused: true });
    }
    return handler(req, res);
  };
  return Object.assign(guarded, handler);
}

// A copy never emails the address on an order: every message goes to TEST_EMAIL_TO, or is not sent at all.
// All sends to the mail service go through this; outside a copy it is a plain fetch.
async function mailFetch(url, init, env = process.env) {
  if (!isCopy(env)) return fetch(url, init);
  if (!env.TEST_EMAIL_TO) {
    console.log('[test copy] email skipped: TEST_EMAIL_TO is not set');
    return { ok: true, status: 200, json: async () => ({ skipped: true }), text: async () => '' };
  }
  const { cc, bcc, ...mail } = JSON.parse(init.body);
  const subject = String(mail.subject || '');
  const body = JSON.stringify({ ...mail, to: env.TEST_EMAIL_TO, subject: subject.startsWith('[TEST]') ? subject : `[TEST] ${subject}` });
  return fetch(url, { ...init, body });
}

module.exports = { MESSAGE, isCopy, isTestSetup, salesOffHere, guardRoute, mailFetch };
