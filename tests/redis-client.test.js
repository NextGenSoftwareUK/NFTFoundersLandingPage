// lib/redisClient.js against a stand-in for the redis package. Nothing connects anywhere.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const MODULE = path.join(__dirname, '..', 'lib', 'redisClient.js');

// Each created client takes the next connect outcome: 'ok' or 'fail'.
const fake = { outcomes: [], clients: [] };
class FakeClient {
  constructor(opts) { this.opts = opts; this.isOpen = false; this.connects = 0; }
  on() { return this; }
  async connect() {
    this.connects++;
    this.isOpen = true; // node-redis reports the socket as open while it connects
    await new Promise((r) => setImmediate(r));
    if ((fake.outcomes.shift() || 'ok') === 'fail') { this.isOpen = false; throw new Error('connect ECONNREFUSED'); }
    return this;
  }
  drop() { this.isOpen = false; } // reconnectStrategy is false, so a lost connection stays closed
}
const redisStub = { createClient: (opts) => { const c = new FakeClient(opts); fake.clients.push(c); return c; } };

const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'redis' ? 'stub:redis' : resolve.call(this, request, ...rest);
};
require.cache['stub:redis'] = { id: 'stub:redis', filename: 'stub:redis', loaded: true, exports: redisStub };

function freshModule() {
  delete require.cache[require.resolve(MODULE)];
  return require(MODULE);
}

test.beforeEach(() => { fake.outcomes = []; fake.clients = []; });

test('a failed connection is retried on the next call', async () => {
  const { getRedis } = freshModule();
  fake.outcomes = ['fail', 'ok'];
  const saved = console.error;
  console.error = () => {};
  try {
    await assert.rejects(getRedis(), /ECONNREFUSED/);
  } finally {
    console.error = saved;
  }
  const client = await getRedis();
  assert.equal(client.isOpen, true);
  assert.equal(fake.clients.reduce((n, c) => n + c.connects, 0), 2);
});

test('a client whose connection closed is replaced by a connected one', async () => {
  const { getRedis } = freshModule();
  const first = await getRedis();
  first.drop();
  const next = await getRedis();
  assert.equal(next.isOpen, true);
  assert.notEqual(next, first);
});

test('concurrent callers share one connection', async () => {
  const { getRedis } = freshModule();
  const [a, b] = await Promise.all([getRedis(), getRedis()]);
  assert.equal(a, b);
  assert.equal(fake.clients.length, 1);
  assert.equal(await getRedis(), a);
});
