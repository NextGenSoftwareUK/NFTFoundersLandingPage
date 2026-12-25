// Resending the activation link: only for an avatar the shop created, and nothing on the account changes. No live calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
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

test('resend activation: a stored order with only an activation key gets one link', async () => {
  const { ask, mails } = await setup({ order: { email: BUYER, avatarActivationKey: 'k' } });
  await ask();
  await ask();
  assert.equal(mails().length, 1);
});

// A paid order goes through the mint, then the buyer asks for a new link.
async function paid() {
  setEnv({ ADMIN_PASSWORD: 'admin-value' });
  const world = makeWorld();
  Object.assign(world, { noAvatar: true, canRegister: true });
  await world.redis.set('order:o1', JSON.stringify({ orderId: 'o1', type: 'card', tier: 'supporter', status: 'paid', used: false, wallet: H.BUYER, priceUSD: 149, email: BUYER, createdAt: Date.now() }));
  const mails = [];
  global.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (String(url).includes('resend.com')) mails.push(body);
    const data = String(url).includes('get-by-email') ? { result: { result: { id: 'new-avatar', username: 'newbuyer' } } } : { result: { result: { jwtToken: 't' } } };
    return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
  };
  console.log = console.warn = console.error = () => {};
  const oasis = world.handler('api/oasis.js');
  const send = world.handler('api/sendEmail.js');
  const links = async () => {
    const before = mails.length;
    await call(send, { action: 'resend-activation', email: BUYER });
    await call(send, { action: 'resend-activation', email: BUYER });
    return mails.length - before;
  };
  const order = async () => JSON.parse(await world.redis.get('order:o1'));
  return { world, oasis, links, order };
}

test('a mint that fails after creating the avatar and then succeeds still gets one link', async () => {
  const { world, oasis, links, order } = await paid();
  world.refuseLink = 'refused';
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 500);
  assert.equal((await order()).avatarCreated, true);
  Object.assign(world, { refuseLink: null, noAvatar: false, foundId: 'new-avatar' });
  await world.redis.del('mintlock:o1');
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 200);
  assert.equal((await order()).status, 'minted');
  assert.equal((await order()).avatarCreated, true);
  assert.equal(await links(), 1);
});

test('an order an admin marks as minted gets one link', async () => {
  const { world, oasis, links, order } = await paid();
  world.mintReply = { isError: true, message: 'not sent', raw: {}, result: { web3NFTs: [{ mintTransactionHash: 'MINTTX' }] } };
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 202);
  // The admin decides once the mint lock has expired.
  await world.redis.del('mintlock:o1');
  const aged = await order();
  for (const k of ['mintUnknownAt', 'mintStartedAt']) aged[k] -= 60 * 60 * 1000;
  await world.redis.set('order:o1', JSON.stringify(aged));
  assert.equal((await call(world.handler('api/config.js'), { action: 'mark-minted', password: 'admin-value', orderId: 'o1' })).code, 200);
  assert.equal((await order()).status, 'minted');
  assert.equal(await links(), 1);
});
