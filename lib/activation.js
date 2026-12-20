// Durable activation state is owned by WEB4; this server only handles paid-order proof and email delivery.
const portalUrl = testMode => testMode
  ? 'https://dev.oportal.oasisomniverse.one/activate.html'
  : 'https://oportal.oasisomniverse.one/activate.html';

function buildActivationUrl({ email, key, testMode }) {
  const url = new URL(portalUrl(testMode));
  url.searchParams.set('email', email);
  url.searchParams.set('key', key);
  return url.toString();
}

async function createActivationClient(testMode) {
  const base = testMode ? process.env.OASIS_API_URL_TEST : process.env.OASIS_API_URL_LIVE;
  const username = testMode ? process.env.OASIS_AVATAR_USERNAME_TEST : process.env.OASIS_AVATAR_USERNAME_LIVE;
  const password = testMode ? process.env.OASIS_AVATAR_PASSWORD_TEST : process.env.OASIS_AVATAR_PASSWORD_LIVE;
  if (!base || !username || !password) throw new Error('Founders WEB4 service configuration is missing');
  const origin = new URL(base);
  const login = await fetch(new URL('/api/avatar/authenticate', origin), {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const payload = await login.json();
  const token = payload.result?.result?.jwtToken;
  if (!login.ok || payload.isError || payload.result?.isError || !token)
    throw new Error('Founders WEB4 service authentication failed');

  return {
    token,
    async post(action, body) {
      const response = await fetch(new URL('/api/founders/activation/' + action, origin), {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(body)
      });
      const data = await response.json();
      if (action === 'read' && response.status === 404) return null;
      if (action === 'claim' && response.status === 400 &&
          data.message === 'Invalid or expired activation link.') return null;
      if (!response.ok || data.isError || data.result == null)
        throw new Error('Founders activation ' + action + ' failed (HTTP ' + response.status + ')');
      return data.result;
    }
  };
}

async function storeActivation({ orderId, email, username, avatarId, testMode }) {
  const client = await createActivationClient(testMode);
  return client.post('register', { email, orderId, username, buyerAvatarId: avatarId });
}

async function hasActivationForOrder({ orderId, email, testMode }) {
  const client = await createActivationClient(testMode);
  const record = await client.post('read', { email });
  return record?.orderId === orderId && record.state !== 'consumed';
}

async function activationLinkForOrder({ order, testMode }) {
  if (!order?.orderId || !order.email || order.status !== 'minted') return null;
  const client = await createActivationClient(testMode);
  const record = await client.post('read', { email: order.email });
  if (!record || record.orderId !== order.orderId || !['registered', 'issued', 'minted'].includes(record.state))
    return null;
  const key = await client.post('issue', { email: order.email, orderId: order.orderId, confirmMinted: true });
  return { url: buildActivationUrl({ email: order.email, key, testMode }) };
}

module.exports = { portalUrl, buildActivationUrl, createActivationClient, storeActivation,
  hasActivationForOrder, activationLinkForOrder };
