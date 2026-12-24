const test = require('node:test');
const assert = require('node:assert');
const { createMintAccountCheck, isWizard } = require('../lib/mintAccount');

const env = { OASIS_AVATAR_USERNAME_LIVE: 'mint', OASIS_AVATAR_PASSWORD_LIVE: 'p', OASIS_API_URL_LIVE: 'https://api.test' };
const signedIn = (avatarType) => ({ isError: false, session: { jwtToken: 't' }, result: { avatarType } });

function setup(answer, extra = {}) {
  const state = { logins: [], time: 0, answer };
  state.ready = createMintAccountCheck({
    env, now: () => state.time,
    createClient: (baseUrl) => ({ auth: { login: async (c) => { state.logins.push({ baseUrl, ...c }); return typeof state.answer === 'function' ? state.answer() : state.answer; } } }),
    ...extra
  });
  return state;
}

test('a Wizard is recognised in each form OASIS returns, and nothing else is', () => {
  for (const type of ['Wizard', 'wizard', { name: 'Wizard', value: 0 }, { value: 'Wizard' }]) assert.strictEqual(isWizard({ avatarType: type }), true);
  assert.strictEqual(isWizard({ AvatarType: { Name: 'Wizard' } }), true);
  for (const type of ['User', { name: 'User', value: 1 }, 0, null, undefined, '']) assert.strictEqual(isWizard({ avatarType: type }), false);
  assert.strictEqual(isWizard(null), false);
});

test('a Wizard mint account opens the shop, and the answer is shared and kept for five minutes', async () => {
  const s = setup(signedIn('Wizard'));
  assert.deepStrictEqual(await Promise.all([s.ready(), s.ready()]), [true, true]);
  s.time = 299999;
  assert.strictEqual(await s.ready(), true);
  assert.deepStrictEqual(s.logins, [{ baseUrl: 'https://api.test', username: 'mint', password: 'p' }]);
  s.time = 300000;
  await s.ready();
  assert.strictEqual(s.logins.length, 2);
});

test('any other answer keeps the shop closed, and is checked again after 30 seconds', async () => {
  const answers = [signedIn('User'), signedIn(undefined), { isError: true }, undefined, { isError: false, result: { avatarType: 'Wizard' } }, () => { throw new Error('down'); }];
  for (const answer of answers) {
    const s = setup(answer);
    assert.strictEqual(await s.ready(), false);
    s.answer = signedIn('Wizard');
    assert.strictEqual(await s.ready(), false);
    s.time = 30000;
    assert.strictEqual(await s.ready(), true);
  }
});

test('missing settings and a sign-in that hangs keep the shop closed', async () => {
  assert.strictEqual(await setup(signedIn('Wizard'), { env: {} }).ready(), false);
  assert.strictEqual(await setup(() => new Promise(() => {}), { timeoutMs: 20 }).ready(), false);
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
