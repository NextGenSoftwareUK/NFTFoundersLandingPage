// Handler-level checks for the payment, discount, mint-outcome and admin paths.
// The real api files are loaded with stubbed redis, stripe, web3 and fetch (see harness.js and helpers.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require('./helpers');
const { makeWorld, setEnv, call } = require('./harness');

const ROOT = process.env.APP_ROOT || path.join(__dirname, '..');
const realFetch = global.fetch;
const savedEnv = { ...process.env };
test.afterEach(() => {
  global.fetch = realFetch;
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

const EMAIL = 'friend@example.com';
const ADMIN = 'admin-secret';
const paidOrder = (over = {}) => ({
  orderId: 'o1', type: 'card', tier: 'supporter', status: 'paid', used: false,
  wallet: H.BUYER, priceUSD: 149, email: 'buyer@example.com', createdAt: Date.now(), ...over
});
const readOrder = async (world, id = 'o1', prefix = '') => JSON.parse(await world.redis.get(`${prefix}order:${id}`));
const { MINT_LOCK_TTL_SECONDS } = require(path.join(ROOT, 'lib', 'mint.js'));

// Moves an order past its mint wait: the mint lock has expired and its mint times lie further back than the lock time.
async function elapse(world, id = 'o1') {
  await world.redis.del(`mintlock:${id}`);
  const order = await readOrder(world, id);
  for (const k of ['mintUnknownAt', 'mintStartedAt']) if (order[k]) order[k] -= MINT_LOCK_TTL_SECONDS * 1000 + 1000;
  await world.redis.set(`order:${id}`, JSON.stringify(order));
}

async function setup(order, world = makeWorld()) {
  setEnv({ ADMIN_PASSWORD: ADMIN });
  global.fetch = world.fetch;
  if (order) await world.redis.set(`order:${order.orderId}`, JSON.stringify(order));
  return {
    world,
    oasis: world.handler('api/oasis.js'),
    config: world.handler('api/config.js')
  };
}

// ---------------------------------------------------------------------------
// 1. A mint whose outcome is unknown
// ---------------------------------------------------------------------------

test('a network error during the mint keeps the place and marks the order mint_unknown', async () => {
  const { world, oasis } = await setup(paidOrder(), makeWorld({ throwMints: 1 }));
  const res = await call(oasis, { orderId: 'o1' });
  assert.equal(res.code, 202);
  assert.equal(res.body.pending, true);
  assert.equal((await readOrder(world)).status, 'mint_unknown');
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
});

test('a server error from the mint keeps the place and marks the order mint_unknown', async () => {
  const { world, oasis } = await setup(paidOrder(), makeWorld({ failMints: 1, failStatus: 502 }));
  await call(oasis, { orderId: 'o1' });
  assert.equal((await readOrder(world)).status, 'mint_unknown');
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
});

test('an error without a status keeps the place and marks the order mint_unknown', async () => {
  const { world, oasis } = await setup(paidOrder(), makeWorld({ failMints: 1 }));
  await call(oasis, { orderId: 'o1' });
  assert.equal((await readOrder(world)).status, 'mint_unknown');
});

test('a mint_unknown order does not mint again from the public route', async () => {
  const { world, oasis } = await setup(paidOrder(), makeWorld({ throwMints: 1 }));
  await call(oasis, { orderId: 'o1' });
  const again = await call(oasis, { orderId: 'o1' });
  assert.ok(again.code >= 400 || again.body.pending);
  assert.equal(again.body.pending, true);
  assert.equal(world.mints.length, 1);
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
});

// The page checks the payment again on every click until the mint finishes. A refusal there makes the SOL
// page drop its stored payment, and the next click would create and pay a second order.
test('the payment check still answers paid for an order whose mint outcome is unknown', async () => {
  const sol = await setup(H.solOrder(), makeWorld({ throwMints: 1 }));
  const verifySol = sol.world.handler('api/verify-sol-payment.js')
    .createHandler({ getRedis: async () => sol.world.redis, verify: async () => ({ ok: true }), env: {} });
  const solCheck = { signature: 's1', orderId: 'o1' };
  assert.equal((await call(verifySol, solCheck)).code, 200);
  assert.equal((await call(sol.oasis, { orderId: 'o1' })).code, 202);
  assert.equal((await readOrder(sol.world)).status, 'mint_unknown');
  const solAgain = await call(verifySol, solCheck);
  assert.equal(solAgain.code, 200, JSON.stringify(solAgain.body));
  assert.equal(solAgain.body.success, true);

  const card = await setup(H.cardOrder(), makeWorld({ throwMints: 1 }));
  const stripe = { paymentIntents: { retrieve: async () => H.intent() } };
  const verifyCard = card.world.handler('api/verify-card-payment.js')
    .createHandler({ getRedis: async () => card.world.redis, createStripe: () => stripe, env: { STRIPE_SECRET_KEY_LIVE: 'sk_fake' } });
  const cardCheck = { paymentIntentId: 'pi_1', orderId: 'c1' };
  assert.equal((await call(verifyCard, cardCheck)).code, 200);
  assert.equal((await call(card.oasis, { orderId: 'c1' })).code, 202);
  const cardAgain = await call(verifyCard, cardCheck);
  assert.equal(cardAgain.code, 200, JSON.stringify(cardAgain.body));
  assert.equal(cardAgain.body.success, true);
});

test('a mint call for an order already minted answers alreadyMinted with its transactions and mints nothing', async () => {
  const { world, oasis } = await setup(paidOrder({
    status: 'minted', used: true, mintTx: 'MINTTX', sendTx: 'SENDTX',
    avatarActivationUrl: 'https://example.com/activate', avatarActivationKey: 'key-1'
  }));
  const res = await call(oasis, { orderId: 'o1' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { success: true, alreadyMinted: true, mintTx: 'MINTTX', sendTx: 'SENDTX' });
  assert.equal(world.mints.length, 0);
});

test('the payment check answers paid for an order already minted with that payment', async () => {
  const sol = await setup(H.solOrder());
  const verifySol = sol.world.handler('api/verify-sol-payment.js')
    .createHandler({ getRedis: async () => sol.world.redis, verify: async () => ({ ok: true }), env: {} });
  const solCheck = { signature: 's1', orderId: 'o1' };
  assert.equal((await call(verifySol, solCheck)).code, 200);
  assert.equal((await call(sol.oasis, { orderId: 'o1' })).code, 200);
  assert.equal((await readOrder(sol.world)).status, 'minted');
  const solAgain = await call(verifySol, solCheck);
  assert.equal(solAgain.code, 200, JSON.stringify(solAgain.body));
  assert.equal(solAgain.body.alreadyPaid, true);
  assert.equal((await call(verifySol, { signature: 's2', orderId: 'o1' })).code, 409);

  const card = await setup(H.cardOrder());
  const stripe = { paymentIntents: { retrieve: async () => H.intent() } };
  const verifyCard = card.world.handler('api/verify-card-payment.js')
    .createHandler({ getRedis: async () => card.world.redis, createStripe: () => stripe, env: { STRIPE_SECRET_KEY_LIVE: 'sk_fake' } });
  const cardCheck = { paymentIntentId: 'pi_1', orderId: 'c1' };
  assert.equal((await call(verifyCard, cardCheck)).code, 200);
  assert.equal((await call(card.oasis, { orderId: 'c1' })).code, 200);
  const cardAgain = await call(verifyCard, cardCheck);
  assert.equal(cardAgain.code, 200, JSON.stringify(cardAgain.body));
  assert.equal(cardAgain.body.alreadyPaid, true);
});

for (const [label, failStatus, failRaw] of [
  ['sign-in', 401], ['permission', 403], ['rate limit', 429],
  ['request validation', 400, { status: 400, errors: { Title: ['Required'] } }]
]) {
  test(`a ${label} refusal releases the place and the order can be retried`, async () => {
    const world0 = makeWorld({ failMints: 1, failStatus });
    world0.failRaw = failRaw;
    const { world, oasis } = await setup(paidOrder(), world0);
    const first = await call(oasis, { orderId: 'o1' });
    assert.equal(first.code, 500);
    assert.equal((await readOrder(world)).status, 'paid');
    assert.ok(['0', null].includes(await world.redis.get('mint_count:supporter')));
    assert.equal((await call(oasis, { orderId: 'o1' })).code, 200);
  });
}

// OASIS answers 400 or 404 for some errors raised while it handles a request, which may be after the mint was sent.
for (const [label, failStatus, failRaw] of [
  ['an OASIS error result with status 400', 400, { isError: true, message: 'Invalid signature' }],
  ['a 400 with no body', 400, null],
  ['a 404', 404], ['a 409', 409], ['a 200 error result', 200]
]) {
  test(`${label} keeps the place and marks the order mint_unknown`, async () => {
    const world0 = makeWorld({ failMints: 1, failStatus });
    world0.failRaw = failRaw;
    const { world, oasis } = await setup(paidOrder(), world0);
    await call(oasis, { orderId: 'o1' });
    assert.equal((await readOrder(world)).status, 'mint_unknown');
    assert.equal(await world.redis.get('mint_count:supporter'), '1');
  });
}

test('a failure before the request is sent releases the place and the order', async () => {
  const { world, oasis } = await setup(paidOrder(), makeWorld({ failLogin: true }));
  const res = await call(oasis, { orderId: 'o1' });
  assert.equal(res.code, 500);
  assert.equal(world.mints.length, 0);
  assert.equal((await readOrder(world)).status, 'paid');
  assert.ok(['0', null].includes(await world.redis.get('mint_count:supporter')));
});

// OASIS may still be working on a request whose answer was lost, so nothing may send another one yet.
test('an unknown outcome keeps the mint lock until it expires', async () => {
  const { world, oasis } = await setup(paidOrder(), makeWorld({ throwMints: 1 }));
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 202);
  assert.ok(await world.redis.get('mintlock:o1'), 'the mint lock is still held');
  assert.equal(await world.redis.ttl('mintlock:o1'), MINT_LOCK_TTL_SECONDS);
});

async function unknownOrder(extra = {}) {
  const ctx = await setup(paidOrder(extra), makeWorld({ throwMints: 1 }));
  await call(ctx.oasis, { orderId: 'o1' });
  return ctx;
}

test('admin retry-mint is refused until the unknown outcome is older than the lock time, and says until when', async () => {
  const { world, oasis } = await unknownOrder();
  const unknownAt = (await readOrder(world)).mintUnknownAt;
  await world.redis.del('mintlock:o1'); // even without the lock, the time rule holds
  const early = await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' });
  assert.equal(early.code, 409, JSON.stringify(early.body));
  assert.equal(early.body.retryAfter, unknownAt + MINT_LOCK_TTL_SECONDS * 1000);
  assert.equal(world.mints.length, 1);
  assert.equal((await readOrder(world)).status, 'mint_unknown');

  await elapse(world);
  assert.equal((await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' })).code, 200);
  assert.equal(world.mints.length, 2);
});

test('the mint lock outlasts the function and every wait the mint request asks OASIS for', async () => {
  const { world, oasis } = await setup(paidOrder());
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 200);
  const payload = world.mints[0];
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const functionLimit = cfg.functions['api/oasis.js'].maxDuration;
  const margin = 60;
  const waits = payload.WaitForNFTToMintInSeconds + payload.WaitForNFTToVerifyInSeconds + payload.WaitForNFTToSendInSeconds;
  const needed = functionLimit + waits + margin;
  assert.ok(payload.WaitForNFTToMintInSeconds > 0 && payload.WaitForNFTToVerifyInSeconds > 0 && payload.WaitForNFTToSendInSeconds > 0);
  assert.equal(await world.redis.ttl('mintlock:o1'), MINT_LOCK_TTL_SECONDS);
  assert.ok(MINT_LOCK_TTL_SECONDS >= needed, `lock ${MINT_LOCK_TTL_SECONDS}s, needed ${needed}s`);
});

test('a retry that fails before the request is sent leaves the order as it was and releases the lock', async () => {
  const { world, oasis } = await unknownOrder();
  await elapse(world);
  const before = await readOrder(world);
  world.failLogin = true;
  const res = await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' });
  assert.equal(res.code, 500);
  assert.equal(world.mints.length, 1);
  assert.deepEqual(await readOrder(world), before);
  assert.equal(await world.redis.get('mintlock:o1'), null);
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
});

test('the admin order list gives each undecided order the time a retry is allowed', async () => {
  const { world, config } = await unknownOrder();
  const unknownAt = (await readOrder(world)).mintUnknownAt;
  const res = await call(config, { password: ADMIN });
  const listed = res.body.orders.find((o) => o.orderId === 'o1');
  assert.equal(listed.retryAfter, unknownAt + MINT_LOCK_TTL_SECONDS * 1000);
});

test('admin retry-mint mints the order through the same lock without a second place', async () => {
  const { world, oasis } = await unknownOrder();
  await elapse(world);
  const res = await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(world.mints.length, 2);
  const order = await readOrder(world);
  assert.equal(order.status, 'minted');
  assert.equal(order.used, true);
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
});

test('admin retry-mint needs the admin password', async () => {
  const { world, oasis } = await unknownOrder();
  const wrong = await call(oasis, { action: 'retry-mint', password: 'nope', orderId: 'o1' });
  const none = await call(oasis, { action: 'retry-mint', orderId: 'o1' });
  assert.equal(wrong.code, 401);
  assert.equal(none.code, 401);
  assert.equal(world.mints.length, 1);
});

test('admin retry-mint refuses while another mint holds the lock', async () => {
  const { world, oasis } = await unknownOrder();
  await elapse(world);
  await world.redis.set('mintlock:o1', '1', { NX: true, EX: 900 });
  const res = await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' });
  assert.equal(res.code, 409);
  assert.equal(world.mints.length, 1);
});

test('admin retry-mint only works for an order whose mint outcome is unknown', async () => {
  const { world, oasis } = await setup(paidOrder());
  const res = await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' });
  assert.equal(res.code, 409);
  assert.equal(world.mints.length, 0);
});

test('a retry that is unknown again stays mint_unknown and keeps one place', async () => {
  const { world, oasis } = await unknownOrder();
  await elapse(world);
  world.throwMints = 1;
  const res = await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' });
  assert.equal(res.code, 202);
  assert.equal((await readOrder(world)).status, 'mint_unknown');
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
});

test('admin mark-minted closes a mint_unknown order without minting', async () => {
  const { world, config } = await unknownOrder();
  await elapse(world);
  const res = await call(config, { action: 'mark-minted', password: ADMIN, orderId: 'o1', mintTx: 'tx-seen-on-chain' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  const order = await readOrder(world);
  assert.equal(order.status, 'minted');
  assert.equal(order.used, true);
  assert.equal(order.mintTx, 'tx-seen-on-chain');
  assert.equal(world.mints.length, 1);
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
});

const { buildConfirmationEmail } = require(path.join(ROOT, 'lib', 'confirmationEmail.js'));
const resendTo = (world, to) => world.mails.filter((m) => m.url.includes('api.resend.com') && m.body && m.body.to === to);

test('admin mark-minted sends the buyer the confirmation from the order template', async () => {
  const { world, config } = await unknownOrder({ email: EMAIL });
  await world.redis.sAdd('waitlist:emails', EMAIL);
  await elapse(world);
  const res = await call(config, { action: 'mark-minted', password: ADMIN, orderId: 'o1', mintTx: 'tx-seen-on-chain' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(res.body.confirmation, 'sent');
  const sent = resendTo(world, EMAIL);
  assert.equal(sent.length, 1);
  const expected = buildConfirmationEmail({ order: await readOrder(world), earlyBird: true, testMode: false });
  assert.equal(sent[0].body.subject, expected.subject);
  assert.equal(sent[0].body.html, expected.html);
  assert.match(sent[0].body.html, /tx-seen-on-chain/);
});

test('admin mark-minted without a buyer email sends nothing, and a failed send still closes the order', async () => {
  const none = await unknownOrder();
  // An undecided order from before every mint needed an email: mark-minted still closes it, with nobody to tell.
  const legacy = await readOrder(none.world);
  legacy.email = null;
  await none.world.redis.set('order:o1', JSON.stringify(legacy));
  await elapse(none.world);
  const quiet = await call(none.config, { action: 'mark-minted', password: ADMIN, orderId: 'o1' });
  assert.equal(quiet.code, 200);
  assert.equal(quiet.body.confirmation, 'no-email');
  assert.equal(none.world.mails.filter((m) => m.url.includes('api.resend.com')).length, 0);

  const { world, config } = await unknownOrder({ email: EMAIL });
  await elapse(world);
  global.fetch = async () => ({ ok: false, status: 500, text: async () => '' });
  const res = await call(config, { action: 'mark-minted', password: ADMIN, orderId: 'o1' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(res.body.confirmation, 'failed');
  assert.equal((await readOrder(world)).status, 'minted');
});

test('a successful admin retry sends the buyer one confirmation from the order template', async () => {
  const { world, oasis } = await unknownOrder({ email: EMAIL });
  await elapse(world);
  const res = await call(oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  const sent = resendTo(world, EMAIL);
  assert.equal(sent.length, 1);
  const expected = buildConfirmationEmail({ order: await readOrder(world), earlyBird: false, testMode: false });
  assert.equal(sent[0].body.subject, expected.subject);
  assert.equal(sent[0].body.html, expected.html);
});

test('admin mark-minted needs the admin password and a mint_unknown order', async () => {
  const unknown = await unknownOrder();
  assert.equal((await call(unknown.config, { action: 'mark-minted', password: 'nope', orderId: 'o1' })).code, 401);
  assert.equal((await readOrder(unknown.world)).status, 'mint_unknown');

  const paid = await setup(paidOrder());
  assert.equal((await call(paid.config, { action: 'mark-minted', password: ADMIN, orderId: 'o1' })).code, 409);
  assert.equal((await readOrder(paid.world)).status, 'paid');
});

test('admin mark-minted refuses while a mint holds the lock, and says until when', async () => {
  const { world, config } = await unknownOrder();
  await elapse(world);
  await world.redis.set('mintlock:o1', '1', { NX: true, EX: 900 });
  const res = await call(config, { action: 'mark-minted', password: ADMIN, orderId: 'o1' });
  assert.equal(res.code, 409);
  assert.ok(res.body.retryAfter > Date.now(), JSON.stringify(res.body));
  assert.equal((await readOrder(world)).status, 'mint_unknown');
});

test('an order left in minting by a stopped function can be closed or retried once its lock has expired', async () => {
  const ctx = await setup(paidOrder({ status: 'minting' }));
  ctx.world.redis.m.set('mint_count:supporter', '1');
  // While the lock is held a mint is running, so nothing may start another.
  await ctx.world.redis.set('mintlock:o1', '1', { NX: true, EX: 900 });
  assert.equal((await call(ctx.oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' })).code, 409);
  assert.equal((await call(ctx.config, { action: 'mark-minted', password: ADMIN, orderId: 'o1' })).code, 409);
  await ctx.world.redis.del('mintlock:o1');
  assert.equal((await call(ctx.oasis, { action: 'retry-mint', password: ADMIN, orderId: 'o1' })).code, 200);
  assert.equal((await readOrder(ctx.world)).status, 'minted');
  assert.equal(await ctx.world.redis.get('mint_count:supporter'), '1');
});

const deleteOrder = (config, extra = {}) => call(config, { action: 'delete-order', password: ADMIN, orderId: 'o1', ...extra });

test('deleting an undecided order needs a choice about its supply place', async () => {
  const { world, config } = await unknownOrder();
  await elapse(world);
  for (const place of [undefined, '', 'both']) {
    const res = await deleteOrder(config, { place });
    assert.equal(res.code, 400, JSON.stringify(res.body));
    assert.equal(res.body.choosePlace, true);
  }
  assert.equal((await readOrder(world)).status, 'mint_unknown');
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
});

test('deleting an undecided order and releasing its place gives the place back to the tier', async () => {
  const { world, config } = await unknownOrder();
  await elapse(world);
  const res = await deleteOrder(config, { place: 'release' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { success: true, placeReleased: true });
  assert.equal(await world.redis.get('order:o1'), null);
  assert.equal(await world.redis.get('mint_count:supporter'), '0');
  assert.equal(await world.redis.get('mintlock:o1'), null);
});

test('deleting an undecided order and keeping its place leaves the tier count as it is', async () => {
  const { world, config } = await unknownOrder();
  await elapse(world);
  const res = await deleteOrder(config, { place: 'keep' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { success: true, placeReleased: false });
  assert.equal(await world.redis.get('order:o1'), null);
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
  assert.equal(await world.redis.get('mintlock:o1'), null);
});

test('deleting an undecided order waits while a mint may still be running, and says until when', async () => {
  const { world, config } = await unknownOrder();
  // The lock from the unknown outcome is still held.
  const held = await deleteOrder(config, { place: 'keep' });
  assert.equal(held.code, 409, JSON.stringify(held.body));
  assert.ok(held.body.retryAfter > Date.now());
  // Without the lock, releasing the place still waits for the lock time since the last request.
  await world.redis.del('mintlock:o1');
  const early = await deleteOrder(config, { place: 'release' });
  assert.equal(early.code, 409, JSON.stringify(early.body));
  assert.equal(early.body.retryAfter, (await readOrder(world)).mintUnknownAt + MINT_LOCK_TTL_SECONDS * 1000);
  assert.equal(await world.redis.get('mintlock:o1'), null);
  assert.equal(await world.redis.get('mint_count:supporter'), '1');
  assert.equal((await readOrder(world)).status, 'mint_unknown');
});

test('a paid or minted order is still deleted without a choice, and its count is left alone', async () => {
  const { world, config } = await setup(paidOrder());
  world.redis.m.set('mint_count:supporter', '3');
  assert.equal((await deleteOrder(config)).code, 200);
  assert.equal(await world.redis.get('order:o1'), null);
  await world.redis.set('order:o1', JSON.stringify(paidOrder({ status: 'minted', used: true })));
  assert.equal((await deleteOrder(config, { place: 'release' })).code, 200);
  assert.equal(await world.redis.get('mint_count:supporter'), '3');
  assert.equal((await deleteOrder(config)).code, 404);
});

test('every wait the mint request asks OASIS for fits inside a function time limit every plan allows', async () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const limit = cfg.functions && cfg.functions['api/oasis.js'] && cfg.functions['api/oasis.js'].maxDuration;
  assert.ok(limit > 0 && limit <= 300, `maxDuration is ${limit}`);
  const { world, oasis } = await setup(paidOrder());
  assert.equal((await call(oasis, { orderId: 'o1' })).code, 200);
  const p = world.mints[0];
  assert.equal(p.WaitTillNFTVerified, true);
  const prepareTime = 60;
  const waits = p.WaitForNFTToMintInSeconds + p.WaitForNFTToVerifyInSeconds + p.WaitForNFTToSendInSeconds;
  assert.ok(waits + prepareTime <= limit, `waits ${waits}s + ${prepareTime}s, limit ${limit}s`);
});

// ---------------------------------------------------------------------------
// 2. Discounts need the emailed code
// ---------------------------------------------------------------------------

const setOverride = (world, meta, email = EMAIL) => world.redis.set(`waitlist:meta:${email}`, JSON.stringify(meta));

function fakeStripe() {
  const created = [];
  return {
    created,
    paymentIntents: {
      create: async (params) => { created.push(params); return { id: `pi_${created.length}`, client_secret: `pi_${created.length}_secret` }; }
    }
  };
}

// Code requests are answered after a fixed pause (lib/emailCode.js); the tests skip the wait.
const noPause = async () => {};

async function discountSetup(meta = { supporterPrice: 100 }) {
  const ctx = await setup(null);
  if (meta) await setOverride(ctx.world, meta);
  const stripe = fakeStripe();
  let n = 0;
  const deps = { getRedis: async () => ctx.world.redis, createStripe: () => stripe, uuid: () => `ord-${++n}`, env: { STRIPE_SECRET_KEY_LIVE: 'sk_fake' }, getSolPriceUSD: async () => 100 };
  return {
    ...ctx,
    stripe,
    card: ctx.world.handler('api/createPayment.js').createHandler(deps),
    sol: ctx.world.handler('api/create-sol-order.js').createHandler({ ...deps, env: { TREASURY_WALLET_SOL: H.TREASURY } }),
    gift: ctx.world.handler('api/gift-order.js').createHandler({ wait: noPause })
  };
}

const lastCode = (world) => /\b(\d{8})\b/.exec(JSON.stringify(world.mails[world.mails.length - 1].body))[1];
const cardBody = (extra = {}) => ({ tier: 'supporter', name: 'F', email: EMAIL, wallet: H.BUYER, ...extra });

async function requestDiscountCode(ctx, email = EMAIL) {
  const res = await call(ctx.gift, { kind: 'discount', email, tier: 'supporter' });
  assert.equal(res.code, 202, JSON.stringify(res.body));
  return lastCode(ctx.world);
}

test('a discount is not applied to a card order created without a code', async () => {
  const ctx = await discountSetup();
  const res = await call(ctx.card, cardBody());
  assert.equal(res.code, 200);
  assert.equal(ctx.stripe.created[0].amount, 14900);
  assert.equal((await readOrder(ctx.world, 'ord-1')).priceUSD, 149);
});

test('a discount is not applied to a SOL order created without a code', async () => {
  const ctx = await discountSetup();
  const res = await call(ctx.sol, { wallet: H.BUYER, tier: 'supporter', email: EMAIL });
  assert.equal(res.code, 200);
  assert.equal(res.body.priceUSD, 149);
});

test('a card order with the emailed code gets the discounted price', async () => {
  const ctx = await discountSetup();
  const code = await requestDiscountCode(ctx);
  const res = await call(ctx.card, cardBody({ code }));
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(ctx.stripe.created[0].amount, 10000);
  assert.equal((await readOrder(ctx.world, 'ord-1')).priceUSD, 100);
});

test('a SOL order with the emailed code gets the discounted price', async () => {
  const ctx = await discountSetup();
  const code = await requestDiscountCode(ctx);
  const res = await call(ctx.sol, { wallet: H.BUYER, tier: 'supporter', email: EMAIL, code });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(res.body.priceUSD, 100);
});

test('the code can be checked for its price before paying, and still works afterwards', async () => {
  const ctx = await discountSetup();
  const code = await requestDiscountCode(ctx);
  const check = await call(ctx.gift, { kind: 'discount', email: EMAIL, tier: 'supporter', code });
  assert.equal(check.code, 200, JSON.stringify(check.body));
  assert.equal(check.body.priceUSD, 100);
  assert.equal((await call(ctx.card, cardBody({ code }))).code, 200);
  assert.equal(ctx.stripe.created[0].amount, 10000);
});

test('a wrong or reused code creates no order', async () => {
  const ctx = await discountSetup();
  const code = await requestDiscountCode(ctx);
  const wrong = await call(ctx.card, cardBody({ code: '00000000' }));
  assert.equal(wrong.code, 403);
  assert.equal(ctx.stripe.created.length, 0);
  assert.equal((await call(ctx.card, cardBody({ code }))).code, 200);
  const reused = await call(ctx.card, cardBody({ code }));
  assert.equal(reused.code, 403);
  assert.equal(ctx.stripe.created.length, 1);
});

test('a code for one tier or email does not discount another', async () => {
  const ctx = await discountSetup({ supporterPrice: 100, corePrice: 400 });
  const code = await requestDiscountCode(ctx);
  assert.equal((await call(ctx.card, cardBody({ tier: 'core', code }))).code, 403);
  assert.equal((await call(ctx.card, cardBody({ email: 'other@example.com', code }))).code, 403);
  assert.equal(ctx.stripe.created.length, 0);
});

test('a zero-priced override is not a discount code path', async () => {
  const ctx = await discountSetup({ supporterPrice: 0 });
  const res = await call(ctx.gift, { kind: 'discount', email: EMAIL, tier: 'supporter' });
  assert.equal(res.code, 202);
  assert.equal(ctx.world.mails.length, 0);
});

test('an expired discount sends no code', async () => {
  const ctx = await discountSetup({ supporterPrice: 100, expiresAt: Date.now() - 1000 });
  await call(ctx.gift, { kind: 'discount', email: EMAIL, tier: 'supporter' });
  assert.equal(ctx.world.mails.length, 0);
});

const answer = (res) => JSON.stringify([res.code, res.body]);

test('order creation and code requests answer the same whether or not the email has a discount', async () => {
  const ctx = await discountSetup();
  const plain = 'nobody@example.com';

  const cardA = await call(ctx.card, cardBody());
  const cardB = await call(ctx.card, cardBody({ email: plain }));
  const strip = (r) => JSON.stringify([r.code, { ...r.body, orderId: 'x', paymentIntentId: 'x', clientSecret: 'x' }]);
  assert.equal(strip(cardA), strip(cardB));

  const solA = await call(ctx.sol, { wallet: H.BUYER, tier: 'supporter', email: EMAIL });
  const solB = await call(ctx.sol, { wallet: H.BUYER, tier: 'supporter', email: plain });
  assert.equal(JSON.stringify({ ...solA.body, orderId: 'x' }), JSON.stringify({ ...solB.body, orderId: 'x' }));

  const reqA = await call(ctx.gift, { kind: 'discount', email: EMAIL, tier: 'supporter' });
  const reqB = await call(ctx.gift, { kind: 'discount', email: plain, tier: 'supporter' });
  assert.equal(answer(reqA), answer(reqB));

  const badA = await call(ctx.card, cardBody({ code: '00000000' }));
  const badB = await call(ctx.card, cardBody({ email: plain, code: '00000000' }));
  assert.equal(answer(badA), answer(badB));
  const checkA = await call(ctx.gift, { kind: 'discount', email: EMAIL, tier: 'supporter', code: '00000000' });
  const checkB = await call(ctx.gift, { kind: 'discount', email: plain, tier: 'supporter', code: '00000000' });
  assert.equal(answer(checkA), answer(checkB));
});

test('a card order records the buyer wallet on the PaymentIntent', async () => {
  const ctx = await discountSetup(null);
  await call(ctx.card, cardBody());
  assert.equal(ctx.stripe.created[0].metadata.wallet, H.BUYER);
  assert.equal(ctx.stripe.created[0].metadata.orderId, 'ord-1');
});

// ---------------------------------------------------------------------------
// 3. A gift that was claimed but not minted can be retried with a new code
// ---------------------------------------------------------------------------

const giftBody = { email: EMAIL, tier: 'genesis', wallet: H.BUYER, name: 'Friend' };
const orderKeys = (world) => [...world.redis.m.keys()].filter((k) => /^order:[^:]+$/.test(k));

async function claimWithCode(gift, world, body) {
  world.redis.m.delete(`gift_code_sent:${EMAIL}`); // the one-minute spacing has passed
  const first = await call(gift, body);
  assert.equal(first.code, 202);
  const code = lastCode(world);
  return call(gift, { ...body, code });
}

test('a claimed gift that was not minted returns its existing order for the retry', async () => {
  const ctx = await discountSetup({ genesisPrice: 0 });
  const first = await claimWithCode(ctx.gift, ctx.world, giftBody);
  assert.equal(first.code, 200);
  const again = await claimWithCode(ctx.gift, ctx.world, giftBody);
  assert.equal(again.code, 200, JSON.stringify(again.body));
  assert.equal(again.body.orderId, first.body.orderId);
  assert.equal(orderKeys(ctx.world).length, 1);
});

test('a gift whose order was minted cannot be claimed again', async () => {
  const ctx = await discountSetup({ genesisPrice: 0 });
  const first = await claimWithCode(ctx.gift, ctx.world, giftBody);
  const key = `order:${first.body.orderId}`;
  await ctx.world.redis.set(key, JSON.stringify({ ...JSON.parse(await ctx.world.redis.get(key)), status: 'minted', used: true }));
  const again = await claimWithCode(ctx.gift, ctx.world, giftBody);
  assert.ok(again.code !== 200);
  assert.equal(orderKeys(ctx.world).length, 1);
});

test('the gift retry still needs the emailed code', async () => {
  const ctx = await discountSetup({ genesisPrice: 0 });
  await claimWithCode(ctx.gift, ctx.world, giftBody);
  const res = await call(ctx.gift, { ...giftBody, code: '00000000' });
  assert.equal(res.code, 403);
});

// ---------------------------------------------------------------------------
// 4. Resets work in test mode only
// ---------------------------------------------------------------------------

async function seedForReset(world, prefix) {
  await world.redis.set(`${prefix}mint_count:genesis`, '7');
  await world.redis.set(`${prefix}order:keep`, JSON.stringify({ orderId: 'keep', status: 'paid' }));
}

test('reset-counts and reset-all are refused outside test mode', async () => {
  const { world, config } = await setup(null);
  await seedForReset(world, '');
  for (const action of ['reset-counts', 'reset-all']) {
    const res = await call(config, { password: ADMIN, action });
    assert.equal(res.code, 403, action);
  }
  assert.equal(await world.redis.get('mint_count:genesis'), '7');
  assert.ok(await world.redis.get('order:keep'));
});

test('reset-counts and reset-all still need the password first', async () => {
  const { config } = await setup(null);
  assert.equal((await call(config, { password: 'nope', action: 'reset-all' })).code, 401);
});

test('reset-counts and reset-all work in test mode', async () => {
  setEnv({ ADMIN_PASSWORD: ADMIN });
  process.env.TEST_MODE = 'true';
  const world = makeWorld();
  global.fetch = world.fetch;
  const config = world.handler('api/config.js');
  await seedForReset(world, 'test:');
  assert.equal((await call(config, { password: ADMIN, action: 'reset-counts' })).code, 200);
  assert.equal(await world.redis.get('test:mint_count:genesis'), '0');
  assert.equal((await call(config, { password: ADMIN, action: 'reset-all' })).code, 200);
  assert.equal(await world.redis.get('test:order:keep'), null);
});

// ---------------------------------------------------------------------------
// 5. Every api file uses the reconnecting client
// ---------------------------------------------------------------------------

// Each connection is a new client; a client marked closed rejects every command, as a dropped connection does.
function reconnectingRedis(world) {
  const clients = [];
  const commands = ['get', 'set', 'del', 'incr', 'decr', 'expire', 'ttl', 'sIsMember', 'sAdd', 'sRem', 'sMembers', 'sCard', 'mGet', 'scan', 'zAdd', 'zRemRangeByScore', 'zRemRangeByRank', 'zRem', 'zCard', 'zRangeWithScores'];
  world.stubs.redis = {
    createClient() {
      const c = { isOpen: true, on() { return c; }, async connect() { return c; } };
      for (const m of commands) c[m] = async (...a) => { if (!c.isOpen) throw new Error('The client is closed'); return world.redis[m](...a); };
      clients.push(c);
      return c;
    }
  };
  return { closeAll: () => clients.forEach((c) => { c.isOpen = false; }), clients };
}

test('only lib/redisClient.js creates a Redis client, and every lib module loads as CommonJS', () => {
  const vm = require('node:vm');
  const Module = require('node:module');
  const files = ['api', 'lib'].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir))
    .filter((f) => f.endsWith('.js')).map((f) => `${dir}/${f}`));
  const code = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const creators = files.filter((rel) => /\bcreateClient\s*\(/.test(code(rel)));
  assert.deepEqual(creators, ['lib/redisClient.js']);
  for (const rel of files.filter((f) => f.startsWith('lib/'))) {
    assert.doesNotThrow(() => new vm.Script(Module.wrap(fs.readFileSync(path.join(ROOT, rel), 'utf8')), { filename: rel }), rel);
  }
});

test('oasis, config and sendEmail reconnect after the connection drops', async () => {
  const world = makeWorld();
  const conn = reconnectingRedis(world);
  setEnv({ ADMIN_PASSWORD: ADMIN, EMAIL_QUEUE_SECRET: 'q' });
  global.fetch = world.fetch;
  await world.redis.set('order:o1', JSON.stringify(paidOrder({ orderId: 'o1' })));
  await world.redis.set('order:o2', JSON.stringify(paidOrder({ orderId: 'o2' })));
  await world.redis.set('order:m1', JSON.stringify(paidOrder({ orderId: 'm1', status: 'minted', email: 'a@example.com' })));
  const oasis = world.handler('api/oasis.js');
  const config = world.handler('api/config.js');
  const sendEmail = world.handler('api/sendEmail.js');

  assert.equal((await call(oasis, { orderId: 'o1' })).code, 200);
  assert.equal((await call(config, { password: ADMIN })).code, 200);
  const resend = () => call(sendEmail, { action: 'resend-confirmation', orderId: 'm1', secret: 'q' });
  assert.equal((await resend()).code, 200);

  conn.closeAll();
  assert.equal((await call(oasis, { orderId: 'o2' })).code, 200);
  assert.equal((await call(config, { password: ADMIN })).code, 200);
  assert.equal((await resend()).code, 200);
});

test('the SOL price cache and the waitlist sign-up reconnect after the connection drops', async () => {
  const world = makeWorld();
  const conn = reconnectingRedis(world);
  setEnv();
  process.env.OWNER_NOTIFICATION_EMAIL = 'owner@example.com';
  global.fetch = world.fetch;
  await world.redis.set('sol:price:usd', '150');
  const solPrice = world.handler('lib/solPrice.js');
  const notify = world.handler('api/notify.js').createHandler({ wait: async () => {} });

  const signUp = async (email) => {
    assert.equal((await call(notify, { email, tier: 'core' })).code, 202);
    return call(notify, { email, tier: 'core', code: lastCode(world) });
  };
  assert.equal(await solPrice.getSolPriceUSD(), 150);
  assert.equal((await signUp('a@example.com')).code, 200);
  conn.closeAll();
  assert.equal(await solPrice.getSolPriceUSD(), 150);
  assert.equal((await signUp('b@example.com')).code, 200);
});

test('the owner notice shows the sign-up address and tier as text', async () => {
  const world = makeWorld();
  setEnv();
  process.env.OWNER_NOTIFICATION_EMAIL = 'owner@example.com';
  global.fetch = world.fetch;
  const notify = world.handler('api/notify.js').createHandler({ wait: async () => {} });
  const email = 'o\'neil@example.com';
  assert.equal((await call(notify, { email, tier: '<b>x</b>' })).code, 202);
  const res = await call(notify, { email, tier: '<b>x</b>', code: lastCode(world) });
  assert.equal(res.code, 200);
  const sent = JSON.stringify(world.mails[world.mails.length - 1].body.html);
  assert.ok(sent.includes('neil@example.com'));
  assert.ok(!sent.includes('<b>x'));
});

// ---------------------------------------------------------------------------
// 7. The admin order list scans every order and shows settled orders first
// ---------------------------------------------------------------------------

test('the admin order list reads every order key and puts paid and minted orders first', async () => {
  const { world, config } = await setup(null);
  const now = Date.now();
  for (let i = 0; i < 700; i++) {
    await world.redis.set(`order:p${i}`, JSON.stringify({ orderId: `p${i}`, status: 'pending', createdAt: now + i }));
  }
  const settled = ['paid', 'minting', 'mint_unknown', 'minted'];
  for (const [i, status] of settled.entries()) {
    await world.redis.set(`order:s${i}`, JSON.stringify({ orderId: `s${i}`, status, createdAt: 1000 + i }));
  }
  const res = await call(config, { password: ADMIN });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  const ids = res.body.orders.map((o) => o.orderId);
  for (const [i] of settled.entries()) assert.ok(ids.includes(`s${i}`), `s${i} is listed`);
  assert.deepEqual(res.body.orders.slice(0, 4).map((o) => o.status), settled);
  assert.equal(res.body.orderCount, 704);
  assert.ok(world.redis.scanCalls > 1, 'the scan follows the cursor');
});

test('every settled order is listed even when there are many', async () => {
  const { world, config } = await setup(null);
  for (let i = 0; i < 650; i++) {
    await world.redis.set(`order:x${i}`, JSON.stringify({ orderId: `x${i}`, status: 'paid', createdAt: i }));
  }
  const res = await call(config, { password: ADMIN });
  assert.equal(res.body.orders.filter((o) => o.status === 'paid').length, 650);
});

// ---------------------------------------------------------------------------
// 8. The dev workflow deploys the dev branch
// ---------------------------------------------------------------------------

test('the dev deploy workflow does not deploy another branch on a schedule', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy-dev.yml'), 'utf8');
  assert.doesNotMatch(yml, /^\s*schedule:/m);
  assert.match(yml, /ref:\s*dev\b/);
});
