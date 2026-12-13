// Masked forms of personal values, for log lines. A log never holds a full address or wallet.
function maskEmail(value) {
  return [].concat(value == null ? [] : value).map((v) => {
    const s = String(v);
    const at = s.lastIndexOf('@');
    return at < 1 ? '***' : `${s[0]}***${s.slice(at)}`;
  }).join(',');
}

function maskWallet(value) {
  const s = String(value == null ? '' : value);
  return s.length > 10 ? `${s.slice(0, 4)}...${s.slice(-4)}` : '***';
}

// An error message for a log: any email address in it is masked, and it is cut short.
function safeMessage(error) {
  const text = String((error && error.message) || error || '');
  return text.replace(/[^\s@<>"',;()]+@[^\s@<>"',;()]+/g, (m) => maskEmail(m)).slice(0, 200);
}

module.exports = { maskEmail, maskWallet, safeMessage };
