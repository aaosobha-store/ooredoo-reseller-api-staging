'use strict';

  const db = require('../config/db');
  const AppError = require('../utils/AppError');
  const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
  const { audit } = require('../utils/audit');
  const cron = require('node-cron');
  const { requireFields, parseId, parseString, validateDateRange } = require('../utils/validators');
  const { fetchManualLedger } = require('../utils/prelevement');
  const { lockStore, storeBalance } = require('../utils/registerLedger');

  const { callOoredooApi } = require('../services/ooredooService');

  const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  // Reads the live balances from Ooredoo (USSD *BalancePDV). Does NOT write to the DB.
  const fetchOoredooBalances = async () => {
    const initReq = await callOoredooApi({ app_id: "ussd_app", service_code: "*BalancePDV", msg: "", session_id: "", session_continue: "1", cache_enable: false });
    const initRes = initReq.data;
    if (initRes.code !== 0) throw new Error('Failed to initiate *BalancePDV.');
    
    const pdvPin = process.env.AHLA_CODE_PIN || process.env.OOREDOO_PDV_PIN;
    if (!pdvPin) {
      throw AppError.badRequest('Ooredoo PDV PIN (AHLA_CODE_PIN) is not configured in environment variables.', 'MISSING_PDV_PIN');
    }
    const pinReq = await callOoredooApi({ app_id: "ussd_app", service_code: "", msg: String(pdvPin).trim(), session_id: initRes.data.nb_session_id.toString(), session_continue: "1", cache_enable: false });
    const pinRes = pinReq.data;
    if (pinRes.code !== 0) throw new Error('Failed to retrieve balances with PIN.');

    const fullText = pinRes.data && pinRes.data.text ? pinRes.data.text.map(t => t[1]).join('\n') : "";
    const stormMatch = fullText.match(/Compte Storm\s*:\s*([\d.]+)/i);
    const fideliteMatch = fullText.match(/Fid.lit.\s*:\s*([\d.]+)/i);
    const bonusMatch = fullText.match(/Bonus\s*:\s*([\d.]+)/i);

    if (!stormMatch) throw new Error('Could not parse Storm balance.');

    const balance = parseFloat(stormMatch[1]) || 0;
    const points = bonusMatch ? parseFloat(bonusMatch[1]) : 0;
    const bonus = fideliteMatch ? parseFloat(fideliteMatch[1]) : 0;

    return { balance, bonus, points };
  };

  const internalSyncPool = async (userId, notes) => {
    const { balance, bonus, points } = await fetchOoredooBalances();

    const { rows } = await db.query(
      `INSERT INTO global_pool_state (available_balance, available_bonus, available_points, updated_by, notes)
      VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [balance, bonus, points, userId, notes]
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
        await internalSyncPool(1, '[SNAPSHOT] Daily Opening Balance');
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
    if (!snapshotSuccess) console.error(`[CRON ERROR] Ooredoo snapshot gave up after ${MAX_SNAPSHOT_ATTEMPTS} attempts.`);
  });

  const loadCurrentPool = async () => {
    const { rows } = await db.query(`SELECT available_balance, available_bonus, available_points FROM global_pool_state ORDER BY id DESC LIMIT 1`);
    return rows[0] || { available_balance: 0, available_bonus: 0, available_points: 0 };
  };

  const getPool = asyncHandler(async (req, res) => {
    const pool = await loadCurrentPool();
    sendSuccess(res, { balance: parseFloat(pool.available_balance) || 0, bonus: parseFloat(pool.available_bonus) || 0, points: parseFloat(pool.available_points) || 0 });
  });

  const syncPoolWithOoredoo = asyncHandler(async (req, res) => {
    const result = await internalSyncPool(req.user.id, '[SYNC] Manual Sync via Ooredoo USSD');
    sendSuccess(res, { balance: parseFloat(result.available_balance), bonus: parseFloat(result.available_bonus), points: parseFloat(result.available_points) }, 200, 'Pool synced.');
  });

  const autoConvertPoints = asyncHandler(async (req, res) => {
    const beforeState = await internalSyncPool(req.user.id, '[PRE-CONVERSION] Snapshot');

    if (parseFloat(beforeState.available_points) <= 0) {
      throw AppError.badRequest('You have 0 loyalty points. Nothing to convert.', 'INSUFFICIENT_POINTS');
    }

    const initReq = await callOoredooApi({ app_id: "ussd_app", service_code: "*582#", msg: "", session_id: "", session_continue: "1", cache_enable: false });
    const initRes = initReq.data;
    if (initRes.code !== 0) throw AppError.internal('Failed to initiate *582#.');
    
    const initText = initRes.data && initRes.data.text ? initRes.data.text.map(t => t[1]).join(' ') : '';
    if (initRes.data.session_continue === 0 || initText.toLowerCase().includes('annulé')) {
      throw AppError.badRequest('Ooredoo rejected the conversion: Not enough points.', 'INSUFFICIENT_POINTS');
    }

    const confirmReq = await callOoredooApi({ app_id: "ussd_app", service_code: "", msg: "1", session_id: initRes.data.nb_session_id.toString(), session_continue: "1", cache_enable: false });
    const confirmRes = confirmReq.data;
    if (confirmRes.code !== 0) throw AppError.internal('Failed to execute point conversion.');

    const confirmText = confirmRes.data && confirmRes.data.text ? confirmRes.data.text.map(t => t[1]).join(' ') : '';
    if (confirmText.toLowerCase().includes('annulé')) {
      throw AppError.badRequest('Ooredoo cancelled the conversion: Not enough points.', 'INSUFFICIENT_POINTS');
    }

    const afterState = await internalSyncPool(req.user.id, '[POST-CONVERSION] Auto-Synced via *582#');

    const pointsDeducted = parseFloat(beforeState.available_points) - parseFloat(afterState.available_points);
    const balanceAdded = (parseFloat(afterState.available_balance) + parseFloat(afterState.available_bonus)) - 
                        (parseFloat(beforeState.available_balance) + parseFloat(beforeState.available_bonus));

    if (pointsDeducted <= 0) {
      throw AppError.badRequest('No points were converted. Ooredoo response: ' + (confirmText || 'Unknown'), 'CONVERSION_FAILED');
    }

    await db.query(
      `INSERT INTO global_pool_state (available_balance, available_bonus, available_points, updated_by, notes)
      VALUES ($1, $2, $3, $4, $5)`,
      [afterState.available_balance, afterState.available_bonus, afterState.available_points, req.user.id, `[CONVERSION] Converted ${pointsDeducted} pts into ${balanceAdded.toFixed(2)} DZD.`]
    );

    sendSuccess(res, { 
      balance: parseFloat(afterState.available_balance), bonus: parseFloat(afterState.available_bonus), points: parseFloat(afterState.available_points),
      pointsConverted: pointsDeducted, dzdAdded: balanceAdded.toFixed(2) 
    }, 200, `Successfully converted ${pointsDeducted} points!`);
  });

  const updatePool = asyncHandler(async (req, res) => {
    requireFields(req.body, ['amount', 'actionType']);
    
    const amount = parseFloat(req.body.amount);
    if (isNaN(amount) || amount === 0) throw AppError.badRequest('Amount must be a non-zero number.', 'VALIDATION_ERROR');
    
    const actionType = req.body.actionType;

    // Enforce specific positive/negative rules
    if ((actionType === 'RECHARGE' || actionType === 'ADJUST_BALANCE') && amount < 0) {
      throw AppError.badRequest('DZD amounts (Recharges and DZD Corrections) must be positive.', 'VALIDATION_ERROR');
    }
    if (actionType === 'REWARD' && amount < 0) {
      throw AppError.badRequest('Reward points must be positive.', 'VALIDATION_ERROR');
    }
    if (actionType === 'ADJUST_POINTS' && amount > 0) {
      throw AppError.badRequest('Point corrections must be negative.', 'VALIDATION_ERROR');
    }

    const note = `[${actionType}] ${amount} | ${req.body.note || ''}`;

    const current = await loadCurrentPool();

    // We do NOT change the actual Ooredoo balances. We just insert a new row with the 
    // exact same balances, but containing the manual note so the reconciliation math adds up.
    const { rows } = await db.query(
      `INSERT INTO global_pool_state (available_balance, available_bonus, available_points, updated_by, notes)
      VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [current.available_balance, current.available_bonus, current.available_points, req.user.id, note]
    );

    sendSuccess(res, { 
      balance: parseFloat(rows[0].available_balance), 
      bonus: parseFloat(rows[0].available_bonus), 
      points: parseFloat(rows[0].available_points) 
    }, 200, 'Manual entry safely logged.');
  });

  // Pure computation (no req/res) so the scheduled auto-reconcile job can reuse the exact same numbers as the screen.
  const computeReconciliation = async () => {
    const logicalStart = new Date();
    if (logicalStart.getHours() < 6) logicalStart.setDate(logicalStart.getDate() - 1);
    logicalStart.setHours(6, 0, 0, 0);

    const { rows: historyDesc } = await db.query(`SELECT * FROM global_pool_state ORDER BY id DESC LIMIT 500`);
    const historyAsc = historyDesc.reverse();

    let openingState = historyAsc.find(h => {
      if (!h.notes) return false;
      const isSnap = h.notes.includes('[SNAPSHOT]');
      const ts = new Date(h.created_at || h.updated_at || new Date());
      return isSnap && ts >= logicalStart;
    });
    
    if (!openingState) {
        openingState = historyAsc.find(h => {
            const ts = new Date(h.created_at || h.updated_at || new Date());
            return ts >= logicalStart;
        });
    }

    if (!openingState) {
        openingState = { available_balance: 0, available_bonus: 0, available_points: 0 };
    }

    const openingTotal = (parseFloat(openingState.available_balance) || 0) + (parseFloat(openingState.available_bonus) || 0);
    const openingPoints = parseFloat(openingState.available_points) || 0;

    // Use the original Ooredoo Storm recharge amount (extracted from "(Orig: <amount>)" when a manual
    // store discount was given) so store discounts do not create false Ooredoo pool discrepancies.
    const [{ rows: simRows }, { rows: stormRows }] = await Promise.all([
      db.query(`SELECT COALESCE(SUM(commission_points_snapshot), 0) AS total_points, COALESCE(SUM(real_price_snapshot), 0) AS total_cost 
                FROM session_sim_sales WHERE sold_at >= $1 AND is_voided = FALSE`, [logicalStart]),
      db.query(`SELECT COALESCE(SUM(
                  CASE
                    WHEN note ~ '\\(Orig: [0-9]+(\\.[0-9]+)?\\)'
                      THEN substring(note FROM '\\(Orig: ([0-9]+(?:\\.[0-9]+)?)\\)')::numeric
                    ELSE amount
                  END
                ), 0) AS total_amount 
                FROM session_storm_entries WHERE entered_at >= $1 AND is_voided = FALSE`, [logicalStart])
    ]);
    
    const simPoints = parseFloat(simRows[0]?.total_points || 0) || 0;
    const simCost = parseFloat(simRows[0]?.total_cost || 0) || 0;
    const stormAmount = parseFloat(stormRows[0]?.total_amount || 0) || 0;

    let manualRecharges = 0, manualRewards = 0, manualAdjustmentsBalance = 0, manualAdjustmentsPoints = 0, pointsConverted = 0, dzdConverted = 0;

    historyAsc.forEach(h => {
      if (!h.notes) return;
      const ts = new Date(h.created_at || h.updated_at || new Date());
      if (ts < logicalStart) return;

      const convMatch = h.notes.match(/\[CONVERSION\] Converted ([\d.]+) pts into ([\d.]+) DZD/);
      if (convMatch) { pointsConverted += parseFloat(convMatch[1]) || 0; dzdConverted += parseFloat(convMatch[2]) || 0; }
      
      const rechMatch = h.notes.match(/\[RECHARGE\] ([-]?[\d.]+)/);
      if (rechMatch) manualRecharges += parseFloat(rechMatch[1]) || 0;
      
      const rewMatch = h.notes.match(/\[REWARD\] ([-]?[\d.]+)/);
      if (rewMatch) manualRewards += parseFloat(rewMatch[1]) || 0;

      const adjBalMatch = h.notes.match(/\[ADJUST_BALANCE\] ([-]?[\d.]+)/);
      if (adjBalMatch) manualAdjustmentsBalance += parseFloat(adjBalMatch[1]) || 0;

      const adjPtsMatch = h.notes.match(/\[ADJUST_POINTS\] ([-]?[\d.]+)/);
      if (adjPtsMatch) manualAdjustmentsPoints += parseFloat(adjPtsMatch[1]) || 0;
    });

    const current = historyAsc.length > 0 ? historyAsc[historyAsc.length - 1] : { available_balance: 0, available_bonus: 0, available_points: 0 };
    const actualTotal = (parseFloat(current.available_balance) || 0) + (parseFloat(current.available_bonus) || 0);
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
        dzd_converted: dzdConverted 
      },
      audit: {
        points: { expected: expectedPoints, actual: actualPoints, discrepancy: actualPoints - expectedPoints },
        balance: { expected: expectedTotal, actual: actualTotal, discrepancy: actualTotal - expectedTotal }
      }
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
    sendSuccess(res, rows.map((r) => ({ id: r.id, name: r.name, location: r.location, current_cash: parseFloat(r.current_cash) || 0 })));
  });

  // Writes manual adjustments directly into register_ledger (and mirrors to store_register_state for legacy compatibility).
  const updateRegister = asyncHandler(async (req, res) => {
    requireFields(req.body, ['amount', 'type']);
    const storeId = parseId(req.params.id, 'store_id');
    if (!['add', 'subtract'].includes(req.body.type)) throw AppError.badRequest('type must be "add" or "subtract".', 'VALIDATION_ERROR');
    const type = req.body.type;
    const direction = type === 'add' ? 'in' : 'out';
    const amount = parseFloat(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw AppError.badRequest('Amount must be a positive number.', 'VALIDATION_ERROR');
    const note = req.body.note ? parseString(req.body.note, 'note', 500) : (direction === 'in' ? 'Cash added to the register by admin' : 'Cash taken from the register by admin');

    const nextBalance = await db.withTransaction(async (client) => {
      await lockStore(client, storeId);
      const current = await storeBalance(client, storeId);
      if (direction === 'out' && amount > current + 0.001) {
        throw AppError.badRequest('Adjustment results in a negative value.', 'NEGATIVE_RESULT');
      }

      await client.query(
        `INSERT INTO register_ledger
          (store_id, user_id, source, direction, entry_date, description, total_amount, created_by)
        VALUES ($1, $2, 'manual', $3, CURRENT_DATE, $4, $5, $2)`,
        [storeId, req.user.id, direction, note, amount]
      );

      const updated = current + (direction === 'in' ? amount : -amount);
      await client.query(
        `INSERT INTO store_register_state (store_id, cash_amount, updated_by, notes) VALUES ($1, $2, $3, $4)`,
        [storeId, Math.max(0, updated), req.user.id, note]
      );
      return updated;
    });

    audit({
      userId: req.user.id, action: 'INSERT', table: 'register_ledger', recordId: storeId,
      newValues: { store_id: storeId, direction, amount }, description: note, ip: req.clientIp,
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

  module.exports = { computeReconciliation, fetchOoredooBalances, loadCurrentPool, getPool, getRegisters, syncPoolWithOoredoo, autoConvertPoints, updatePool, getDailyReconciliation, updateRegister, getManualLedger };