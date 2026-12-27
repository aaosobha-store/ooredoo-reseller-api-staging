'use strict';

  const db = require('../config/db');
  const AppError = require('../utils/AppError');
  const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
  const { audit } = require('../utils/audit');
  const { requireFields, parseId, parseString, validateDateRange } = require('../utils/validators');
  const { fetchManualLedger } = require('../utils/prelevement');
  const { lockStore, storeBalance } = require('../utils/registerLedger');

  const loadCurrentPool = async () => {
    const { rows } = await db.query(`SELECT available_balance, available_bonus, available_points FROM global_pool_state ORDER BY id DESC LIMIT 1`);
    return rows[0] || { available_balance: 0, available_bonus: 0, available_points: 0 };
  };

  const getPool = asyncHandler(async (req, res) => {
    const pool = await loadCurrentPool();
    sendSuccess(res, { balance: parseFloat(pool.available_balance) || 0, bonus: parseFloat(pool.available_bonus) || 0, points: parseFloat(pool.available_points) || 0 });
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

  module.exports = { getPool, getRegisters, updatePool, updateRegister, getManualLedger };
