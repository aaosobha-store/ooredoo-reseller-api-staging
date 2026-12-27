'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
const { audit, auditWithin } = require('../utils/audit');
const cron = require('node-cron');
const {
  requireFields,
  parseId,
  parseString,
  validateAmount,
  validateVoidReason,
  validateDateRange,
  algiersTodayStr,
} = require('../utils/validators');
const { fetchManualLedger } = require('../utils/prelevement');
const { lockStore, storeBalance, getStoreAvailableCash } = require('../utils/registerLedger');
const { callOoredooApi } = require('../services/ooredooService');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ALLOWED_POOL_ACTIONS = Object.freeze(['RECHARGE', 'REWARD', 'ADJUST_BALANCE', 'ADJUST_POINTS']);

const RESERVED_POOL_TAGS_RE = /\[\s*(?:SNAPSHOT|CONVERSION|PRE-CONVERSION|POST-CONVERSION|SYNC|AUTO-SYNC|AUTO|RECHARGE|REWARD|ADJUST_BALANCE|ADJUST_POINTS)\s*\]/gi;

const sanitizePoolNote = (rawNote) => {
  if (rawNote === undefined || rawNote === null || rawNote === '') return '';
  if (typeof rawNote !== 'string') {
    throw AppError.badRequest('"note" must be a string.', 'VALIDATION_ERROR');
  }
  const cleaned = rawNote
    .replace(/[\r\n]+/g, ' ')
    .replace(RESERVED_POOL_TAGS_RE, '')
    .trim();
  if (cleaned.length > 300) {
    throw AppError.badRequest('"note" must be at most 300 characters.', 'VALIDATION_ERROR');
  }
  return cleaned;
};

/**
 * Parse explicit converted points & credited DZD from Ooredoo's *582# confirmation message
 * when available so concurrent sales during USSD steps cannot corrupt deltas (MD-02).
 */
const parseUssdConversionResponse = (text) => {
  if (!text || typeof text !== 'string') return null;
  const normalized = text.replace(/,/g, '.');
  const ptsFirst = normalized.match(/(\d+(?:\.\d+)?)\s*(?:points?|pts)\b[\s\S]*?(\d+(?:\.\d+)?)\s*(?:da|dzd)\b/i);
  if (ptsFirst) {
    const pts = parseFloat(ptsFirst[1]);
    const dzd = parseFloat(ptsFirst[2]);
    if (Number.isFinite(pts) && pts > 0 && Number.isFinite(dzd) && dzd >= 0) {
      return { pointsDeducted: pts, balanceAdded: dzd };
    }
  }
  const dzdFirst = normalized.match(/(\d+(?:\.\d+)?)\s*(?:da|dzd)\b[\s\S]*?(\d+(?:\.\d+)?)\s*(?:points?|pts)\b/i);
  if (dzdFirst) {
    const dzd = parseFloat(dzdFirst[1]);
    const pts = parseFloat(dzdFirst[2]);
    if (Number.isFinite(pts) && pts > 0 && Number.isFinite(dzd) && dzd >= 0) {
      return { pointsDeducted: pts, balanceAdded: dzd };
    }
  }
  return null;
};

// Reads the live balances from Ooredoo (USSD *BalancePDV). Does NOT write to the DB.
const fetchOoredooBalances = async () => {
  const initReq = await callOoredooApi({
    app_id: 'ussd_app',
    service_code: '*BalancePDV',
    msg: '',
    session_id: '',
    session_continue: '1',
    cache_enable: false,
  });
  const initRes = initReq.data;
  if (initRes.code !== 0) throw new Error('Failed to initiate *BalancePDV.');

  const pdvPin = process.env.AHLA_CODE_PIN || process.env.OOREDOO_PDV_PIN;
  if (!pdvPin) {
    throw AppError.badRequest(
      'Ooredoo PDV PIN (AHLA_CODE_PIN) is not configured in environment variables.',
      'MISSING_PDV_PIN'
    );
  }
  const pinReq = await callOoredooApi({
    app_id: 'ussd_app',
    service_code: '',
    msg: String(pdvPin).trim(),
    session_id: initRes.data.nb_session_id.toString(),
    session_continue: '1',
    cache_enable: false,
  });
  const pinRes = pinReq.data;
  if (pinRes.code !== 0) throw new Error('Failed to retrieve balances with PIN.');

  const fullText = pinRes.data && pinRes.data.text ? pinRes.data.text.map((t) => t[1]).join('\n') : '';
  const stormMatch = fullText.match(/Compte Storm\s*:\s*([\d.]+)/i);
  const fideliteMatch = fullText.match(/Fid.lit.\s*:\s*([\d.]+)/i);
  const bonusMatch = fullText.match(/Bonus\s*:\s*([\d.]+)/i);

  if (!stormMatch) throw new Error('Could not parse Storm balance.');

  const balance = parseFloat(stormMatch[1]) || 0;
  const points = bonusMatch ? parseFloat(bonusMatch[1]) : 0;
  const bonus = fideliteMatch ? parseFloat(fideliteMatch[1]) : 0;

  return { balance, bonus, points };
};

const internalSyncPool = async (userId = null, notes = null, actionType = 'SYNC') => {
  const { balance, bonus, points } = await fetchOoredooBalances();

  const { rows } = await db.query(
    `INSERT INTO global_pool_state
       (available_balance, available_bonus, available_points, updated_by, action_type, manual_amount, notes)
     VALUES ($1, $2, $3, $4, $5, NULL, $6)
     RETURNING *`,
    [balance, bonus, points, userId || null, actionType, notes]
  );
  return rows[0];
};

cron.schedule('0 6 * * *', async () => {
  console.log('[CRON] Executing 6:00 AM Daily Tasks...');

  let snapshotSuccess = false;
  let attempt = 1;
  const MAX_SNAPSHOT_ATTEMPTS = 10; // ~20 min

  while (!snapshotSuccess && attempt <= MAX_SNAPSHOT_ATTEMPTS) {
    try {
      // System cron runs use updated_by = null rather than hardcoded userId = 1 (MD-02)
      const snap = await internalSyncPool(null, '[SNAPSHOT] Daily Opening Balance', 'SNAPSHOT');
      audit({
        userId: null,
        action: 'INSERT',
        table: 'global_pool_state',
        recordId: snap.id,
        newValues: {
          action_type: 'SNAPSHOT',
          available_balance: parseFloat(snap.available_balance) || 0,
          available_bonus: parseFloat(snap.available_bonus) || 0,
          available_points: parseFloat(snap.available_points) || 0,
        },
        description: 'Daily 06:00 opening pool snapshot',
        ip: null,
      });
      console.log(`[CRON] Ooredoo snapshot saved successfully on attempt ${attempt}.`);
      snapshotSuccess = true;
    } catch (err) {
      console.error(`[CRON ERROR] Ooredoo snapshot failed on attempt ${attempt}:`, err.message);
      attempt++;
      if (attempt <= MAX_SNAPSHOT_ATTEMPTS) {
        console.log('[CRON] Waiting 2 minutes before retrying...');
        await delay(2 * 60 * 1000);
      }
    }
  }
  if (!snapshotSuccess) {
    console.error(`[CRON ERROR] Ooredoo snapshot gave up after ${MAX_SNAPSHOT_ATTEMPTS} attempts.`);
  }
});

const loadCurrentPool = async () => {
  const { rows } = await db.query(
    `SELECT available_balance, available_bonus, available_points
       FROM global_pool_state
      WHERE COALESCE(is_voided, FALSE) = FALSE
      ORDER BY id DESC
      LIMIT 1`
  );
  return rows[0] || { available_balance: 0, available_bonus: 0, available_points: 0 };
};

const getPool = asyncHandler(async (req, res) => {
  const pool = await loadCurrentPool();
  sendSuccess(res, {
    balance: parseFloat(pool.available_balance) || 0,
    bonus: parseFloat(pool.available_bonus) || 0,
    points: parseFloat(pool.available_points) || 0,
  });
});

const syncPoolWithOoredoo = asyncHandler(async (req, res) => {
  const result = await internalSyncPool(req.user.id, '[SYNC] Manual Sync via Ooredoo USSD', 'SYNC');
  const balance = parseFloat(result.available_balance) || 0;
  const bonus = parseFloat(result.available_bonus) || 0;
  const points = parseFloat(result.available_points) || 0;

  audit({
    userId: req.user.id,
    action: 'INSERT',
    table: 'global_pool_state',
    recordId: result.id,
    newValues: { action_type: 'SYNC', available_balance: balance, available_bonus: bonus, available_points: points },
    description: 'Manual Sync via Ooredoo USSD',
    ip: req.clientIp,
  });

  sendSuccess(res, { balance, bonus, points }, 200, 'Pool synced.');
});

// In-process mutex preventing concurrent *582# loyalty conversions from corrupting deltas (MD-02)
let conversionInProgress = false;

const autoConvertPoints = asyncHandler(async (req, res) => {
  if (conversionInProgress) {
    throw AppError.conflict(
      'A loyalty point conversion is already in progress. Please wait for it to finish.',
      'CONVERSION_IN_PROGRESS'
    );
  }
  conversionInProgress = true;

  try {
    const beforeState = await internalSyncPool(req.user.id, '[PRE-CONVERSION] Snapshot', 'PRE_CONVERSION');

    if ((parseFloat(beforeState.available_points) || 0) <= 0) {
      throw AppError.badRequest('You have 0 loyalty points. Nothing to convert.', 'INSUFFICIENT_POINTS');
    }

    const initReq = await callOoredooApi({
      app_id: 'ussd_app',
      service_code: '*582#',
      msg: '',
      session_id: '',
      session_continue: '1',
      cache_enable: false,
    });
    const initRes = initReq.data;
    if (initRes.code !== 0) throw AppError.internal('Failed to initiate *582#.');

    const initText = initRes.data && initRes.data.text ? initRes.data.text.map((t) => t[1]).join(' ') : '';
    if (initRes.data.session_continue === 0 || initText.toLowerCase().includes('annulé')) {
      throw AppError.badRequest('Ooredoo rejected the conversion: Not enough points.', 'INSUFFICIENT_POINTS');
    }

    const confirmReq = await callOoredooApi({
      app_id: 'ussd_app',
      service_code: '',
      msg: '1',
      session_id: initRes.data.nb_session_id.toString(),
      session_continue: '1',
      cache_enable: false,
    });
    const confirmRes = confirmReq.data;
    if (confirmRes.code !== 0) throw AppError.internal('Failed to execute point conversion.');

    const confirmText = confirmRes.data && confirmRes.data.text ? confirmRes.data.text.map((t) => t[1]).join(' ') : '';
    if (confirmText.toLowerCase().includes('annulé')) {
      throw AppError.badRequest('Ooredoo cancelled the conversion: Not enough points.', 'INSUFFICIENT_POINTS');
    }

    const afterState = await internalSyncPool(req.user.id, '[POST-CONVERSION] Auto-Synced via *582#', 'POST_CONVERSION');

    // Prefer explicit numbers parsed from Ooredoo's *582# response over before/after snapshot diffs (MD-02)
    const parsedFromUssd = parseUssdConversionResponse(confirmText) || parseUssdConversionResponse(initText);
    const deltaPoints = (parseFloat(beforeState.available_points) || 0) - (parseFloat(afterState.available_points) || 0);
    const deltaBalance =
      ((parseFloat(afterState.available_balance) || 0) + (parseFloat(afterState.available_bonus) || 0)) -
      ((parseFloat(beforeState.available_balance) || 0) + (parseFloat(beforeState.available_bonus) || 0));

    const pointsDeducted = parsedFromUssd ? parsedFromUssd.pointsDeducted : deltaPoints;
    const balanceAdded = parsedFromUssd ? parsedFromUssd.balanceAdded : Math.max(0, deltaBalance);

    if (pointsDeducted <= 0) {
      throw AppError.badRequest(
        'No points were converted. Ooredoo response: ' + (confirmText || 'Unknown'),
        'CONVERSION_FAILED'
      );
    }

    const convNote = `[CONVERSION] Converted ${pointsDeducted} pts into ${balanceAdded.toFixed(2)} DZD.`;
    const { rows: convRows } = await db.query(
      `INSERT INTO global_pool_state
         (available_balance, available_bonus, available_points, updated_by, action_type, manual_amount, notes)
       VALUES ($1, $2, $3, $4, 'CONVERSION', $5, $6)
       RETURNING id`,
      [
        afterState.available_balance,
        afterState.available_bonus,
        afterState.available_points,
        req.user.id,
        pointsDeducted,
        convNote,
      ]
    );

    audit({
      userId: req.user.id,
      action: 'INSERT',
      table: 'global_pool_state',
      recordId: convRows[0]?.id || null,
      newValues: {
        action_type: 'CONVERSION',
        pointsConverted: pointsDeducted,
        dzdAdded: Number(balanceAdded.toFixed(2)),
      },
      description: convNote,
      ip: req.clientIp,
    });

    sendSuccess(
      res,
      {
        balance: parseFloat(afterState.available_balance) || 0,
        bonus: parseFloat(afterState.available_bonus) || 0,
        points: parseFloat(afterState.available_points) || 0,
        pointsConverted: pointsDeducted,
        dzdAdded: balanceAdded.toFixed(2),
      },
      200,
      `Successfully converted ${pointsDeducted} points!`
    );
  } finally {
    conversionInProgress = false;
  }
});

const updatePool = asyncHandler(async (req, res) => {
  requireFields(req.body, ['amount', 'actionType']);

  const actionType = String(req.body.actionType).trim();
  if (!ALLOWED_POOL_ACTIONS.includes(actionType)) {
    throw AppError.badRequest(
      `"actionType" must be one of: ${ALLOWED_POOL_ACTIONS.join(', ')}.`,
      'VALIDATION_ERROR'
    );
  }

  let amount;
  if (actionType === 'RECHARGE' || actionType === 'REWARD') {
    amount = validateAmount(req.body.amount, {
      min: 0.01,
      max: 9999999999.99,
      decimals_allowed: 2,
      fieldName: 'amount',
    });
  } else {
    // Signed finite amounts allowed on ADJUST_BALANCE and ADJUST_POINTS (HI-15)
    amount = validateAmount(req.body.amount, {
      min: -9999999999.99,
      max: 9999999999.99,
      decimals_allowed: 2,
      fieldName: 'amount',
    });
    if (amount === 0) {
      throw AppError.badRequest('"amount" must be a non-zero number.', 'VALIDATION_ERROR');
    }
  }

  const cleanNote = sanitizePoolNote(req.body.note);
  const formattedNote = `[${actionType}] ${amount} | ${cleanNote}`;

  const row = await db.withTransaction(async (client) => {
    const { rows: curRows } = await client.query(
      `SELECT available_balance, available_bonus, available_points
         FROM global_pool_state
        WHERE COALESCE(is_voided, FALSE) = FALSE
        ORDER BY id DESC
        LIMIT 1`
    );
    const current = curRows[0] || { available_balance: 0, available_bonus: 0, available_points: 0 };

    const { rows } = await client.query(
      `INSERT INTO global_pool_state
         (available_balance, available_bonus, available_points, updated_by, action_type, manual_amount, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        current.available_balance,
        current.available_bonus,
        current.available_points,
        req.user.id,
        actionType,
        amount,
        formattedNote,
      ]
    );

    await auditWithin(client, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'global_pool_state',
      recordId: rows[0].id,
      newValues: { action_type: actionType, manual_amount: amount, note: cleanNote },
      description: `Manual pool ${actionType}: ${amount}`,
      ip: req.clientIp,
    });

    return rows[0];
  });

  sendSuccess(
    res,
    {
      id: row.id,
      balance: parseFloat(row.available_balance) || 0,
      bonus: parseFloat(row.available_bonus) || 0,
      points: parseFloat(row.available_points) || 0,
    },
    200,
    'Manual entry safely logged.'
  );
});

// Soft-void handler for manual global_pool_state entries (HI-15)
const voidPoolEntry = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id, 'id');
  const reason = validateVoidReason(req.body && (req.body.reason ?? req.body.void_reason));

  const updated = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT * FROM global_pool_state WHERE id = $1 FOR UPDATE`,
      [id]
    );
    const row = rows[0];
    if (!row) throw AppError.notFound('Pool entry not found.', 'NOT_FOUND');
    if (row.is_voided) {
      throw AppError.conflict('Pool entry is already voided.', 'ALREADY_VOIDED');
    }

    const isManualAction = row.action_type
      ? ALLOWED_POOL_ACTIONS.includes(row.action_type)
      : /^\[(?:RECHARGE|REWARD|ADJUST_BALANCE|ADJUST_POINTS)\]\s/.test(row.notes || '');

    if (!isManualAction) {
      throw AppError.badRequest(
        'Only manual pool adjustment/recharge/reward entries can be voided.',
        'VALIDATION_ERROR'
      );
    }

    const { rows: voidRows } = await client.query(
      `UPDATE global_pool_state
          SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2
        WHERE id = $3
        RETURNING id, is_voided, voided_at, voided_by, void_reason`,
      [req.user.id, reason, id]
    );

    await auditWithin(client, {
      userId: req.user.id,
      action: 'VOID',
      table: 'global_pool_state',
      recordId: id,
      oldValues: { is_voided: false, action_type: row.action_type, manual_amount: row.manual_amount },
      newValues: { is_voided: true, void_reason: reason },
      description: `Voided manual pool entry #${id}`,
      ip: req.clientIp,
    });

    return voidRows[0];
  });

  sendSuccess(res, updated, 200, 'Pool entry voided.');
});

/** Logical 06:00 AM Africa/Algiers start timestamp for the current reconciliation day. */
const computeLogicalStart = (now = new Date()) => {
  const todayAlgiers = algiersTodayStr(now);
  const hourStr = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Algiers',
    hour: '2-digit',
    hour12: false,
  }).format(now);
  const algiersHour = parseInt(hourStr, 10) || 0;
  let dayStr = todayAlgiers;
  if (algiersHour < 6) {
    const [y, m, d] = todayAlgiers.split('-').map(Number);
    dayStr = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  }
  // Africa/Algiers is permanently UTC+01:00 (no DST)
  return new Date(`${dayStr}T06:00:00+01:00`);
};

// Pure computation (no req/res) so the scheduled auto-reconcile job can reuse the exact same numbers as the screen.
const computeReconciliation = async () => {
  const logicalStart = computeLogicalStart();

  // Query full logical-day window (no arbitrary LIMIT 500) and exclude voided rows (HI-15, MD-02)
  const [{ rows: historyAsc }, latestOverall, { rows: simRows }, { rows: stormRows }] = await Promise.all([
    db.query(
      `SELECT *
         FROM global_pool_state
        WHERE updated_at >= $1
          AND COALESCE(is_voided, FALSE) = FALSE
        ORDER BY id ASC`,
      [logicalStart]
    ),
    loadCurrentPool(),
    db.query(
      `SELECT COALESCE(SUM(commission_points_snapshot), 0) AS total_points,
              COALESCE(SUM(real_price_snapshot), 0)        AS total_cost
         FROM session_sim_sales
        WHERE sold_at >= $1 AND is_voided = FALSE`,
      [logicalStart]
    ),
    // Use typed original_amount column rather than spoofable note regex (HI-15)
    db.query(
      `SELECT COALESCE(SUM(COALESCE(e.original_amount, e.amount)), 0) AS total_amount
         FROM session_storm_entries e
        WHERE e.entered_at >= $1 AND e.is_voided = FALSE`,
      [logicalStart]
    ),
  ]);

  let openingState = historyAsc.find((h) =>
    h.action_type === 'SNAPSHOT' ||
    (!h.action_type && typeof h.notes === 'string' && /^\[SNAPSHOT\]/.test(h.notes))
  );

  if (!openingState) {
    openingState = historyAsc[0] || { available_balance: 0, available_bonus: 0, available_points: 0 };
  }

  const openingTotal =
    (parseFloat(openingState.available_balance) || 0) +
    (parseFloat(openingState.available_bonus) || 0);
  const openingPoints = parseFloat(openingState.available_points) || 0;

  const simPoints = parseFloat(simRows[0]?.total_points || 0) || 0;
  const simCost = parseFloat(simRows[0]?.total_cost || 0) || 0;
  const stormAmount = parseFloat(stormRows[0]?.total_amount || 0) || 0;

  let manualRecharges = 0;
  let manualRewards = 0;
  let manualAdjustmentsBalance = 0;
  let manualAdjustmentsPoints = 0;
  let pointsConverted = 0;
  let dzdConverted = 0;

  for (const h of historyAsc) {
    const notesStr = typeof h.notes === 'string' ? h.notes : '';

    if (h.action_type) {
      const amt = parseFloat(h.manual_amount) || 0;
      if (h.action_type === 'RECHARGE') {
        manualRecharges += amt;
      } else if (h.action_type === 'REWARD') {
        manualRewards += amt;
      } else if (h.action_type === 'ADJUST_BALANCE') {
        manualAdjustmentsBalance += amt;
      } else if (h.action_type === 'ADJUST_POINTS') {
        manualAdjustmentsPoints += amt;
      } else if (h.action_type === 'CONVERSION') {
        const convMatch = notesStr.match(/^\[CONVERSION\] Converted ([\d.]+) pts into ([\d.]+) DZD/);
        pointsConverted += amt > 0 ? amt : (convMatch ? parseFloat(convMatch[1]) || 0 : 0);
        if (convMatch) dzdConverted += parseFloat(convMatch[2]) || 0;
      }
      continue;
    }

    // Legacy rows (action_type IS NULL): strictly anchored ^\[TAG\] regexes only (HI-15)
    if (!notesStr) continue;

    const convMatch = notesStr.match(/^\[CONVERSION\] Converted ([\d.]+) pts into ([\d.]+) DZD/);
    if (convMatch) {
      pointsConverted += parseFloat(convMatch[1]) || 0;
      dzdConverted += parseFloat(convMatch[2]) || 0;
      continue;
    }

    const rechMatch = notesStr.match(/^\[RECHARGE\] ([-]?[\d.]+)/);
    if (rechMatch) {
      manualRecharges += parseFloat(rechMatch[1]) || 0;
      continue;
    }

    const rewMatch = notesStr.match(/^\[REWARD\] ([-]?[\d.]+)/);
    if (rewMatch) {
      manualRewards += parseFloat(rewMatch[1]) || 0;
      continue;
    }

    const adjBalMatch = notesStr.match(/^\[ADJUST_BALANCE\] ([-]?[\d.]+)/);
    if (adjBalMatch) {
      manualAdjustmentsBalance += parseFloat(adjBalMatch[1]) || 0;
      continue;
    }

    const adjPtsMatch = notesStr.match(/^\[ADJUST_POINTS\] ([-]?[\d.]+)/);
    if (adjPtsMatch) {
      manualAdjustmentsPoints += parseFloat(adjPtsMatch[1]) || 0;
    }
  }

  const current = historyAsc.length > 0 ? historyAsc[historyAsc.length - 1] : latestOverall;
  const actualTotal =
    (parseFloat(current.available_balance) || 0) +
    (parseFloat(current.available_bonus) || 0);
  const actualPoints = parseFloat(current.available_points) || 0;

  const expectedPoints = openingPoints + simPoints + manualRewards + manualAdjustmentsPoints - pointsConverted;
  const expectedTotal = openingTotal + manualRecharges + manualAdjustmentsBalance + dzdConverted - simCost - stormAmount;

  return {
    timeline: { start: logicalStart.toISOString() },
    opening: { solde_total: openingTotal, points: openingPoints },
    activity: {
      sim_points_earned: simPoints,
      sim_buying_cost: simCost,
      storm_sold: stormAmount,
      manual_recharges: manualRecharges,
      manual_rewards: manualRewards,
      manual_adjustments_balance: manualAdjustmentsBalance,
      manual_adjustments_points: manualAdjustmentsPoints,
      points_converted: pointsConverted,
      dzd_converted: dzdConverted,
    },
    audit: {
      points: { expected: expectedPoints, actual: actualPoints, discrepancy: actualPoints - expectedPoints },
      balance: { expected: expectedTotal, actual: actualTotal, discrepancy: actualTotal - expectedTotal },
    },
  };
};

const getDailyReconciliation = asyncHandler(async (req, res) => {
  sendSuccess(res, await computeReconciliation());
});

// Reads live store cash balances from register_ledger (the single source of truth).
const getRegisters = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT s.id, s.name, s.location,
            COALESCE(b.balance, 0) AS current_cash
       FROM stores s
       LEFT JOIN (
         SELECT store_id,
                SUM(CASE WHEN direction = 'in' THEN total_amount ELSE -total_amount END) AS balance
           FROM register_ledger
          WHERE is_voided = FALSE
          GROUP BY store_id
       ) b ON b.store_id = s.id
      WHERE s.is_active = TRUE
      ORDER BY s.id`
  );
  sendSuccess(
    res,
    rows.map((r) => ({
      id: r.id,
      name: r.name,
      location: r.location,
      current_cash: parseFloat(r.current_cash) || 0,
    }))
  );
});

// Writes manual adjustments directly into register_ledger (and mirrors to store_register_state for legacy compatibility).
const updateRegister = asyncHandler(async (req, res) => {
  requireFields(req.body, ['amount', 'type']);
  const storeId = parseId(req.params.id, 'store_id');
  if (!['add', 'subtract'].includes(req.body.type)) {
    throw AppError.badRequest('type must be "add" or "subtract".', 'VALIDATION_ERROR');
  }
  const type = req.body.type;
  const direction = type === 'add' ? 'in' : 'out';
  const amount = validateAmount(req.body.amount, {
    min: 0.01,
    max: 9999999999.99,
    decimals_allowed: 2,
    fieldName: 'amount',
  });
  const note = req.body.note && String(req.body.note).trim()
    ? parseString(req.body.note, 'note', 500)
    : (direction === 'in' ? 'Cash added to the register by admin' : 'Cash taken from the register by admin');
  const entryDate = algiersTodayStr();

  const nextBalance = await db.withTransaction(async (client) => {
    await lockStore(client, storeId);

    const { rows: stRows } = await client.query(
      `SELECT id, is_active FROM stores WHERE id = $1`,
      [storeId]
    );
    if (!stRows[0] || stRows[0].is_active !== true) {
      throw AppError.badRequest('Target store does not exist or is inactive.', 'STORE_INACTIVE');
    }

    if (direction === 'out') {
      const available = await getStoreAvailableCash(client, storeId);
      if (amount > available + 0.001) {
        throw AppError.badRequest('Adjustment results in a negative value.', 'NEGATIVE_RESULT')
          .withDetails({ current_balance: available });
      }
    }

    const current = await storeBalance(client, storeId);
    const { rows: ledRows } = await client.query(
      `INSERT INTO register_ledger
         (store_id, user_id, source, direction, entry_date, description, total_amount, created_by)
       VALUES ($1, $2, 'manual', $3, $6::date, $4, $5, $2)
       RETURNING id`,
      [storeId, req.user.id, direction, note, amount, entryDate]
    );

    const updated = current + (direction === 'in' ? amount : -amount);
    await client.query(
      `INSERT INTO store_register_state (store_id, cash_amount, updated_by, notes) VALUES ($1, $2, $3, $4)`,
      [storeId, Math.max(0, updated), req.user.id, note]
    );

    await auditWithin(client, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'register_ledger',
      recordId: ledRows[0].id,
      newValues: { store_id: storeId, direction, amount },
      description: note,
      ip: req.clientIp,
    });

    return updated;
  });

  sendSuccess(res, { store_id: storeId, current_cash: Math.round(nextBalance * 100) / 100 }, 200, 'Register updated.');
});

// GET /api/finances/manual-ledger?from=YYYY-MM-DD&to=YYYY-MM-DD
// History of every manually added Side-Ledger item (recharges + rewards) in a period.
const getManualLedger = asyncHandler(async (req, res) => {
  const { from, to } = validateDateRange(req.query.from, req.query.to);

  // Same query the Prélèvement uses (utils/prelevement.js) -> the figures can never diverge.
  const { items, sums } = await fetchManualLedger(from, to);

  const count = sums.count || 0;
  sendSuccess(res, {
    from,
    to,
    totals: {
      recharges: parseFloat(sums.recharges) || 0,
      rewards: parseFloat(sums.rewards) || 0,
      count,
    },
    truncated: count > items.length,
    items: items.map((r) => ({
      id: r.id,
      type: r.type,
      amount: parseFloat(r.amount) || 0,
      note: r.note || '',
      added_by: r.added_by || null,
      created_at: r.created_at,
    })),
  });
});

module.exports = {
  computeReconciliation,
  fetchOoredooBalances,
  loadCurrentPool,
  getPool,
  getRegisters,
  syncPoolWithOoredoo,
  autoConvertPoints,
  updatePool,
  voidPoolEntry,
  getDailyReconciliation,
  updateRegister,
  getManualLedger,
};
