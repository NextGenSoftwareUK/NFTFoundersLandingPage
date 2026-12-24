// Loads real api handlers with their dependencies replaced by test doubles.
// APP_ROOT selects the tree under test (default: this repository).
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const H = require('./helpers');

const ROOT = process.env.APP_ROOT || path.join(__dirname, '..');

function transform(src) {
  return src
    .replace(/^import\s+(\{[^}]*\})\s+from\s+['"]([^'"]+)['"];?/gm, "const $1 = require('$2');")
    .replace(/^import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?/gm, "const $1 = require('$2');")
    .replace(/^export default (async )?function handler/m, 'module.exports = $1function handler');
}

function load(rel, stubs, cache = new Map()) {
  const file = path.resolve(ROOT, rel);
  if (cache.has(file)) return cache.get(file).exports;
  const mod = new Module(file);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  cache.set(file, mod);
  mod.require = (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    if (id.startsWith('.')) {
      let target = path.resolve(path.dirname(file), id);
      if (!fs.existsSync(target)) target += '.js';
      return load(path.relative(ROOT, target), stubs, cache);
    }
    return require(id);
  };
  mod._compile(transform(fs.readFileSync(file, 'utf8')), file);
  return mod.exports;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// buyerAvatarId: the avatar the platform lookup finds for any order email (null: none is found and registration is
// refused, so no buyer avatar can be resolved).
function makeWorld({ failMints = 0, failStatus, throwMints = 0, failLogin = false, buyerAvatarId = 'av-buyer' } = {}) {
  const redis = new H.FakeRedis();
  const world = { redis, mints: [], mails: [], links: [], calls: [], failMints, failStatus, throwMints, failLogin, buyerAvatarId };
  class OASISClient {
    constructor() {
      // The SDK's raw request: world.linkAnswer replaces the answer of the wallet link, world.links records each link.
      this.http = {
        request: async (verb, path, opts = {}) => {
          world.calls.push('link');
          world.links.push({ verb, path, body: JSON.parse(JSON.stringify(opts.body || null)), token: opts.token });
          return world.linkAnswer || { isError: false, result: { walletId: 'w1' }, statusCode: 200 };
        }
      };
      this.auth = { login: async () => (world.failLogin ? { isError: true, message: 'login failed' } : { isError: false, session: { jwtToken: 't', avatarId: 'platform' } }) };
      this.avatar = {
        getByEmail: async () => (world.buyerAvatarId ? { isError: false, result: { avatarId: world.buyerAvatarId } } : { statusCode: 404 }),
        register: async () => ({ isError: true, message: 'registration disabled in tests' }),
        verifyEmail: async () => ({ isError: false })
      };
      this.nft = {
        mintNftAsync: async (payload) => {
          world.calls.push('mint');
          world.mints.push(JSON.parse(JSON.stringify(payload)));
          await sleep(10);
          if (world.throwMints > 0) { world.throwMints--; throw new Error('network timeout'); }
          if (world.failMints > 0) { world.failMints--; return { isError: true, message: 'mint failed', statusCode: world.failStatus, raw: world.failRaw }; }
          return { isError: false, result: { web3NFTs: [{ mintTransactionHash: `tx${world.mints.length}` }] }, raw: {} };
        }
      };
    }
  }
  world.stubs = { redis: { createClient: () => redis }, '@oasisomniverse/web4-api': { OASISClient } };
  world.fetch = async (url, init) => {
    world.mails.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, text: async () => '' };
  };
  world.handler = (rel) => load(rel, world.stubs);
  return world;
}

function setEnv(extra = {}) {
  Object.assign(process.env, {
    REDIS_URL: 'redis://fake', OASIS_API_URL_LIVE: 'https://oasis.invalid', OASIS_AVATAR_USERNAME_LIVE: 'user',
    OASIS_AVATAR_PASSWORD_LIVE: 'pass', OASIS_AVATAR_ID_LIVE: 'platform', EMAIL_FROM: 'noreply@example.invalid',
    RESEND_API_KEY: 'fake', ...extra
  });
  delete process.env.TEST_MODE;
  if (!('EMAIL_QUEUE_SECRET' in extra)) delete process.env.EMAIL_QUEUE_SECRET;
  delete process.env.OWNER_NOTIFICATION_EMAIL;
}

async function call(handler, body, { method = 'POST', query = {}, headers = {} } = {}) {
  const res = H.fakeRes();
  await handler({ method, body, query, headers }, res);
  return res;
}

module.exports = { makeWorld, setEnv, call, sleep };
