const test = require('node:test');
const assert = require('node:assert');
const { createMintAccountCheck, isWizard } = require('../lib/mintAccount');

const env = { OASIS_AVATAR_USERNAME_LIVE: 'mint', OASIS_AVATAR_PASSWORD_LIVE: 'p', OASIS_API_URL_LIVE: 'https://api.test' };
const signedIn = (avatarType) => ({ isError: false, session: { jwtToken: 't' }, result: { avatarType } });

function setup(answer, extra = {}) {
  const { FakeRedis } = require('./helpers');
  const state = { logins: [], answer, redis: new FakeRedis() };
  state.instance = () => createMintAccountCheck({
    env, pollMs: 5, getRedis: async () => state.redis,
    createClient: (baseUrl) => ({ auth: { login: async (c) => { state.logins.push({ baseUrl, ...c }); return typeof state.answer === 'function' ? state.answer() : state.answer; } } }),
    ...extra
  });
  state.ready = state.instance();
  return state;
}

test('a Wizard is recognised in each form OASIS returns, and nothing else is', () => {
  for (const type of ['Wizard', 'wizard', { value: 'Wizard', name: 'Wizard' }, { name: 'Wizard', value: 0 }, { value: 'Wizard' }]) assert.strictEqual(isWizard({ avatarType: type }), true);
  assert.strictEqual(isWizard({ AvatarType: { Name: 'Wizard' } }), true);
  for (const type of ['User', { name: 'User', value: 1 }, 0, null, undefined, '']) assert.strictEqual(isWizard({ avatarType: type }), false);
  assert.strictEqual(isWizard(null), false);
});

test('a Wizard mint account opens the shop: one sign-in for every caller and server, kept for five minutes', async () => {
  const s = setup(() => new Promise((resolve) => setTimeout(() => resolve(signedIn('Wizard')), 20)));
  const other = s.instance();
  assert.deepStrictEqual(await Promise.all([s.ready(), s.ready(), other()]), [true, true, true]);
  assert.strictEqual(await s.instance()(), true);
  assert.deepStrictEqual(s.logins, [{ baseUrl: 'https://api.test', username: 'mint', password: 'p' }]);
  assert.strictEqual(await s.redis.ttl('mint_account_ok'), 300);
  assert.strictEqual(await s.redis.get('mint_account_ok:lock'), null);
});

test('any other answer keeps the shop closed, and is checked again after 30 seconds', async () => {
  const answers = [signedIn('User'), signedIn(undefined), { isError: true }, undefined, { isError: false, result: { avatarType: 'Wizard' } }, () => { throw new Error('down'); }];
  for (const answer of answers) {
    const s = setup(answer);
    assert.strictEqual(await s.ready(), false);
    s.answer = signedIn('Wizard');
    assert.strictEqual(await s.ready(), false);
    assert.strictEqual(await s.redis.ttl('mint_account_ok'), 30);
    await s.redis.del('mint_account_ok'); // the 30 seconds have passed
    assert.strictEqual(await s.ready(), true);
  }
});

test('missing settings, a sign-in that hangs, another server that never answers and no Redis keep the shop closed', async () => {
  assert.strictEqual(await setup(signedIn('Wizard'), { env: {} }).ready(), false);
  assert.strictEqual(await setup(() => new Promise(() => {}), { timeoutMs: 20 }).ready(), false);
  const stuck = setup(signedIn('Wizard'), { timeoutMs: 20 });
  await stuck.redis.set('mint_account_ok:lock', '1');
  assert.strictEqual(await stuck.ready(), false);
  assert.strictEqual(stuck.logins.length, 0);
  assert.strictEqual(await setup(signedIn('Wizard'), { getRedis: async () => { throw new Error('down'); } }).ready(), false);
});

for (const name of ['create-sol-order', 'createPayment', 'gift-order']) {
  test(`${name} takes no order while the mint account cannot mint`, async () => {
    const touched = () => { throw new Error('must not be reached'); };
    const handler = require(`../api/${name}`).createHandler({ mintReady: async () => false, getRedis: touched, createStripe: touched });
    const out = {};
    const res = { setHeader() {}, status(code) { out.status = code; return this; }, json(body) { out.body = body; return this; }, end() { return this; } };
    await handler({ method: 'POST', body: {} }, res);
    assert.strictEqual(out.status, 503);
    assert.match(out.body.error, /not been charged/);
  });
}

test('the page is told minting is open only when the mint account is a Wizard', async () => {
  const { makeWorld, setEnv, call } = require('./harness');
  const saved = { paused: process.env.SALES_PAUSED, open: process.env.MINT_OPEN };
  try {
    setEnv({ SALES_PAUSED: 'false', MINT_OPEN: 'true' });
    for (const [type, open] of [['Wizard', true], ['User', false]]) {
      const world = makeWorld();
      world.mintAccountType = type;
      const config = (rel) => call(world.handler(rel), undefined, { method: 'GET' });
      assert.strictEqual((await config('api/config.js')).body.mintOpen, open, type);
    }
  } finally {
    for (const [key, value] of [['SALES_PAUSED', saved.paused], ['MINT_OPEN', saved.open]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
