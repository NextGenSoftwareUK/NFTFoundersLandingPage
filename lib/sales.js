// Sales are paused unless SALES_PAUSED is set to 'false'. Orders already paid are still verified and minted.
const SALES_PAUSED = process.env.SALES_PAUSED !== 'false';
const PAUSED_MESSAGE = 'Minting is paused for a short time. You have not been charged. Please try again soon.';

function refuseWhenPaused(paused, res) {
  if (!paused) return false;
  res.status(503).json({ success: false, error: PAUSED_MESSAGE, salesPaused: true });
  return true;
}

module.exports = { SALES_PAUSED, PAUSED_MESSAGE, refuseWhenPaused };
