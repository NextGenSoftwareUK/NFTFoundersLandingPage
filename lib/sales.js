// Sales are open unless SALES_PAUSED is set to 'true'. The shop also closes itself while the mint account cannot mint. Orders already paid are still verified and minted.
const SALES_PAUSED = process.env.SALES_PAUSED === 'true';
const PAUSED_MESSAGE = 'Minting is paused for a short time. You have not been charged. Please try again soon.';

function refuseWhenPaused(paused, res) {
  if (!paused) return false;
  res.status(503).json({ success: false, error: PAUSED_MESSAGE, salesPaused: true });
  return true;
}

// Refuses the order, with the same answer, while the mint account cannot mint.
async function refuseWhenCannotMint(mintReady, res) {
  return refuseWhenPaused(!!mintReady && !(await mintReady()), res);
}

module.exports = { SALES_PAUSED, PAUSED_MESSAGE, refuseWhenPaused, refuseWhenCannotMint };
