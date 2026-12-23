process.env.SALES_PAUSED = 'false'; // these tests cover the open shop
// Emailed codes (gift claims and discounts): no answer, and no sequence of answers, shows whether an address
// has a gift or a discount. The real api handler runs with stubbed redis and fetch (see harness.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require('./helpers');
const { makeWorld, setEnv, call } = require('./harness');

const ROOT = process.env.APP_ROOT || path.join(__dirname, '..');
const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

const QUALIFIES = 'friend@example.com';
const PLAIN = 'nobody@example.com';
const WRONG = '00000000';
const noPause = async () => {}; // code requests are answered after a fixed pause; the route tests skip it

async function giftRoute() {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  await world.redis.set(`waitlist:meta:${QUALIFIES}`, JSON.stringify({ supporterPrice: 100, genesisPrice: 0 }));
  return world.handler('api/gift-order.js').createHandler({ wait: noPause });
}

const KINDS = [
  ['discount', { kind: 'discount', tier: 'supporter' }],
  ['gift', { tier: 'genesis', wallet: H.BUYER }]
];

for (const [kind, base] of KINDS) {
  test(`a ${kind} code request takes as long whether or not a code is emailed`, async () => {
    const { claimGift } = require(path.join(ROOT, 'lib', 'gift.js'));
    const redis = new H.FakeRedis();
    await redis.set(`waitlist:meta:${QUALIFIES}`, JSON.stringify({ supporterPrice: 100, genesisPrice: 0 }));
    let clock = 1_000_000;
    const sent = [];
    const deps = {
      redis, prefix: '',
      now: () => clock,
      wait: async (ms) => { clock += ms; },
      sendMail: async (mail) => { sent.push(mail.to); clock += 400; } // sending the email takes 400 ms
    };
    const took = [];
    for (const email of [QUALIFIES, PLAIN]) {
      const start = clock;
      const res = await claimGift({ ...deps, body: { ...base, email } });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      took.push(clock - start);
    }
    assert.deepEqual(sent, [QUALIFIES]);
    assert.equal(took[1], took[0]);
  });

  test(`after too many wrong ${kind} codes, asking for a new code changes the next answer the same way for every address`, async () => {
    const gift = await giftRoute();
    const answers = [];
    for (const email of [QUALIFIES, PLAIN]) {
      const body = { ...base, email };
      for (let i = 0; i < 6; i++) await call(gift, { ...body, code: WRONG });
      assert.equal((await call(gift, { ...body, code: WRONG })).code, 429);
      assert.equal((await call(gift, body)).code, 202);
      const next = await call(gift, { ...body, code: WRONG });
      answers.push([next.code, next.body]);
    }
    assert.deepEqual(answers[1], answers[0]);
  });
}

test('the code route answers an address with nothing to claim only after the answer time', async () => {
  const { CODE_ANSWER_MS } = require(path.join(ROOT, 'lib', 'emailCode.js'));
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  const route = world.handler('api/gift-order.js'); // the deployed route, with its real pause
  const start = Date.now();
  const res = await call(route, { kind: 'discount', tier: 'supporter', email: PLAIN });
  assert.equal(res.code, 202);
  assert.ok(Date.now() - start >= CODE_ANSWER_MS - 50, `answered after ${Date.now() - start} ms`);
});

test('a SOL order that fails for want of a SOL price keeps the discount code for the next attempt', async () => {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  await world.redis.set(`waitlist:meta:${QUALIFIES}`, JSON.stringify({ supporterPrice: 100 }));
  const route = world.handler('api/gift-order.js').createHandler({ wait: noPause });
  assert.equal((await call(route, { kind: 'discount', tier: 'supporter', email: QUALIFIES })).code, 202);
  const code = /\b(\d{8})\b/.exec(JSON.stringify(world.mails[world.mails.length - 1].body))[1];

  const { createSolOrder } = require(path.join(ROOT, 'lib', 'orders.js'));
  let n = 0;
  const order = (price) => createSolOrder({
    redis: world.redis, prefix: '', treasury: H.TREASURY, uuid: () => `sol-${++n}`, getSolPriceUSD: async () => price,
    body: { wallet: H.BUYER, tier: 'supporter', email: QUALIFIES, code }
  });
  assert.equal((await order(null)).status, 500); // the price feed is down
  const retry = await order(100);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.priceUSD, 100);
});
