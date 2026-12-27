'use strict';

/**
 * Auto-reconcile Ooredoo loyalty points gifts before shift start (MD-02, HI-15).
 */

const cron   = require('node-cron');
const db     = require('../config/db');
const logger = require('../utils/logger');
const { audit } = require('../utils/audit');
const {
  computeReconciliation,
  fetchOoredooBalances,
  loadCurrentPool,
} = require('../controllers/financesController');

const SHIFT_START        = process.env.POOL_SHIFT_START || '06:00';
const CHECKS_COUNT       = parseInt(process.env.POOL_CHECKS_COUNT, 10) || 4;
const CHECKS_GAP_MIN     = parseInt(process.env.POOL_CHECKS_GAP_MIN, 10) || 20;
const PENDING_MAX_AGE_MS = (CHECKS_GAP_MIN + 5) * 60 * 1000;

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

const BALANCE_TOLERANCE           = 1;
const REQUIRED_CONSECUTIVE_CHECKS = 1;

const round2  = (n) => Math.round((Number(n) || 0) * 100) / 100;
const changed = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) > 0.001;

let running = false;
let pending = null;

const runCheck = async () => {
  if (running) return { skipped: 'already-running' };
  running = true;

  try {
    const live = await fetchOoredooBalances();

    const before = await loadCurrentPool();
    if (
      changed(before.available_balance, live.balance) ||
      changed(before.available_bonus, live.bonus) ||
      changed(before.available_points, live.points)
    ) {
      await db.query(
        `INSERT INTO global_pool_state
           (available_balance, available_bonus, available_points, updated_by, action_type, manual_amount, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [live.balance, live.bonus, live.points, null, 'AUTO_SYNC', null, '[AUTO-SYNC] Scheduled Ooredoo check']
      );
    }

    const rec = await computeReconciliation();
    const pointsGap  = round2(rec.audit.points.discrepancy); // expected - actual
    const balanceGap = round2(rec.audit.balance.discrepancy);

    if (rec.opening.solde_total === 0 && rec.opening.points === 0) {
      pending = null;
      return { skipped: 'no-opening-balance' };
    }

    // When Ooredoo credits extra gift points, actual > expected => pointsGap < 0.
    const eligible = pointsGap < 0 && Math.abs(balanceGap) < BALANCE_TOLERANCE;
    if (!eligible) {
      pending = null;
      return { action: 'none', pointsGap, balanceGap };
    }

    const fresh_ = pending && Date.now() - pending.at <= PENDING_MAX_AGE_MS;
    pending = fresh_ && pending.gap === pointsGap
      ? { gap: pointsGap, count: pending.count + 1, at: Date.now() }
      : { gap: pointsGap, count: 1, at: Date.now() };

    if (pending.count < REQUIRED_CONSECUTIVE_CHECKS) {
      logger.info({ pointsGap, balanceGap }, '[AUTO-RECONCILE] Gap detected, waiting for confirmation on next check.');
      return { action: 'waiting', pointsGap, balanceGap };
    }

    // Store positive gift points consistently with manual REWARD entries (MD-02, HI-15)
    const rewardPoints = round2(Math.abs(pointsGap));
    const fresh = await loadCurrentPool();
    const note = `[REWARD] ${rewardPoints} | [AUTO] Ooredoo gift detected automatically (solde gap ${balanceGap.toFixed(2)} DZD)`;
    const { rows } = await db.query(
      `INSERT INTO global_pool_state
         (available_balance, available_bonus, available_points, updated_by, action_type, manual_amount, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [fresh.available_balance, fresh.available_bonus, fresh.available_points, null, 'REWARD', rewardPoints, note]
    );

    audit({
      userId:      null,
      action:      'INSERT',
      table:       'global_pool_state',
      recordId:    rows[0]?.id || null,
      newValues:   { action_type: 'REWARD', manual_amount: rewardPoints, balanceGap },
      description: 'Auto-reconciled Ooredoo loyalty points gift',
      ip:          null,
    });

    pending = null;
    logger.info({ rewardPoints, balanceGap }, '[AUTO-RECONCILE] Points gift added to REWARD.');
    return { action: 'added', rewardPoints, balanceGap };
  } catch (err) {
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
