// Deployment configuration. Network and payment-account choices come from here only,
// never from request data.

function isTestMode(env = process.env) {
  return env.TEST_MODE === 'true';
}

function keyPrefix(env = process.env) {
  return isTestMode(env) ? 'test:' : '';
}

// SOLANA_CLUSTER = 'mainnet-beta' | 'devnet'. When unset it follows TEST_MODE.
// Production orders are paid on mainnet only, so devnet needs TEST_MODE=true.
function solanaCluster(env = process.env) {
  const c = env.SOLANA_CLUSTER || (isTestMode(env) ? 'devnet' : 'mainnet-beta');
  if (c !== 'mainnet-beta' && c !== 'devnet') {
    throw new Error('SOLANA_CLUSTER must be "mainnet-beta" or "devnet"');
  }
  if (c === 'devnet' && !isTestMode(env)) {
    throw new Error('SOLANA_CLUSTER "devnet" requires TEST_MODE=true');
  }
  return c;
}

function stripeSecretKey(env = process.env) {
  const key = isTestMode(env) ? env.STRIPE_SECRET_KEY_TEST : env.STRIPE_SECRET_KEY_LIVE;
  if (!key) throw new Error('Stripe secret key is not configured');
  return key;
}

function stripeWebhookSecret(env = process.env) {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is not configured');
  return secret;
}

module.exports = { isTestMode, keyPrefix, solanaCluster, stripeSecretKey, stripeWebhookSecret };
