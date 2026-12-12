const { createHash } = require('node:crypto');

function pendingKey(prefix, email) {
  const digest = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  return prefix + 'founder-activation-pending:' + digest;
}

function pendingRecord({ email, username, avatarId, issuanceId }) {
  return { email, username, avatarId, issuanceId };
}

module.exports = { pendingKey, pendingRecord };
