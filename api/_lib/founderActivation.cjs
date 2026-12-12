const { createHash } = require('node:crypto');

function pendingKey(prefix, email) {
  const digest = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  return prefix + 'founder-activation-pending:' + digest;
}

function pendingRecord({ email, username, avatarId, issuanceId }) {
  return { email, username, avatarId, issuanceId };
}

async function claimPendingActivation(redis, key, pending) {
  return await redis.eval(
    "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
    { keys: [key], arguments: [pending] }
  ) === 1;
}

module.exports = { pendingKey, pendingRecord, claimPendingActivation };
