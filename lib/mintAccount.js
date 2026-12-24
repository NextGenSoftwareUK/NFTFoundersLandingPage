// Whether the account that mints for buyers can mint. OASIS refuses a mint from any account that is not a Wizard, so
// the shop takes no order or payment unless the configured account signs in and is one. Any doubt counts as no.
const { isTestMode, keyPrefix } = require('./serverConfig');

const OK_FOR_SECONDS = 300;
const FAILED_FOR_SECONDS = 30;
const TIMEOUT_MS = 12 * 1000;
const LOCK_SECONDS = 15;

// OASIS returns the type as a name, or as { name } or { value }.
function isWizard(avatar) {
  const type = avatar && (avatar.avatarType ?? avatar.AvatarType);
  const name = type && typeof type === 'object' ? (type.name ?? type.Name ?? type.value ?? type.Value) : type;
  return typeof name === 'string' && name.toLowerCase() === 'wizard';
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createMintAccountCheck({ env = process.env, createClient, getRedis, timeoutMs = TIMEOUT_MS, pollMs = 500 } = {}) {
  const clientFor = createClient || ((baseUrl) => new (require('@oasisomniverse/web4-api').OASISClient)({ baseUrl }));
  const redisFor = getRedis || (() => require('./redisClient').getRedis());
  let running = null;

  async function signIn() {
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

  // The answer is kept in Redis for every server instance, and one instance signs in at a time.
  async function answer() {
    const redis = await redisFor();
    const key = `${keyPrefix(env)}mint_account_ok`;
    const lockKey = `${key}:lock`;
    const known = await redis.get(key);
    if (known) return known === '1';
    if ((await redis.set(lockKey, '1', { NX: true, EX: LOCK_SECONDS })) !== 'OK') {
      for (let waited = 0; waited < timeoutMs; waited += pollMs) {
        await pause(pollMs);
        const other = await redis.get(key);
        if (other) return other === '1';
      }
      return false;
    }
    const problem = await signIn();
    if (problem) console.error('[mint-account]', problem);
    await redis.set(key, problem ? '0' : '1', { EX: problem ? FAILED_FOR_SECONDS : OK_FOR_SECONDS });
    await redis.del(lockKey);
    return !problem;
  }

  // Resolves to true or false, never rejects. Without Redis no order can be stored, so the shop is closed.
  return function mintAccountReady() {
    if (!running) {
      running = answer()
        .catch((e) => { console.error('[mint-account]', e.message); return false; })
        .finally(() => { running = null; });
    }
    return running;
  };
}

module.exports = { createMintAccountCheck, isWizard, mintAccountReady: createMintAccountCheck() };
