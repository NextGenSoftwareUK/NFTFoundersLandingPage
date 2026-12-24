// Handler-level tests. These load the real api files with stubbed dependencies and use no code from lib/,
// so the same file runs against any tree (APP_ROOT).
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv, call } = require('./harness');

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

const paidOrder = (over = {}) => ({
  orderId: 'o1', type: 'card', tier: 'supporter', status: 'paid', used: false,
  wallet: H.BUYER, priceUSD: 149, email: 'buyer@example.com', createdAt: Date.now(), ...over
});

async function setup(order, redisInit = {}, worldOpts) {
  setEnv();
  const world = makeWorld(worldOpts);
  global.fetch = world.fetch;
  if (order) await world.redis.set(`order:${order.orderId}`, JSON.stringify(order));
  for (const [k, v] of Object.entries(redisInit)) await world.redis.set(k, v);
  return { world, oasis: world.handler('api/oasis.js') };
}

// The client request carries both the order id and a client-built payload; only the order may decide the mint.
const clientBuiltBody = (orderId = 'o1') => ({
  orderId,
  payload: {
    MetaData: { orderId, tier: 'genesis' },
    Title: 'Genesis', JSONMetaDataURL: 'https://elsewhere.example/meta.json', ImageUrl: 'https://elsewhere.example/i.png',
    NumberToMint: 5, SendToAddressAfterMinting: H.OTHER,
    OnChainProvider: { name: 'EthereumOASIS' }, NFTStandardType: { name: 'ERC721' }
  }
});

// ---- mint inputs come from the paid order ----

test('mint uses the order tier, metadata, quantity, chain and recipient, not the request', async () => {
  const { world, oasis } = await setup(paidOrder());
  const res = await call(oasis, clientBuiltBody());
  assert.equal(res.code, 200);
  assert.equal(world.mints.length, 1);
  const p = world.mints[0];
  assert.equal(p.NumberToMint, 1);
  assert.equal(p.MetaData.tier, 'supporter');
  assert.doesNotMatch(p.JSONMetaDataURL, /elsewhere/);
  assert.doesNotMatch(p.ImageUrl, /elsewhere/);
  assert.equal(p.SendToAddressAfterMinting, H.BUYER);
  assert.equal(p.SendToAvatarAfterMintingId, 'av-buyer', 'the avatar of the order email, never the platform avatar');
  assert.equal(p.MintedByAvatarId, 'av-buyer');
  assert.equal(p.OnChainProvider, 'SolanaOASIS');
  assert.equal(p.NFTStandardType, 'SPL');
});

test('the supply counter moves for the order tier only', async () => {
  const { world, oasis } = await setup(paidOrder());
  await call(oasis, clientBuiltBody());
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
  assert.equal(await world.redis.get('mint_count:genesis'), null);
});

test('an order that is not paid does not mint', async () => {
  const { world, oasis } = await setup(paidOrder({ status: 'pending' }));
  const res = await call(oasis, clientBuiltBody());
  assert.equal(res.code, 403);
  assert.equal(world.mints.length, 0);
});

// ---- supply caps ----

test('a full tier does not mint', async () => {
  const { world, oasis } = await setup(paidOrder({ tier: 'genesis' }), { 'mint_count:genesis': '20' });
  const res = await call(oasis, { orderId: 'o1', payload: { MetaData: { orderId: 'o1' } } });
  assert.equal(res.code, 409);
  assert.equal(world.mints.length, 0);
  assert.equal(await world.redis.get('mint_count:genesis'), '20');
});

test('the last place in a tier mints and fills it', async () => {
  const { world, oasis } = await setup(paidOrder({ tier: 'core' }), { 'mint_count:core': '49' });
  const res = await call(oasis, { orderId: 'o1', payload: { MetaData: { orderId: 'o1' } } });
  assert.equal(res.code, 200);
  assert.equal(world.mints.length, 1);
  assert.equal(await world.redis.get('mint_count:core'), '50');
});

test('a failed mint releases its place and the order can be retried', async () => {
  const { world, oasis } = await setup(paidOrder(), {}, { failMints: 1, failStatus: 403 });
  const first = await call(oasis, { orderId: 'o1', payload: { MetaData: { orderId: 'o1' } } });
  assert.equal(first.code, 500);
  assert.ok(['0', null].includes(await world.redis.get('mint_count:supporter')));
  assert.equal(JSON.parse(await world.redis.get('order:o1')).status, 'paid');
  const second = await call(oasis, { orderId: 'o1', payload: { MetaData: { orderId: 'o1' } } });
  assert.equal(second.code, 200);
  assert.equal(world.mints.length, 2);
});

test('a completed mint keeps its place when saving the result fails', async () => {
  const { world, oasis } = await setup(paidOrder());
  const realSet = world.redis.set.bind(world.redis);
  let failed = false;
  world.redis.set = async (k, v, o) => {
    if (!failed && k === 'order:o1' && /"status":"minted"/.test(String(v))) { failed = true; throw new Error('write failed'); }
    return realSet(k, v, o);
  };
  const body = { orderId: 'o1' };
  await call(oasis, body);
  assert.equal(world.mints.length, 1);
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
  assert.notEqual(JSON.parse(await world.redis.get('order:o1')).status, 'paid');
  await call(oasis, body);
  assert.equal(world.mints.length, 1);
});

// ---- one paid order mints once ----

test('two parallel mint calls for one order mint once', async () => {
  const { world, oasis } = await setup(paidOrder());
  const body = { orderId: 'o1', payload: { MetaData: { orderId: 'o1' } } };
  const [a, b] = await Promise.all([call(oasis, body), call(oasis, body)]);
  assert.equal(world.mints.length, 1);
  assert.deepEqual([a.code, b.code].sort(), [200, 409]);
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
});

test('a minted order cannot mint again', async () => {
  const { world, oasis } = await setup(paidOrder());
  const body = { orderId: 'o1', payload: { MetaData: { orderId: 'o1' } } };
  await call(oasis, body);
  const again = await call(oasis, body);
  assert.equal(again.code, 200);
  assert.equal(again.body.alreadyMinted, true);
  assert.equal(world.mints.length, 1);
});

// The admin dashboard and the maintenance scripts read every key under order:* as an order.
test('minting leaves only orders under the order: keys', async () => {
  const { world, oasis } = await setup(paidOrder());
  await call(oasis, { orderId: 'o1' });
  for (const k of [...world.redis.m.keys()].filter((key) => key.startsWith('order:'))) {
    const v = JSON.parse(world.redis.m.get(k));
    assert.ok(v && typeof v === 'object' && v.orderId, `${k} is not an order`);
  }
});

// ---- gift orders ----

const BUYER_EMAIL = 'friend@example.com';
const setOverride = (world, meta, email = BUYER_EMAIL) => world.redis.set(`waitlist:meta:${email}`, JSON.stringify(meta));
const orderKeys = (world) => [...world.redis.m.keys()].filter((k) => /^order:[^:]+$/.test(k));

async function claim(giftHandler, world, body) {
  const before = world.mails.length;
  let res = await call(giftHandler, body);
  if (res.body && res.body.codeSent && world.mails.length > before) {
    const mail = world.mails[world.mails.length - 1];
    const code = /\b(\d{8})\b/.exec(JSON.stringify(mail.body))[1];
    res = await call(giftHandler, { ...body, code });
  }
  return res;
}

// Code requests are answered after a fixed pause (lib/emailCode.js); the tests skip the wait.
const noPause = async () => {};

async function giftSetup(meta) {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  if (meta) await setOverride(world, meta);
  return { world, gift: world.handler('api/gift-order.js').createHandler({ wait: noPause }) };
}

const giftBody = { email: BUYER_EMAIL, tier: 'genesis', wallet: H.BUYER, name: 'Friend' };

test('a gift is created for an override priced at zero', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 0 });
  const res = await claim(gift, world, giftBody);
  assert.equal(res.code, 200);
  assert.equal(orderKeys(world).length, 1);
  const order = JSON.parse(await world.redis.get(orderKeys(world)[0]));
  assert.equal(order.status, 'paid');
  assert.equal(order.email, BUYER_EMAIL);
});

test('a discounted (non-zero) override does not create a gift order', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 100 });
  await claim(gift, world, giftBody);
  assert.equal(orderKeys(world).length, 0);
});

test('an expired override does not create a gift order', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 0, expiresAt: Date.now() - 1000 });
  await claim(gift, world, giftBody);
  assert.equal(orderKeys(world).length, 0);
});

test('a claimed gift order is paid and stored without expiry, like any paid order', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 0 });
  assert.equal((await claim(gift, world, giftBody)).code, 200);
  const [key] = orderKeys(world);
  assert.equal(JSON.parse(await world.redis.get(key)).status, 'paid');
  assert.equal(await world.redis.ttl(key), -1);
});

test('a gift can be claimed once', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 0 });
  await claim(gift, world, giftBody);
  await claim(gift, world, giftBody);
  assert.equal(orderKeys(world).length, 1);
});

test('a gift is not created without proof of the email address', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 0 });
  const res = await call(gift, giftBody);
  assert.equal(res.body && res.body.orderId, undefined);
  assert.equal(orderKeys(world).length, 0);
});

test('a wrong code does not create a gift order', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 0 });
  await call(gift, giftBody);
  await call(gift, { ...giftBody, code: '00000000' });
  assert.equal(orderKeys(world).length, 0);
});

const answer = (res) => JSON.stringify([res.code, res.body]);

test('a code request gets the same answer whether or not the email has a gift', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 0 });
  await setOverride(world, { genesisPrice: 100 }, 'discount@example.com');
  await setOverride(world, { genesisPrice: 0 }, 'claimed@example.com');
  await claim(gift, world, { ...giftBody, email: 'claimed@example.com' });
  world.redis.m.delete('gift_code_sent:claimed@example.com');

  const withGift = await call(gift, giftBody);
  const without = await call(gift, { ...giftBody, email: 'nobody@example.com' });
  const discounted = await call(gift, { ...giftBody, email: 'discount@example.com' });
  const alreadyClaimed = await call(gift, { ...giftBody, email: 'claimed@example.com' });
  assert.equal(answer(without), answer(withGift));
  assert.equal(answer(discounted), answer(withGift));
  assert.equal(answer(alreadyClaimed), answer(withGift));
});

test('a code check gets the same answer whether or not the email has a gift', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 0 });
  await call(gift, giftBody);
  const wrongCode = await call(gift, { ...giftBody, code: '00000000' });
  const noGift = await call(gift, { ...giftBody, email: 'nobody@example.com', code: '00000000' });
  assert.equal(answer(noGift), answer(wrongCode));
});

test('codes for one email are limited per day', async () => {
  const { world, gift } = await giftSetup({ genesisPrice: 0 });
  const answers = [];
  for (let i = 0; i < 12; i++) {
    world.redis.m.delete(`gift_code_sent:${BUYER_EMAIL}`); // the one-minute spacing has passed
    answers.push((await call(gift, giftBody)).code);
  }
  assert.ok(world.mails.length <= 10, `sent ${world.mails.length} codes`);
  assert.equal(answers[answers.length - 1], 429);
});

test('the public config does not reveal whether an email has an override', async () => {
  setEnv();
  const world = makeWorld();
  await setOverride(world, { genesisPrice: 0 });
  const config = world.handler('api/config.js');
  const res = await call(config, undefined, { method: 'GET', query: { email: BUYER_EMAIL } });
  assert.equal(res.body && res.body.overrides, undefined);
  assert.doesNotMatch(JSON.stringify(res.body || {}), /genesisPrice/);
});

// ---- sendEmail ----

const resendCalls = (world) => world.mails.filter((m) => m.url.includes('api.resend.com'));

test('sendEmail does not relay caller-supplied content to an arbitrary recipient', async () => {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  const handler = world.handler('api/sendEmail.js');
  const res = await call(handler, {
    email: 'someone@example.com', tierTitle: 'Genesis', chain: '<img src=x onerror=alert(1)>',
    activationUrl: 'https://elsewhere.example/activate', activationLabel: 'Activate'
  }, { headers: { origin: 'https://oportal.oasisomniverse.one' } });
  assert.ok(res.code >= 400);
  assert.equal(resendCalls(world).length, 0);
});

test('resend-confirmation requires the configured secret', async () => {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  await world.redis.set('order:m1', JSON.stringify({ orderId: 'm1', status: 'minted', tier: 'core', email: BUYER_EMAIL, mintTx: 'tx1' }));
  const handler = world.handler('api/sendEmail.js');
  const res = await call(handler, { action: 'resend-confirmation', orderId: 'm1' });
  assert.equal(res.code, 401);
  assert.equal(resendCalls(world).length, 0);
});

test('resend-confirmation sends only to the order email', async () => {
  setEnv({ EMAIL_QUEUE_SECRET: 's3cret' });
  const world = makeWorld();
  global.fetch = world.fetch;
  await world.redis.set('order:m1', JSON.stringify({ orderId: 'm1', status: 'minted', tier: 'core', email: BUYER_EMAIL, mintTx: 'tx1' }));
  const handler = world.handler('api/sendEmail.js');
  const res = await call(handler, { action: 'resend-confirmation', orderId: 'm1', secret: 's3cret', email: 'someone@example.com' });
  assert.equal(res.code, 200);
  const sent = resendCalls(world);
  assert.equal(sent.length, 1);
  assert.equal(String(sent[0].body.to), BUYER_EMAIL);
});

test('resend-confirmation compares the secret in constant time', async () => {
  setEnv({ EMAIL_QUEUE_SECRET: 's3cret' });
  const world = makeWorld();
  global.fetch = world.fetch;
  const realCrypto = require('node:crypto');
  let compared = 0;
  world.stubs.crypto = { ...realCrypto, timingSafeEqual: (a, b) => { compared++; return realCrypto.timingSafeEqual(a, b); } };
  await world.redis.set('order:m1', JSON.stringify({ orderId: 'm1', status: 'minted', tier: 'core', email: BUYER_EMAIL, mintTx: 'tx1' }));
  const handler = world.handler('api/sendEmail.js');
  const wrong = await call(handler, { action: 'resend-confirmation', orderId: 'm1', secret: 'a-much-longer-wrong-value' });
  const right = await call(handler, { action: 'resend-confirmation', orderId: 'm1', secret: 's3cret' });
  assert.equal(wrong.code, 401);
  assert.equal(right.code, 200);
  assert.ok(compared >= 2);
  assert.equal(resendCalls(world).length, 1);
});
