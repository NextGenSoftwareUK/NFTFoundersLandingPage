// Failed admin attempts are limited: past ten from one address inside fifteen minutes the address is
// locked out, even for the right password, and the lock grows with repeats.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { makeWorld, setEnv } = require('./harness');

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

const PASSWORD = 'correct-horse-battery';

function setup() {
  setEnv();
  process.env.ADMIN_PASSWORD = PASSWORD;
  const world = makeWorld();
  global.fetch = world.fetch;
  return { world, config: world.handler('api/config.js'), oasis: world.handler('api/oasis.js') };
}

async function send(handler, body, ip = '203.0.113.5') {
  const res = H.fakeRes();
  await handler({ method: 'POST', body, query: {}, headers: { 'x-real-ip': ip } }, res);
  return res;
}

test('the eleventh wrong attempt from one address is refused even with the right password', async () => {
  const { config } = setup();
  for (let i = 0; i < 10; i++) assert.equal((await send(config, { password: `wrong-${i}` })).code, 401);
  const locked = await send(config, { password: PASSWORD });
  assert.equal(locked.code, 429);
  assert.ok(Number(locked.headers['Retry-After']) > 0);
});

test('the right password still works for an address that has failed fewer than ten times', async () => {
  const { config } = setup();
  for (let i = 0; i < 9; i++) await send(config, { password: `wrong-${i}` });
  assert.equal((await send(config, { password: PASSWORD })).code, 200);
});

test('a lock on one address does not lock another address', async () => {
  const { config } = setup();
  for (let i = 0; i < 10; i++) await send(config, { password: `wrong-${i}` });
  assert.equal((await send(config, { password: PASSWORD }, '198.51.100.9')).code, 200);
});

test('failures from many addresses lock the check for everyone', async () => {
  const { config } = setup();
  for (let i = 0; i < 60; i++) await send(config, { password: `wrong-${i}` }, `192.0.2.${i}`);
  assert.equal((await send(config, { password: PASSWORD }, '198.51.100.77')).code, 429);
});

test('the lock lasts longer each time an address is locked again', async () => {
  const { config, world } = setup();
  const lockFor = async () => {
    for (let i = 0; i < 10; i++) await send(config, { password: `wrong-${i}` });
    const res = await send(config, { password: PASSWORD });
    return Number(res.headers['Retry-After']);
  };
  const first = await lockFor();
  for (const k of [...world.redis.m.keys()].filter((k) => k.includes(':lock:'))) await world.redis.del(k);
  world.redis.zs.clear();
  const second = await lockFor();
  assert.ok(second > first, `${second} > ${first}`);
});

test('the retry-mint route shares the same limit', async () => {
  const { oasis } = setup();
  for (let i = 0; i < 10; i++) await send(oasis, { action: 'retry-mint', password: `wrong-${i}`, orderId: 'x' });
  const res = await send(oasis, { action: 'retry-mint', password: PASSWORD, orderId: 'x' });
  assert.equal(res.code, 429);
});

test('a failed attempt is logged without the password', async () => {
  const { config } = setup();
  const lines = [];
  const saved = console.warn;
  console.warn = (...a) => lines.push(a.join(' '));
  try { await send(config, { password: 'secret-guess-123' }); } finally { console.warn = saved; }
  assert.ok(lines.some((l) => /failed attempt/.test(l)));
  assert.ok(!lines.join('\n').includes('secret-guess-123'));
});

test('an unset admin password refuses every request', async () => {
  const { config } = setup();
  delete process.env.ADMIN_PASSWORD;
  assert.equal((await send(config, { password: '' })).code, 500);
  assert.equal((await send(config, { password: undefined })).code, 500);
});

test('a burst of parallel wrong attempts from one address is judged at most ten times', async () => {
  const { config } = setup();
  const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => send(config, { password: `wrong-${i}` })));
  const judged = burst.filter((r) => r.code === 401).length;
  assert.ok(judged <= 10, `${judged} guesses were checked`);
  assert.ok(burst.every((r) => r.code === 401 || r.code === 429));
  assert.equal((await send(config, { password: PASSWORD })).code, 429);
});

test('right passwords are not counted as failures', async () => {
  const { config } = setup();
  for (let i = 0; i < 25; i++) assert.equal((await send(config, { password: PASSWORD })).code, 200);
  for (let i = 0; i < 9; i++) await send(config, { password: `wrong-${i}` });
  assert.equal((await send(config, { password: PASSWORD })).code, 200);
});
