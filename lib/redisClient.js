let client = null;
let ready = null;

async function getRedis() {
  if (!client) {
    const { createClient } = require('redis');
    client = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
    client.on('error', (err) => console.error('Redis error:', err.message));
  }
  if (!ready) ready = client.connect();
  await ready;
  return client;
}

module.exports = { getRedis };
