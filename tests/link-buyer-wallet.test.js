// The buyer's wallet is linked to the buyer's avatar for SolanaOASIS before the mint, so WEB4 accepts it as the
// SendToAddressAfterMinting. A refused link stops the order before any mint request: nothing is minted and the
// order goes back to 'paid' (the same state as every failure before the mint request), with the reason saved.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv } = require('./harness');

const BUYER_EMAIL = 'buyer@example.com';
const LINK_PATH = 'api/keys/link-provider-wallet-address-to-avatar-by-id';
const ZERO_GUID = '00000000-0000-0000-0000-000000000000';

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

const order = (over = {}) => ({
  orderId: 'o1', type: 'card', tier: 'supporter', status: 'paid', used: false, wallet: H.BUYER,
  email: BUYER_EMAIL, priceUSD: 149, createdAt: Date.now(), ...over
});

function setup(worldOpts) {
  setEnv();
  const world = makeWorld(worldOpts);
  const existing = new Map();
  const Base = world.stubs['@oasisomniverse/web4-api'].OASISClient;
  world.stubs['@oasisomniverse/web4-api'] = {
    OASISClient: class extends Base {
      constructor(...a) {
        super(...a);
        this.avatar = {
          getByEmail: async ({ email }) => (existing.has(email) ? { result: existing.get(email) } : { statusCode: 404 }),
          register: async (req) => {
            world.calls.push('register');
            existing.set(req.Email, { avatarId: 'av-new', username: req.Username });
            return { isError: false, result: { avatarId: 'av-new', username: req.Username }, raw: { result: { verificationToken: 'vt' } } };
          },
          verifyEmail: async () => ({ isError: false })
        };
      }
    }
  };
  world.existing = existing;
  global.fetch = world.fetch;
  return world;
}
const send = async (world, body) => {
  const res = H.fakeRes();
  await world.handler('api/oasis.js')({ method: 'POST', body, query: {}, headers: { 'x-real-ip': '203.0.113.5' } }, res);
  return res;
};
const put = (world, o) => world.redis.set(`order:${o.orderId}`, JSON.stringify(o));
const stored = async (world) => JSON.parse(await world.redis.get('order:o1'));

test('a new avatar gets the order wallet linked for SolanaOASIS, then the mint is sent', async () => {
  const world = setup();
  await put(world, order());
  const res = await send(world, { orderId: 'o1' });
  assert.equal(res.code, 200);
  assert.deepEqual(world.calls, ['register', 'link', 'mint'], 'register, then link, then mint');
  assert.equal(world.links.length, 1);
  const [link] = world.links;
  assert.equal(link.verb, 'POST');
  assert.equal(link.path, LINK_PATH);
  assert.deepEqual(link.body, { WalletId: ZERO_GUID, AvatarId: 'av-new', ProviderType: 'SolanaOASIS', WalletAddress: H.BUYER });
  assert.equal(world.mints[0].SendToAddressAfterMinting, H.BUYER);
  assert.equal(world.mints[0].SendToAvatarAfterMintingId, 'av-new');
  assert.equal(world.mints[0].MintedByAvatarId, 'av-new');
});

test('an existing avatar gets the order wallet linked by the platform (Wizard) session, then the mint is sent', async () => {
  const world = setup();
  world.existing.set(BUYER_EMAIL, { avatarId: 'av-old', username: 'old' });
  await put(world, order());
  const res = await send(world, { orderId: 'o1' });
  assert.equal(res.code, 200);
  assert.deepEqual(world.calls, ['link', 'mint'], 'no registration, link before mint');
  const [link] = world.links;
  assert.equal(link.token, undefined, 'the SDK session (the platform login) is used, not another token');
  assert.equal(link.body.AvatarId, 'av-old');
  assert.equal(link.body.WalletAddress, H.BUYER);
  assert.equal(world.mints[0].SendToAvatarAfterMintingId, 'av-old');
});

test('a refused link sends no mint, returns the order to paid and saves the WEB4 message', async () => {
  const world = setup();
  world.linkAnswer = { isError: true, message: 'Unauthorized. You can only manage keys for your own avatar.', statusCode: 200 };
  world.existing.set(BUYER_EMAIL, { avatarId: 'av-old', username: 'old' });
  await put(world, order());
  const res = await send(world, { orderId: 'o1' });
  assert.equal(res.code, 500);
  assert.equal(world.mints.length, 0, 'no mint request');
  assert.ok(!world.calls.includes('mint'));
  const o = await stored(world);
  assert.equal(o.status, 'paid');
  assert.equal(o.used, false);
  assert.match(o.lastMintError, /Unauthorized\. You can only manage keys for your own avatar\./);
  assert.equal(await world.redis.get('mintlock:o1'), null, 'the lock is released');
});

test('no buyer avatar resolved: nothing is minted under the platform avatar, the order goes back to paid with the reason kept', async () => {
  // No avatar is found for the order email, and the test double refuses registration.
  setEnv();
  const world = makeWorld({ buyerAvatarId: null });
  global.fetch = world.fetch;
  await put(world, order());
  const res = await send(world, { orderId: 'o1' });
  assert.equal(res.code, 500);
  assert.equal(world.mints.length, 0, 'no mint request, so no mint to the platform avatar');
  assert.equal(world.links.length, 0, 'nothing is linked');
  const o = await stored(world);
  assert.equal(o.status, 'paid');
  assert.equal(o.used, false);
  assert.match(o.lastMintError, /no buyer avatar/i);
  assert.equal(await world.redis.get('mint_count:supporter'), '0', 'the supply place is released');
  assert.equal(await world.redis.get('mintlock:o1'), null, 'the lock is released');
});

test('an order without an email is refused before the lock or a supply place is taken', async () => {
  const world = setup();
  await put(world, order({ email: null }));
  const res = await send(world, { orderId: 'o1' });
  assert.equal(res.code, 400);
  assert.match(res.body.error, /email/i);
  assert.equal(world.mints.length, 0);
  assert.equal(world.links.length, 0);
  assert.equal(await world.redis.get('mint_count:supporter'), null, 'no supply place was taken');
  assert.equal(await world.redis.get('mintlock:o1'), null, 'no lock was taken');
  const o = await stored(world);
  assert.equal(o.status, 'paid');
  assert.equal(o.mintStartedAt, undefined);
});

test('a refused link keeps no full wallet address in the saved reason', async () => {
  const world = setup();
  world.linkAnswer = { isError: true, message: `The wallet address ${H.BUYER} is not a valid Solana address.`, statusCode: 200 };
  world.existing.set(BUYER_EMAIL, { avatarId: 'av-old', username: 'old' });
  await put(world, order());
  const res = await send(world, { orderId: 'o1' });
  assert.equal(res.code, 500);
  assert.equal(world.mints.length, 0);
  const o = await stored(world);
  assert.ok(!o.lastMintError.includes(H.BUYER), 'the wallet is masked in the reason (it is also what the log line shows)');
  assert.match(o.lastMintError, /not a valid Solana address/);
});
