// Sign-up and owner-mail logs never include an address.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, setEnv, call } = require('./harness');
const { mailOwner } = require('../lib/ownerMail');

const realFetch = global.fetch;
const real = { log: console.log, warn: console.warn, error: console.error };
const savedEnv = { ...process.env };
test.afterEach(() => {
  global.fetch = realFetch;
  Object.assign(console, real);
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

const EMAIL = 'buyer@example.test';
const OWNER = 'owner@example.test';
const capture = () => {
  const logs = [];
  console.log = console.warn = console.error = (...args) => logs.push(args.join(' '));
  return logs;
};

for (const ok of [true, false]) {
  test(`a waitlist sign-up logs no address when the mail service ${ok ? 'accepts' : 'refuses'} it`, async () => {
    setEnv();
    process.env.OWNER_NOTIFICATION_EMAIL = OWNER;
    const world = makeWorld();
    world.redis.sAdd = async () => 1;
    global.fetch = async () => ({ ok, status: ok ? 200 : 422, text: async () => `cannot deliver ${EMAIL} ${OWNER}` });
    const logs = capture();
    const res = await call(world.handler('api/notify.js'), { email: EMAIL, tier: 'core' });
    assert.equal(res.code, ok ? 200 : 500);
    const all = logs.join('\n');
    assert.match(all, /sending to 1 recipient/);
    assert.ok(!all.includes(EMAIL) && !all.includes(OWNER), all);
  });
}

test('an unsent owner message logs no address from its subject', async () => {
  const logs = capture();
  await mailOwner({ subject: `New order (${EMAIL})`, html: '', env: {} });
  assert.ok(!logs.join('\n').includes(EMAIL));
});
