// Emailed codes (gift claims and discounts): no answer, and no sequence of answers, shows whether an address
// has a gift or a discount. The real api handler runs with stubbed redis and fetch (see harness.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv, call } = require('./harness');

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

const QUALIFIES = 'friend@example.com';
const PLAIN = 'nobody@example.com';
const WRONG = '00000000';

async function giftRoute() {
  setEnv();
  const world = makeWorld();
  global.fetch = world.fetch;
  await world.redis.set(`waitlist:meta:${QUALIFIES}`, JSON.stringify({ supporterPrice: 100, genesisPrice: 0 }));
  return world.handler('api/gift-order.js');
}

const KINDS = [
  ['discount', { kind: 'discount', tier: 'supporter' }],
  ['gift', { tier: 'genesis', wallet: H.BUYER }]
];

for (const [kind, base] of KINDS) {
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
