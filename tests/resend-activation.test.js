// Resending the activation link: only for an avatar the shop created, and nothing on the account changes. No live calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, setEnv, call } = require('./harness');

const realFetch = global.fetch;
const real = { log: console.log, warn: console.warn, error: console.error };
const savedEnv = { ...process.env };
test.afterEach(() => {
  global.fetch = realFetch;
  Object.assign(console, real);
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

const BUYER = 'buyer@example.test';

async function setup({ order, avatarId = 'a1' } = {}) {
  setEnv();
  const world = makeWorld();
  if (order) await world.redis.set('order:o1', JSON.stringify({ orderId: 'o1', ...order }));
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    const data = String(url).includes('get-by-email') ? { result: { result: { id: avatarId, username: 'buyer' } } } : { result: { result: { jwtToken: 't' } } };
    return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
  };
  console.log = console.warn = console.error = () => {};
  const handler = world.handler('api/sendEmail.js');
  const ask = (email = BUYER) => call(handler, { action: 'resend-activation', email });
  const mails = () => calls.filter((c) => c.url.includes('resend.com'));
  return { world, handler, ask, calls, mails };
}

const created = { email: 'Buyer@Example.test', avatarCreated: true, avatarId: 'a1' };

for (const [name, order, avatarId] of [
  ['an address with no order', undefined],
  ['an avatar that existed before the order', { ...created, avatarCreated: false }],
  ['another address', { ...created, email: 'other@example.test' }],
  ['a lookup that returns a different avatar', created, 'a2'],
]) {
  test(`resend activation: ${name} gets the same answer and no mail or change`, async () => {
    const { ask, calls, mails } = await setup({ order, avatarId });
    const res = await ask();
    assert.equal(res.code, 200);
    assert.deepEqual(res.body, { success: true });
    assert.equal(mails().length, 0);
    assert.ok(!calls.some((c) => c.url.includes('update-by-id')));
  });
}

test('resend activation emails one link to the buyer, changes no password, and the link works', async () => {
  const { handler, ask, calls, mails } = await setup({ order: created });
  assert.equal((await ask()).code, 200);
  assert.equal((await ask()).code, 200);
  assert.equal(mails().length, 1);
  assert.equal(mails()[0].body.to, BUYER);
  assert.ok(!calls.some((c) => c.url.includes('update-by-id')));
  assert.ok(calls.some((c) => c.url.includes('/api/avatar/get-by-email/')));

  const link = new URL(mails()[0].body.html.match(/href="(https:[^"]*activate\.html[^"]*)"/)[1].replace(/&amp;/g, '&'));
  const res = await call(handler, { action: 'activate', email: BUYER, key: link.searchParams.get('key'), newPassword: 'a-new-password' });
  assert.equal(res.code, 200);
  assert.ok(calls.some((c) => c.url.endsWith('/api/Avatar/update-by-id/a1')));
});
