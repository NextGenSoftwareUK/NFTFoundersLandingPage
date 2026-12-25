// Activation logs carry status and a short code only.
const test = require('node:test');
const assert = require('node:assert/strict');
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

const EMAIL = 'buyer@example.test';
const KEY = 'activation-key-0001';

async function activate(reply) {
  setEnv();
  const world = makeWorld();
  await world.redis.set(`avatar-activation:${KEY}`, JSON.stringify({ email: EMAIL, username: EMAIL, tempPassword: 'temp', verificationToken: 'v', avatarId: 'a1' }));
  global.fetch = async (url) => {
    const body = JSON.stringify(reply(String(url)));
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
  };
  const logs = [];
  console.log = console.warn = console.error = (...args) => logs.push(args.join(' '));
  const res = await call(world.handler('api/sendEmail.js'), { action: 'activate', email: EMAIL, key: KEY, newPassword: 'new-password-1' });
  return { res, logs: logs.join('\n') };
}

const assertTidy = (logs) => {
  for (const value of [EMAIL, KEY, 'SESSION-TOKEN', 'REPLY-TEXT']) assert.ok(!logs.includes(value), `log contains ${value}`);
};

test('a successful activation logs no address, key or reply text', async () => {
  const { res, logs } = await activate((url) => url.includes('authenticate')
    ? { result: { isError: false, message: 'REPLY-TEXT', result: { jwtToken: 'SESSION-TOKEN', email: EMAIL } } }
    : { result: { isError: false, result: { email: EMAIL, note: 'REPLY-TEXT' } } });
  assert.equal(res.code, 200);
  assertTidy(logs);
});

test('a refused sign-in logs the status and code only', async () => {
  let calls = 0;
  const { logs } = await activate((url) => {
    if (!url.includes('authenticate')) return { result: { isError: false } };
    calls += 1;
    return calls === 1
      ? { result: { result: { jwtToken: 'SESSION-TOKEN' } } }
      : { result: { isError: true, errorCode: 'BAD_LOGIN', message: `REPLY-TEXT ${EMAIL}` } };
  });
  assert.match(logs, /user auth status: 200 isError: true code: BAD_LOGIN/);
  assert.match(logs, /email auth status: 200 isError: true code: BAD_LOGIN/);
  assertTidy(logs);
});

test('a refused service sign-in does not repeat the reply', async () => {
  const { res, logs } = await activate(() => ({ result: { isError: true, message: `REPLY-TEXT ${EMAIL}` } }));
  assert.equal(res.code, 500);
  assertTidy(logs);
});

test('a failed password update logs the status and code, not the reply wording', async () => {
  const { res, logs } = await activate((url) => url.includes('authenticate')
    ? { result: { result: { jwtToken: 'SESSION-TOKEN' } } }
    : { result: { isError: true, errorCode: 'WEAK_PASSWORD', message: `REPLY-TEXT ${EMAIL}` } });
  assert.equal(res.code, 500);
  assert.match(logs, /password update failed: HTTP 200 code: WEAK_PASSWORD/);
  assertTidy(logs);
});
