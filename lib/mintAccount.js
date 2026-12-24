// Whether the account that mints for buyers can mint. OASIS refuses a mint from any account that is not a Wizard, so
// the shop takes no order or payment unless the configured account signs in and is one. Any doubt counts as no.
const { isTestMode } = require('./serverConfig');

const OK_FOR_MS = 5 * 60 * 1000;
const FAILED_FOR_MS = 30 * 1000;
const TIMEOUT_MS = 20 * 1000;

// OASIS returns the type as a name, or as { name } or { value }.
function isWizard(avatar) {
  const type = avatar && (avatar.avatarType ?? avatar.AvatarType);
  const name = type && typeof type === 'object' ? (type.name ?? type.Name ?? type.value ?? type.Value) : type;
  return typeof name === 'string' && name.toLowerCase() === 'wizard';
}

function createMintAccountCheck({ env = process.env, createClient, now = Date.now, timeoutMs = TIMEOUT_MS } = {}) {
  const clientFor = createClient || ((baseUrl) => new (require('@oasisomniverse/web4-api').OASISClient)({ baseUrl }));
  let last = null;
  let running = null;

  async function check() {
    const mode = isTestMode(env) ? 'TEST' : 'LIVE';
    const username = env[`OASIS_AVATAR_USERNAME_${mode}`];
    const password = env[`OASIS_AVATAR_PASSWORD_${mode}`];
    const baseUrl = env[`OASIS_API_URL_${mode}`];
    if (!username || !password || !baseUrl) return 'the mint account is not configured';
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeoutMs); });
    try {
      const res = await Promise.race([clientFor(baseUrl).auth.login({ username, password }), timeout]);
      if (!res || res.isError || !res.session?.jwtToken) return 'the mint account could not sign in';
      return isWizard(res.result) ? null : 'the mint account is not a Wizard';
    } catch {
      return 'the mint account could not be checked';
    } finally {
      clearTimeout(timer);
    }
  }

  // Resolves to true or false, never rejects. The answer is kept for a short time, and concurrent callers share one check.
  return async function mintAccountReady() {
    if (last && now() < last.until) return last.ok;
    if (!running) {
      running = check().then((problem) => {
        if (problem) console.error('[mint-account]', problem);
        last = { ok: !problem, until: now() + (problem ? FAILED_FOR_MS : OK_FOR_MS) };
        return last.ok;
      }).finally(() => { running = null; });
    }
    return running;
  };
}

module.exports = { createMintAccountCheck, isWizard, mintAccountReady: createMintAccountCheck() };
