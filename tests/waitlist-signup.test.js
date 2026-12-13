// The waitlist (and the early-bird attribute it gives) counts an address only after the emailed code is entered.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv } = require('./harness');

const realFetch = global.fetch;
const noPause = async () => {};
test.afterEach(() => { global.fetch = realFetch; });

function setup() {
  setEnv();
  process.env.OWNER_NOTIFICATION_EMAIL = 'owner@example.com';
  const world = makeWorld();
  global.fetch = world.fetch;
  return { world, notify: world.handler('api/notify.js').createHandler({ wait: noPause }) };
}

async function send(handler, body, ip = '203.0.113.5') {
  const res = H.fakeRes();
  await handler({ method: 'POST', body, query: {}, headers: { 'x-real-ip': ip } }, res);
  return res;
}
const lastCode = (world) => /\b(\d{8})\b/.exec(JSON.stringify(world.mails[world.mails.length - 1].body))[1];
const onList = (world, mail) => world.redis.sIsMember('waitlist:emails', mail);
const mailsTo = (world, to) => world.mails.filter((m) => m.body && JSON.stringify(m.body.to) === JSON.stringify(to));

test('a sign-up without the emailed code stores nothing and notifies nobody', async () => {
  const { world, notify } = setup();
  const res = await send(notify, { email: 'a@example.com', tier: 'core' });
  assert.equal(res.code, 202);
  assert.equal(await onList(world, 'a@example.com'), false);
  assert.equal(mailsTo(world, ['owner@example.com']).length, 0);
  assert.equal(mailsTo(world, 'a@example.com').length, 1);
});

test('the emailed code puts the address on the list, once', async () => {
  const { world, notify } = setup();
  await send(notify, { email: 'a@example.com', tier: 'core' });
  const code = lastCode(world);
  assert.equal((await send(notify, { email: 'a@example.com', tier: 'core', code: '00000000' })).code, 403);
  assert.equal(await onList(world, 'a@example.com'), false);
  const ok = await send(notify, { email: 'a@example.com', tier: 'core', code });
  assert.equal(ok.code, 200);
  assert.equal(await onList(world, 'a@example.com'), true);
  assert.equal((await send(notify, { email: 'a@example.com', tier: 'core', code })).code, 403);
});

test('the code for one address does not confirm another', async () => {
  const { world, notify } = setup();
  await send(notify, { email: 'a@example.com', tier: 'core' });
  const code = lastCode(world);
  assert.equal((await send(notify, { email: 'b@example.com', tier: 'core', code })).code, 403);
  assert.equal(await onList(world, 'b@example.com'), false);
});

test('an address with markup is refused and stores nothing', async () => {
  const { world, notify } = setup();
  const res = await send(notify, { email: '<b>x</b>@y.example', tier: 'core' });
  assert.equal(res.code, 400);
  assert.equal(await onList(world, '<b>x</b>@y.example'), false);
  assert.equal(world.mails.length, 0);
});

test('the owner notice shows the confirmed address and tier as text', async () => {
  const { world, notify } = setup();
  await send(notify, { email: 'a@example.com', tier: '<b>x</b>' });
  await send(notify, { email: 'a@example.com', tier: '<b>x</b>', code: lastCode(world) });
  const owner = mailsTo(world, ['owner@example.com']);
  assert.equal(owner.length, 1);
  const html = JSON.stringify(owner[0].body.html);
  assert.ok(!html.includes('<b>x'));
});

test('sign-up requests are limited per address and per email', async () => {
  const { world, notify } = setup();
  const byEmail = [];
  for (let i = 0; i < 8; i++) byEmail.push((await send(notify, { email: 'same@example.com', tier: 'core' }, `198.51.100.${i}`)).code);
  assert.equal(byEmail[7], 429);
  assert.ok(world.mails.length <= 5);
  const byIp = [];
  for (let i = 0; i < 14; i++) byIp.push((await send(notify, { email: `u${i}@example.com`, tier: 'core' }, '192.0.2.50')).code);
  assert.equal(byIp[13], 429);
  assert.equal(byIp.filter((c) => c === 202).length, 10);
});

test('only a confirmed address gets the early-bird attribute at mint', async () => {
  const { world, notify } = setup();
  const oasis = world.handler('api/oasis.js');
  const mint = async (email, orderId) => {
    await world.redis.set(`order:${orderId}`, JSON.stringify({
      orderId, type: 'card', tier: 'supporter', status: 'paid', used: false, wallet: H.BUYER, email, priceUSD: 149, createdAt: Date.now()
    }));
    await send(oasis, { orderId });
    return world.mints[world.mints.length - 1].MetaData.earlyBird;
  };
  await send(notify, { email: 'a@example.com', tier: 'core' });
  assert.equal(await mint('a@example.com', 'o1'), 'false');
  await send(notify, { email: 'b@example.com', tier: 'core' });
  await send(notify, { email: 'b@example.com', tier: 'core', code: lastCode(world) });
  assert.equal(await mint('b@example.com', 'o2'), 'true');
});

test('a waitlist code request is answered after the same pause as the gift and discount code requests', async () => {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  let clock = 1_000_000;
  const waits = [];
  const notify = world.handler('api/notify.js').createHandler({ now: () => clock, wait: async (ms) => { waits.push(ms); clock += ms; } });
  assert.equal((await send(notify, { email: 'a@example.com', tier: 'core' })).code, 202);
  assert.deepEqual(waits, [require('../lib/emailCode').CODE_ANSWER_MS]);
});
