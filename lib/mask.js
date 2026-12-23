// An error message for a log or a stored order: email and wallet addresses are masked, and it is cut short.
function safeMessage(error) {
  return String((error && error.message) || error || '')
    .replace(/[^\s@<>"',;()]+@[^\s@<>"',;()]+/g, '***@***')
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, (w) => `${w.slice(0, 4)}...${w.slice(-4)}`)
    .slice(0, 300);
}

module.exports = { safeMessage };
