'use strict';

/**
 * Auto-reconcile the loyalty points (Ooredoo gift): 4 checks, 20 minutes apart, the last one 20 minutes before the shift.
 *
 * Every check:
 *   1. ONE call to Ooredoo (*BalancePDV) -> true balance / points.
 *   2. The new values are saved in global_pool_state (only if they changed),
 *      so "actual" in the Daily Reconciliation Audit is always fresh.
 *   3. The reconciliation is recomputed with the SAME function as the screen.
 *   4. If  points gap < 0   AND   -1 < solde-total gap < 1
 *      -> the points gap is saved as a [REWARD] entry (= "Ooredoo gift"),
 *         exactly as if you had typed it by hand. Expected points then
 *         match the real points and the gap goes back to 0.
 */

const cron = require('node-cron');
const db = require('../config/db');
const logger = require('../utils/logger');
const {
  computeReconciliation,
  fetchOoredooBalances,
  loadCurrentPool,
} = require('../controllers/financesController');

// ─── Settings ────────────────────────────────────────────────────────────────
// 4 checks, 20 min apart, the LAST one 20 min before the shift starts.
// With the default shift start 06:00 -> 04:40, 05:00, 05:20, 05:40
// (all before the 6:00 AM daily snapshot job, so no collision with it).
// Change with env vars:  POOL_SHIFT_START=08:00  POOL_CHECKS_COUNT=4  POOL_CHECKS_GAP_MIN=20
// Uses the server clock (same clock as the 6:00 AM job and the audit window).
const SHIFT_START = process.env.POOL_SHIFT_START || '06:00';
const CHECKS_COUNT = parseInt(process.env.POOL_CHECKS_COUNT, 10) || 4;
const CHECKS_GAP_MIN = parseInt(process.env.POOL_CHECKS_GAP_MIN, 10) || 20;
const PENDING_MAX_AGE_MS = (CHECKS_GAP_MIN + 5) * 60 * 1000; // a gap seen on another day must not "confirm" today's

// -> ['40 4 * * *', '0 5 * * *', '20 5 * * *', '40 5 * * *']
const buildSchedules = () => {
  const [h, m] = SHIFT_START.split(':').map((x) => parseInt(x, 10));
  const shiftMin = (h || 0) * 60 + (m || 0);
  const out = [];
  for (let k = CHECKS_COUNT; k >= 1; k--) {
    const t = (((shiftMin - k * CHECKS_GAP_MIN) % 1440) + 1440) % 1440;
    out.push(`${t % 60} ${Math.floor(t / 60)} * * *`);
  }
  return out;
};
const BALANCE_TOLERANCE = 1;            // solde-total gap must be strictly between -1 and +1 DZD
const REQUIRED_CONSECUTIVE_CHECKS = 1;  // same points gap seen on N checks in a row (set 1 to act immediately)
const SYSTEM_USER_ID = 1;               // same "system" user the 6:00 AM cron uses

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const changed = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) > 0.001;

let running = false;   // never let two checks overlap (USSD sessions would clash)
let pending = null;    // { gap, count, at } -> the gap we saw on the previous check(s)

const runCheck = async () => {
  if (running) return { skipped: 'already-running' };
  running = true;

  try {
    // 1. ONE Ooredoo call: the true balances.
    const live = await fetchOoredooBalances();

    // 2. Save them only if something moved (avoids 144 identical rows a day).
    const before = await loadCurrentPool();
    if (
      changed(before.available_balance, live.balance) ||
      changed(before.available_bonus, live.bonus) ||
      changed(before.available_points, live.points)
    ) {
      await db.query(
        `INSERT INTO global_pool_state (available_balance, available_bonus, available_points, updated_by, notes)
         VALUES ($1, $2, $3, $4, $5)`,
        [live.balance, live.bonus, live.points, SYSTEM_USER_ID, '[AUTO-SYNC] Scheduled Ooredoo check']
      );
    }

    // 3. Same numbers as the screen.
    const rec = await computeReconciliation();
    const pointsGap = round2(rec.audit.points.discrepancy);
    const balanceGap = round2(rec.audit.balance.discrepancy);

    // No opening balance yet today (snapshot missing) -> numbers are meaningless, do nothing.
    if (rec.opening.solde_total === 0 && rec.opening.points === 0) {
      pending = null;
      return { skipped: 'no-opening-balance' };
    }

    // 4. The rule.
    const eligible = pointsGap > 0 && Math.abs(balanceGap) < BALANCE_TOLERANCE;
    if (!eligible) {
      pending = null;
      return { action: 'none', pointsGap, balanceGap };
    }

    // Safety: a sale or a conversion in progress can create a temporary gap.
    // Act only when the same gap is still there on the next check(s).
    const fresh_ = pending && Date.now() - pending.at <= PENDING_MAX_AGE_MS;
    pending = fresh_ && pending.gap === pointsGap
      ? { gap: pointsGap, count: pending.count + 1, at: Date.now() }
      : { gap: pointsGap, count: 1, at: Date.now() };

    if (pending.count < REQUIRED_CONSECUTIVE_CHECKS) {
      logger.info({ pointsGap, balanceGap }, '[AUTO-RECONCILE] Gap detected, waiting for confirmation on next check.');
      return { action: 'waiting', pointsGap, balanceGap };
    }

    // 5. Log the gap as an "Ooredoo gift" (negative REWARD), same format as the manual form.
    const fresh = await loadCurrentPool();
    const note = `[REWARD] ${pointsGap} | [AUTO] Ooredoo gift detected automatically (solde gap ${balanceGap.toFixed(2)} DZD)`;
    await db.query(
      `INSERT INTO global_pool_state (available_balance, available_bonus, available_points, updated_by, notes)
       VALUES ($1, $2, $3, $4, $5)`,
      [fresh.available_balance, fresh.available_bonus, fresh.available_points, SYSTEM_USER_ID, note]
    );

    pending = null;
    logger.info({ pointsGap, balanceGap }, '[AUTO-RECONCILE] Points gap added to Ooredoo gift.');
    return { action: 'added', pointsGap, balanceGap };
  } catch (err) {
    // Ooredoo down / USSD parse error: just try again at the next tick.
    logger.error({ err: err.message }, '[AUTO-RECONCILE] Check failed.');
    return { error: err.message };
  } finally {
    running = false;
  }
};

let tasks = [];
const start = () => {
  if (process.env.POOL_AUTO_RECONCILE === 'false') {
    logger.info('[AUTO-RECONCILE] Disabled (POOL_AUTO_RECONCILE=false).');
    return;
  }
  if (tasks.length) return;
  const schedules = buildSchedules();
  tasks = schedules.map((expr) => cron.schedule(expr, runCheck));
  logger.info(`[AUTO-RECONCILE] Scheduled ${schedules.length} daily checks (shift ${SHIFT_START}): ${schedules.join(' | ')}`);
};

module.exports = { start, runCheck };