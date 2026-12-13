// The email queue runs only for the scheduled job: Authorization: Bearer <CRON_SECRET>, checked once,
// and every request is refused while CRON_SECRET is not set.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv } = require('./harness');

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

const SECRET = 'cron-secret-value';
const queued = (to) => JSON.stringify({ payload: { from: 'a@example.invalid', to, subject: 's', html: 'h' }, queuedAt: 1, attempts: 0 });

async function setup({ cronSecret = SECRET } = {}) {
  setEnv();
  if (cronSecret === null) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = cronSecret;
  const world = makeWorld();
  world.redis.rPop = async (k) => { const q = world.redis.queue || []; return q.shift() || null; };
  world.redis.lPush = async (k, v) => { (world.redis.queue ||= []).push(v); return 1; };
  world.redis.lLen = async () => (world.redis.queue || []).length;
  world.redis.queue = [queued('buyer@example.com')];
  global.fetch = world.fetch;
  return { world, handler: world.handler('api/sendEmail.js') };
}

async function send(handler, { method = 'GET', body, headers = {} } = {}) {
  const res = H.fakeRes();
  await handler({ method, body, query: {}, headers: { 'x-real-ip': '203.0.113.5', ...headers } }, res);
  return res;
}
const sentMails = (world) => world.mails.filter((m) => m.url.includes('api.resend.com'));

test('the scheduled GET with the bearer secret drains the queue', async () => {
  const { world, handler } = await setup();
  const res = await send(handler, { headers: { authorization: `Bearer ${SECRET}` } });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(res.body.sent, 1);
  assert.equal(sentMails(world).length, 1);
});

test('a GET without the bearer secret, or with a wrong one, sends nothing', async () => {
  const { world, handler } = await setup();
  assert.equal((await send(handler)).code, 401);
  assert.equal((await send(handler, { headers: { authorization: 'Bearer nope' } })).code, 401);
  assert.equal((await send(handler, { headers: { authorization: SECRET } })).code, 401);
  assert.equal(sentMails(world).length, 0);
});

test('the secret in the query string or body is not accepted', async () => {
  const { world, handler } = await setup();
  const res = H.fakeRes();
  await handler({ method: 'GET', body: undefined, query: { secret: SECRET }, headers: {} }, res);
  assert.equal(res.code, 401);
  const post = await send(handler, { method: 'POST', body: { action: 'process-email-queue', secret: SECRET } });
  assert.equal(post.code, 401);
  assert.equal(sentMails(world).length, 0);
});

test('with CRON_SECRET unset every queue request is refused and nothing is sent', async () => {
  const { world, handler } = await setup({ cronSecret: null });
  assert.equal((await send(handler)).code, 500);
  assert.equal((await send(handler, { headers: { authorization: 'Bearer ' } })).code, 500);
  assert.equal((await send(handler, { headers: { authorization: 'Bearer undefined' } })).code, 500);
  assert.equal((await send(handler, { method: 'POST', body: { action: 'process-email-queue' } })).code, 500);
  assert.equal(sentMails(world).length, 0);
  assert.equal(world.redis.queue.length, 1);
});

test('the queue action over POST needs the same bearer secret', async () => {
  const { world, handler } = await setup();
  assert.equal((await send(handler, { method: 'POST', body: { action: 'process-email-queue' } })).code, 401);
  const ok = await send(handler, { method: 'POST', body: { action: 'process-email-queue' }, headers: { authorization: `Bearer ${SECRET}` } });
  assert.equal(ok.code, 200);
  assert.equal(sentMails(world).length, 1);
});

test('repeated wrong queue secrets from one address are locked out', async () => {
  const { handler } = await setup();
  for (let i = 0; i < 10; i++) await send(handler, { headers: { authorization: `Bearer wrong-${i}` } });
  assert.equal((await send(handler, { headers: { authorization: `Bearer ${SECRET}` } })).code, 429);
});
