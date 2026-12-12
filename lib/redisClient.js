let client = null;
let ready = null;

// Connects a new client. A failed connection is forgotten, so the next call starts again.
function connectClient() {
  const { createClient } = require('redis');
  const c = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
  c.on('error', (err) => console.error('Redis error:', err.message));
  client = c;
  ready = c.connect().then(
    () => c,
    (err) => {
      if (client === c) { client = null; ready = null; }
      throw err;
    }
  );
  return ready;
}

async function getRedis() {
  // reconnectStrategy is false, so a connection that dropped stays closed: replace the client.
  if (client && !client.isOpen) { client = null; ready = null; }
  return client ? ready : connectClient();
}

module.exports = { getRedis };
