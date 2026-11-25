'use strict';

// Accepted rows per key per UTC day. The contract fixes this at 500 and the
// excess is a 429, so the cap is a constant, not config.
const DAILY_CAP = 500;

// UTC midnight of the day the request lands in. The cap window is by accept
// time (`created_at`), not by the run's own `at`, so clock skew on a client
// cannot be used to refill a window.
function utcDayStart(nowMs) {
  const d = new Date(nowMs === undefined ? Date.now() : nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function remaining(count) {
  const used = Number.isFinite(count) && count > 0 ? count : 0;
  return Math.max(0, DAILY_CAP - used);
}

// A count already at the cap refuses new rows. Repeats are checked first by the
// caller so that a duplicate at the cap still answers 200.
function atCap(count) {
  return Number.isFinite(count) && count >= DAILY_CAP;
}

module.exports = {
  DAILY_CAP,
  utcDayStart,
  remaining,
  atCap,
};
