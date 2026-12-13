// The buyer's avatar is created only for the email stored on the paid order, its activation record is saved
// when the avatar is registered, and the activation link reaches the buyer only by email: never in a response.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv } = require('./harness');

const realFetch = global.fetch;
const noPause = async () => {};
test.afterEach(() => { global.fetch = realFetch; });

const BUYER_EMAIL = 'buyer@example.com';
const OASIS = 'https://oasis.invalid';

const order = (over = {}) => ({
  orderId: 'o1', type: 'card', tier: 'supporter', status: 'paid', used: false, wallet: H.BUYER,
  email: BUYER_EMAIL, priceUSD: 149, createdAt: Date.now(), ...over
});

// A world whose OASIS client registers avatars. `registered` collects what the server asked for.
function setup(worldOpts) {
  setEnv();
  process.env.ADMIN_PASSWORD = 'admin-pass';
  const world = makeWorld(worldOpts);
  const registered = [];
  const verified = [];
  const existing = new Map();
  const Base = world.stubs['@oasisomniverse/web4-api'].OASISClient;
  world.stubs['@oasisomniverse/web4-api'] = {
    OASISClient: class extends Base {
      constructor(...a) {
        super(...a);
        this.avatar = {
          getByEmail: async ({ email }) => (existing.has(email) ? { result: existing.get(email) } : { statusCode: 404 }),
          register: async (req) => {
            registered.push(JSON.parse(JSON.stringify(req)));
            existing.set(req.Email, { avatarId: `av-${registered.length}`, username: req.Username });
            // WEB4 leaves the verification token out of the register answer; world.noToken models that.
            const raw = world.noToken ? { result: { avatarId: `av-${registered.length}` } } : { result: { verificationToken: `vt-${registered.length}` } };
            return { isError: false, result: { avatarId: `av-${registered.length}`, username: req.Username }, raw };
          },
          verifyEmail: async ({ token }) => { verified.push(token); return { isError: false }; }
        };
      }
    }
  };
  world.registered = registered;
  world.verified = verified;
  world.existing = existing;
  world.oasisCalls = [];
  world.fetch = async (url, init) => {
    const u = String(url);
    const body = init && init.body ? JSON.parse(init.body) : null;
    if (u.startsWith(OASIS)) {
      world.oasisCalls.push({ url: u, method: (init && init.method) || 'GET', body });
      const json = u.includes('/authenticate')
        ? { result: { isError: false, result: { jwtToken: 'jwt', username: 'u' } } }
        : { result: { isError: false, message: 'ok' } };
      return { ok: true, status: 200, text: async () => JSON.stringify(json), json: async () => json };
    }
    world.mails.push({ url: u, body });
    return { ok: true, status: 200, text: async () => '' };
  };
  global.fetch = world.fetch;
  return world;
}

async function send(handler, body, headers = {}) {
  const res = H.fakeRes();
  await handler({ method: 'POST', body, query: {}, headers: { 'x-real-ip': '203.0.113.5', ...headers } }, res);
  return res;
}
const put = (world, o) => world.redis.set(`order:${o.orderId}`, JSON.stringify(o));
const stored = async (world, id = 'o1') => JSON.parse(await world.redis.get(`order:${id}`));
const buyerMails = (world) => world.mails.filter((m) => m.url.includes('api.resend.com') && JSON.stringify(m.body.to) === JSON.stringify(BUYER_EMAIL));
const activationRecords = (world) => [...world.redis.m.entries()].filter(([k]) => k.startsWith('avatar-activation:'));
const linkIn = (mail) => /href="([^"]*activate[^"]*)"/.exec(mail.body.html);

test('the mint response never carries an activation key, link or raw provider answer', async () => {
  const world = setup();
  await put(world, order());
  const res = await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  assert.equal(res.code, 200);
  const key = activationRecords(world)[0][0].split(':')[1];
  const text = JSON.stringify(res.body);
  assert.ok(!text.includes(key), 'no key');
  assert.ok(!/activat/i.test(text), 'no activation field');
  assert.equal(res.body.result, undefined);
  assert.equal(res.body.mintTx, 'tx1');
});

test('an avatar is registered for the stored order email only, and its email is not marked verified at mint', async () => {
  const world = setup();
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1', payload: { MetaData: { email: 'victim@example.com' } }, email: 'victim@example.com' });
  assert.equal(world.registered.length, 1);
  assert.equal(world.registered[0].Email, BUYER_EMAIL);
  assert.deepEqual(world.verified, []);
});

test('the activation record is saved at registration, holds no password, and the link is emailed to the buyer only', async () => {
  const world = setup();
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  const [[recordKey, raw]] = activationRecords(world);
  const record = JSON.parse(raw);
  assert.equal(record.email, BUYER_EMAIL);
  assert.equal(record.verificationToken, 'vt-1');
  assert.equal(record.avatarId, 'av-1');
  assert.ok(!('tempPassword' in record));
  const password = world.registered[0].Password;
  for (const v of world.redis.m.values()) assert.ok(!v.includes(password), 'the registration password is stored nowhere');
  const mails = buyerMails(world);
  assert.equal(mails.length, 1);
  const link = linkIn(mails[0]);
  assert.ok(link, 'the confirmation has an activation link');
  assert.ok(link[1].includes(encodeURIComponent(recordKey.split(':')[1])) || link[1].includes(recordKey.split(':')[1]));
  assert.ok(link[1].includes('email=buyer%40example.com'));
});

test('an avatar created on a failed attempt gets its link once the order is minted', async () => {
  const world = setup({ failMints: 1, failStatus: 400 });
  await put(world, order());
  const handler = world.handler('api/oasis.js');
  const first = await send(handler, { orderId: 'o1' });
  assert.equal(first.code, 500);
  assert.equal(activationRecords(world).length, 1, 'the record exists after the failed attempt');
  assert.equal(buyerMails(world).length, 0);
  const second = await send(handler, { orderId: 'o1' });
  assert.equal(second.code, 200);
  assert.equal(world.registered.length, 1, 'no second avatar');
  const mails = buyerMails(world);
  assert.equal(mails.length, 1);
  assert.ok(linkIn(mails[0]));
});

test('an avatar created on an attempt with an unknown outcome gets its link on the admin retry', async () => {
  const world = setup({ throwMints: 1 });
  await put(world, order());
  const handler = world.handler('api/oasis.js');
  assert.equal((await send(handler, { orderId: 'o1' })).code, 202);
  assert.equal(buyerMails(world).length, 0);
  await world.redis.set('order:o1', JSON.stringify({ ...(await stored(world)), mintUnknownAt: 1, mintStartedAt: 1 }));
  await world.redis.del('mintlock:o1');
  const retry = await send(handler, { action: 'retry-mint', password: 'admin-pass', orderId: 'o1' });
  assert.equal(retry.code, 200, JSON.stringify(retry.body));
  const mails = buyerMails(world);
  assert.equal(mails.length, 1);
  assert.ok(linkIn(mails[0]));
  assert.ok(!/activat.*key/i.test(JSON.stringify(retry.body)));
});

test('an admin mark-minted sends the link for an avatar created on an unknown attempt', async () => {
  const world = setup({ throwMints: 1 });
  await put(world, order());
  assert.equal((await send(world.handler('api/oasis.js'), { orderId: 'o1' })).code, 202);
  await world.redis.del('mintlock:o1'); // the admin has checked the chain, after the lock time
  const res = await send(world.handler('api/config.js'), { password: 'admin-pass', action: 'mark-minted', orderId: 'o1', mintTx: 'tx-chain' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(res.body.confirmation, 'sent');
  assert.ok(linkIn(buyerMails(world)[0]));
});

test('an existing avatar gets no activation record or link', async () => {
  const world = setup();
  world.existing.set(BUYER_EMAIL, { avatarId: 'av-existing' });
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  assert.equal(world.registered.length, 0);
  assert.equal(activationRecords(world).length, 0);
  assert.equal(linkIn(buyerMails(world)[0]), null);
});

test('resend-activation changes no password and uses no platform login', async () => {
  const world = setup();
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  world.mails.length = 0;
  const sendEmail = world.handler('api/sendEmail.js').createHandler({ wait: noPause });
  const res = await send(sendEmail, { action: 'resend-activation', email: BUYER_EMAIL });
  assert.equal(res.code, 200);
  assert.deepEqual(world.oasisCalls, []);
  const mails = buyerMails(world);
  assert.equal(mails.length, 1);
  assert.ok(linkIn(mails[0]));
});

test('resend-activation sends only to the stored email, only for a minted order, and says nothing about other addresses', async () => {
  const world = setup();
  await put(world, order());
  const sendEmail = world.handler('api/sendEmail.js').createHandler({ wait: noPause });
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  world.mails.length = 0;
  const other = await send(sendEmail, { action: 'resend-activation', email: 'someone-else@example.com' });
  assert.equal(other.code, 200);
  assert.equal(world.mails.length, 0);
  const upper = await send(sendEmail, { action: 'resend-activation', email: 'Buyer@Example.com' });
  assert.equal(upper.code, 200);
  assert.equal(buyerMails(world).length, 1);
  // An order that is not minted gets nothing.
  const o = JSON.parse(await world.redis.get('order:o1'));
  await world.redis.set('order:o1', JSON.stringify({ ...o, status: 'mint_unknown', used: false }));
  world.mails.length = 0;
  await send(sendEmail, { action: 'resend-activation', email: BUYER_EMAIL }, { 'x-real-ip': '198.51.100.8' });
  assert.equal(world.mails.length, 0);
});

test('resend-activation is limited per email and per address', async () => {
  const world = setup();
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  const sendEmail = world.handler('api/sendEmail.js').createHandler({ wait: noPause });
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await send(sendEmail, { action: 'resend-activation', email: BUYER_EMAIL }, { 'x-real-ip': `198.51.100.${i}` })).code);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  const byIp = [];
  for (let i = 0; i < 7; i++) byIp.push((await send(sendEmail, { action: 'resend-activation', email: `n${i}@example.com` }, { 'x-real-ip': '192.0.2.4' })).code);
  assert.equal(byIp[5], 429);
});

test('redeeming the emailed key verifies the email, sets the password, and uses the key once', async () => {
  const world = setup();
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  const [[recordKey]] = activationRecords(world);
  const key = recordKey.split(':')[1];
  const sendEmail = world.handler('api/sendEmail.js').createHandler({ wait: noPause });
  const wrong = await send(sendEmail, { action: 'activate', email: 'victim@example.com', key, newPassword: 'a-new-password' });
  assert.equal(wrong.code, 403);
  assert.deepEqual(world.oasisCalls, []);
  const ok = await send(sendEmail, { action: 'activate', email: BUYER_EMAIL, key, newPassword: 'a-new-password' });
  assert.equal(ok.code, 200, JSON.stringify(ok.body));
  const urls = world.oasisCalls.map((c) => c.url);
  assert.ok(urls.some((u) => u.includes('/api/avatar/verify-email') && u.includes('token=vt-1')));
  assert.ok(urls.some((u) => u.includes('/api/Avatar/update-by-id/av-1')));
  assert.equal(await world.redis.get(`avatar-activation:${key}`), null);
  const again = await send(sendEmail, { action: 'activate', email: BUYER_EMAIL, key, newPassword: 'a-new-password' });
  assert.equal(again.code, 404);
});

test('nothing logged holds an activation key, a password, a client secret or a full email', async () => {
  const world = setup();
  await put(world, order());
  const lines = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => lines.push(a.map((x) => (x && x.stack) || (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' '));
  try {
    await send(world.handler('api/oasis.js'), { orderId: 'o1' });
    const [[recordKey]] = activationRecords(world);
    const key = recordKey.split(':')[1];
    const sendEmail = world.handler('api/sendEmail.js').createHandler({ wait: noPause });
    await send(sendEmail, { action: 'activate', email: BUYER_EMAIL, key, newPassword: 'a-new-password-xyz' });
    await send(sendEmail, { action: 'activate', email: BUYER_EMAIL, key: 'no-such-key', newPassword: 'a-new-password-xyz' });
    await send(sendEmail, { action: 'resend-activation', email: BUYER_EMAIL });
    const log = lines.join('\n');
    assert.ok(!log.includes(key), 'key');
    assert.ok(!log.includes('a-new-password-xyz'), 'password');
    assert.ok(!log.includes(world.registered[0].Password), 'registration password');
    assert.ok(!log.includes(BUYER_EMAIL), 'full email');
    assert.ok(!log.includes(H.BUYER), 'full wallet');
  } finally { Object.assign(console, saved); }
});

test('an avatar registered without a verification token is verified through the platform route when its key is redeemed', async () => {
  const world = setup();
  world.noToken = true;
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  const [[recordKey, raw]] = activationRecords(world);
  assert.equal(JSON.parse(raw).verificationToken, null);
  const key = recordKey.split(':')[1];
  const ok = await send(world.handler('api/sendEmail.js'), { action: 'activate', email: BUYER_EMAIL, key, newPassword: 'a-new-password' });
  assert.equal(ok.code, 200, JSON.stringify(ok.body));
  const verify = world.oasisCalls.find((c) => c.url === `${OASIS}/api/avatar/av-1/verify`);
  assert.ok(verify, JSON.stringify(world.oasisCalls.map((c) => c.url)));
  assert.equal(verify.method, 'POST');
  const update = world.oasisCalls.findIndex((c) => c.url.includes('/api/Avatar/update-by-id/av-1'));
  assert.ok(update > world.oasisCalls.indexOf(verify), 'the email is verified before the password is set');
  assert.equal(await world.redis.get(`avatar-activation:${key}`), null);
});

test('when the email cannot be verified, no password is set and the key stays usable', async () => {
  const world = setup();
  world.noToken = true;
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  const [[recordKey]] = activationRecords(world);
  const key = recordKey.split(':')[1];
  const base = world.fetch;
  global.fetch = async (url, init) => {
    if (String(url).endsWith('/verify')) {
      world.oasisCalls.push({ url: String(url), method: init.method });
      return { ok: false, status: 401, text: async () => JSON.stringify({ result: { isError: true, message: 'Unauthorized' } }) };
    }
    return base(url, init);
  };
  const res = await send(world.handler('api/sendEmail.js'), { action: 'activate', email: BUYER_EMAIL, key, newPassword: 'a-new-password' });
  assert.equal(res.code, 500);
  assert.ok(!world.oasisCalls.some((c) => c.url.includes('/update-by-id/')), 'no password was set');
  assert.ok(await world.redis.get(`avatar-activation:${key}`), 'the key is kept for another try');
});

test('an older record without its order still needs its stored token', async () => {
  const world = setup();
  await world.redis.set('avatar-activation:older-key', JSON.stringify({
    email: BUYER_EMAIL, username: 'founder-abc', avatarId: 'av-old', verificationToken: '', testMode: false, createdAt: 1
  }));
  const res = await send(world.handler('api/sendEmail.js'), { action: 'activate', email: BUYER_EMAIL, key: 'older-key', newPassword: 'a-new-password' });
  assert.equal(res.code, 500);
  assert.deepEqual(world.oasisCalls, []);
});

test('resend-activation answers after the same time whether or not it emails a link', async () => {
  const world = setup();
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  world.mails.length = 0;
  let clock = 1_000_000;
  const base = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes('api.resend.com')) clock += 400; // sending the email takes 400 ms
    return base(url, init);
  };
  const sendEmail = world.handler('api/sendEmail.js').createHandler({ now: () => clock, wait: async (ms) => { clock += ms; } });
  const took = [];
  for (const email of [BUYER_EMAIL, 'nobody@example.com']) {
    const start = clock;
    assert.equal((await send(sendEmail, { action: 'resend-activation', email }, { 'x-real-ip': '198.51.100.20' })).code, 200);
    took.push(clock - start);
  }
  assert.equal(buyerMails(world).length, 1);
  assert.equal(took[1], took[0]);
});

test('resend-activation answers the same when the email cannot be sent now', async () => {
  const world = setup();
  await put(world, order());
  await send(world.handler('api/oasis.js'), { orderId: 'o1' });
  const base = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes('api.resend.com')) throw new Error('mail service unreachable');
    return base(url, init);
  };
  const quietWarn = console.warn; const quietError = console.error;
  console.warn = console.error = () => {};
  try {
    const sendEmail = world.handler('api/sendEmail.js').createHandler({ wait: async () => {} });
    const res = await send(sendEmail, { action: 'resend-activation', email: BUYER_EMAIL });
    assert.equal(res.code, 200);
    assert.deepEqual(res.body, { success: true });
  } finally { console.warn = quietWarn; console.error = quietError; }
});
