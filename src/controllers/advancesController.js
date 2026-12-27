'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendCreated, sendSuccess } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const { lockStore, storeBalance, getRegisterCash, rebuildSessionCollection } = require('../utils/registerLedger');
const {
  parseId,
  parsePositiveInt,
  parsePagination,
  parseString,
  validateAmount,
  validateVoidReason,
  parseDateOnly,
} = require('../utils/validators');

// ─── Constants ───────────────────────────────────────────────────────────────

const AMOUNT_LIMITS = { min: 0.01, max: 9999999999.99, decimals_allowed: 2 };
const NOTE_MAX_LEN  = 500;

// ─── Helpers ─────────────────────────────────────────────────────────────────

const parseNote = (raw) => {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw AppError.badRequest('"note" must be a string.', 'VALIDATION_ERROR');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > NOTE_MAX_LEN) {
    throw AppError.badRequest(
      `"note" must be at most ${NOTE_MAX_LEN} characters after trimming.`,
      'VALIDATION_ERROR'
    );
  }
  return trimmed;
};

const parseAdvanceAmount = (raw, fieldName = 'amount') => {
  try {
    return validateAmount(raw, { ...AMOUNT_LIMITS, fieldName });
  } catch (err) {
    if (err && err.isOperational && err.code === 'VALIDATION_ERROR') {
      throw AppError.badRequest(err.message, 'INVALID_AMOUNT');
    }
    throw err;
  }
};

const requireOpenSession = async (cashierId, client = db) => {
  const { rows } = await client.query(
    `SELECT cs.id, cs.store_id
       FROM cashier_sessions cs
      WHERE cs.cashier_id = $1 AND cs.status = 'open'
      ORDER BY cs.id DESC LIMIT 1`,
    [cashierId]
  );
  if (!rows[0]) {
    throw AppError.badRequest(
      'You have no open session. Open one before recording an advance.',
      'NO_OPEN_SESSION'
    );
  }
  return rows[0];
};

const loadOutstandingBalance = async (cashierId, client = db, month = null) => {
  const m = month || resolveMonth().month;
  const { rows } = await client.query(
    `SELECT
       COALESCE(SUM(amount) FILTER (WHERE direction = 'advance'   AND is_voided = FALSE), 0)
     - COALESCE(SUM(amount) FILTER (WHERE direction = 'repayment' AND is_voided = FALSE), 0)
       AS outstanding_balance
     FROM cashier_advances
     WHERE cashier_id = $1 AND month = $2`,
    [cashierId, m]
  );
  return parseFloat(rows[0].outstanding_balance) || 0;
};

const shapeRow = (row) => ({
  id:           row.id,
  cashier_id:   row.cashier_id,
  staff_id:     row.staff_id,
  month:        row.month,
  session_id:   row.session_id,
  direction:    row.direction,
  amount:       parseFloat(row.amount) || 0,
  note:         row.note,
  is_voided:    row.is_voided,
  voided_at:    row.voided_at,
  voided_by:    row.voided_by,
  void_reason:  row.void_reason,
  created_at:   row.created_at,
  created_by:   row.created_by,
});

// ─── POST /api/advances  — cashier records an advance ───────────────────────

const createAdvance = asyncHandler(async (req, res) => {
  if (req.user.role !== 'cashier') {
    throw AppError.forbidden(
      'Only cashiers can record their own advances.',
      'INSUFFICIENT_ROLE'
    );
  }

  const amount = parseAdvanceAmount(req.body.amount);
  const note   = parseNote(req.body.note);
  const { month } = resolveMonth();

  const result = await db.withTransaction(async (client) => {
    const session = await requireOpenSession(req.user.id, client);

    // Ensure the store's register + current open session has enough physical cash to cover the advance
    if (session.store_id) {
      await lockStore(client, session.store_id);
      const cash = await getRegisterCash(client, session.store_id, session.id);
      if (cash.available + 0.001 < amount) {
        throw AppError.badRequest(
          'The register does not have enough cash to cover this advance.',
          'INSUFFICIENT_REGISTER_CASH'
        ).withDetails({ current_balance: cash.available });
      }
    }

    const { rows } = await client.query(
      `INSERT INTO cashier_advances
         (cashier_id, session_id, direction, amount, note, created_by, month)
       VALUES ($1, $2, 'advance', $3, $4, $1, $5)
       RETURNING *`,
      [req.user.id, session.id, amount, note, month]
    );
    return rows[0];
  });

  audit({
    userId:      req.user.id,
    action:      'INSERT',
    table:       'cashier_advances',
    recordId:    result.id,
    newValues:   {
      cashier_id: result.cashier_id,
      session_id: result.session_id,
      direction:  'advance',
      amount,
      note,
      month:      result.month,
    },
    description: 'advance',
    ip:          req.clientIp,
  });

  sendCreated(res, shapeRow(result), 'Advance recorded.');
});

// ─── POST /api/advances/repayment  — admin records a repayment ──────────────

const createRepayment = asyncHandler(async (req, res) => {
  if (req.user.role !== 'admin') {
    throw AppError.forbidden(
      'Only admins can record repayments.',
      'INSUFFICIENT_ROLE'
    );
  }

  const cashierId = parsePositiveInt(req.body.cashier_id, 'cashier_id');
  const amount    = parseAdvanceAmount(req.body.amount);
  const note      = parseNote(req.body.note);
  const { month } = resolveMonth(req.body.month);

  const { row, balance_after } = await db.withTransaction(async (client) => {
    const { rows: userRows } = await client.query(
      `SELECT id, role, is_active FROM users WHERE id = $1`,
      [cashierId]
    );
    const user = userRows[0];
    if (!user || user.role !== 'cashier' || user.is_active !== true) {
      throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');
    }

    const balance = await loadOutstandingBalance(cashierId, client, month);

    if (amount > balance) {
      throw AppError.badRequest(
        'Repayment exceeds the cashier\'s outstanding balance for this month.',
        'REPAYMENT_EXCEEDS_BALANCE'
      ).withDetails({ current_balance: balance });
    }

    const { rows: insertRows } = await client.query(
      `INSERT INTO cashier_advances
         (cashier_id, session_id, direction, amount, note, created_by, month)
       VALUES ($1, NULL, 'repayment', $2, $3, $4, $5)
       RETURNING *`,
      [cashierId, amount, note, req.user.id, month]
    );

    const inserted = insertRows[0];
    const balanceAfter = Math.round((balance - amount) * 100) / 100;

    return { row: inserted, balance_after: balanceAfter };
  });

  audit({
    userId:      req.user.id,
    action:      'INSERT',
    table:       'cashier_advances',
    recordId:    row.id,
    newValues:   {
      cashier_id: row.cashier_id,
      session_id: null,
      direction:  'repayment',
      amount,
      note,
      month,
    },
    description: 'repayment',
    ip:          req.clientIp,
  });

  sendCreated(res, {
    ...shapeRow(row),
    outstanding_balance: balance_after,
  }, 'Repayment recorded.');
});

// ─── GET /api/advances/me  — cashier's own ledger and balance (scoped to month) ─

const getMyAdvances = asyncHandler(async (req, res) => {
  if (req.user.role !== 'cashier') {
    throw AppError.forbidden(
      'Only cashiers can view their own advance ledger.',
      'INSUFFICIENT_ROLE'
    );
  }

  const { limit, offset } = parsePagination(req.query);
  const { month } = resolveMonth(req.query.month);

  const [{ rows: items }, balance] = await Promise.all([
    db.query(
      `SELECT *
       FROM cashier_advances
       WHERE cashier_id = $1 AND month = $2
       ORDER BY created_at DESC, id DESC
       LIMIT $3 OFFSET $4`,
      [req.user.id, month, limit, offset]
    ),
    loadOutstandingBalance(req.user.id, db, month),
  ]);

  sendSuccess(res, {
    month,
    outstanding_balance: balance,
    items: items.map(shapeRow),
    limit,
    offset,
  });
});

// ─── GET /api/advances  — admin overview, one row per active cashier ────────

const getAllAdvances = asyncHandler(async (req, res) => {
  if (req.user.role !== 'admin') {
    throw AppError.forbidden(
      'Only admins can list every cashier\'s advance balance.',
      'INSUFFICIENT_ROLE'
    );
  }

  const month = resolveMonth(req.query.month).month;

  const { rows } = await db.query(
    `SELECT u.id                                AS cashier_id,
            u.full_name                         AS cashier_name,
            u.store_id                          AS store_id,
            s.name                              AS store_name,
            COALESCE(
              SUM(ca.amount) FILTER (
                WHERE ca.direction = 'advance'   AND ca.is_voided = FALSE
              ), 0
            )
            -
            COALESCE(
              SUM(ca.amount) FILTER (
                WHERE ca.direction = 'repayment' AND ca.is_voided = FALSE
              ), 0
            )                                   AS outstanding_balance,
            MAX(ca.created_at)
              FILTER (WHERE ca.is_voided = FALSE) AS last_activity_at
       FROM users u
       LEFT JOIN stores s           ON s.id = u.store_id
       LEFT JOIN cashier_advances ca ON ca.cashier_id = u.id AND ca.month = $1
      WHERE u.role = 'cashier' AND u.is_active = TRUE
      GROUP BY u.id, u.full_name, u.store_id, s.name
      ORDER BY outstanding_balance DESC, u.full_name ASC`,
    [month]
  );

  sendSuccess(res, rows.map((r) => ({
    cashier_id:          r.cashier_id,
    cashier_name:        r.cashier_name,
    store_id:            r.store_id,
    store_name:          r.store_name,
    outstanding_balance: parseFloat(r.outstanding_balance) || 0,
    last_activity_at:    r.last_activity_at,
  })));
});

// ─── GET /api/advances/cashier/:id  — admin drill-down ──────────────────────

const getCashierAdvances = asyncHandler(async (req, res) => {
  if (req.user.role !== 'admin') {
    throw AppError.forbidden(
      'Only admins can drill into another cashier\'s advance ledger.',
      'INSUFFICIENT_ROLE'
    );
  }

  const cashierId = parseId(req.params.id, 'cashier_id');
  const { limit, offset } = parsePagination(req.query);
  const { month } = resolveMonth(req.query.month);

  const { rows: userRows } = await db.query(
    `SELECT u.id, u.full_name, u.role, u.is_active, u.store_id, s.name AS store_name
       FROM users u
       LEFT JOIN stores s ON s.id = u.store_id
      WHERE u.id = $1`,
    [cashierId]
  );
  const cashier = userRows[0];
  if (!cashier || cashier.role !== 'cashier' || cashier.is_active !== true) {
    throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');
  }

  const [{ rows: items }, balance] = await Promise.all([
    db.query(
      `SELECT *
         FROM cashier_advances
        WHERE cashier_id = $1 AND month = $2
        ORDER BY created_at DESC, id DESC
        LIMIT $3 OFFSET $4`,
      [cashierId, month, limit, offset]
    ),
    loadOutstandingBalance(cashierId, db, month),
  ]);

  sendSuccess(res, {
    cashier: {
      id:         cashier.id,
      full_name:  cashier.full_name,
      store_id:   cashier.store_id,
      store_name: cashier.store_name,
    },
    month,
    outstanding_balance: balance,
    items:               items.map(shapeRow),
    limit,
    offset,
  });
});

// ─── POST /api/advances/:id/void  — shared cashier + admin endpoint ─────────

const voidAdvance = asyncHandler(async (req, res) => {
  const advanceId = parseId(req.params.id, 'id');
  const reason = validateVoidReason(
    req.body.reason !== undefined ? req.body.reason : req.body.void_reason
  );

  const updated = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id, cashier_id, session_id, direction, amount, is_voided, created_by
         FROM cashier_advances
        WHERE id = $1
        FOR UPDATE`,
      [advanceId]
    );
    const row = rows[0];
    if (!row) throw AppError.notFound('Advance not found.');

    if (row.is_voided) {
      throw AppError.conflict(
        'This advance row is already voided.',
        'ALREADY_VOIDED'
      );
    }

    if (req.user.role === 'cashier') {
      if (row.cashier_id !== req.user.id) {
        throw AppError.forbidden('Not your advance row.', 'FORBIDDEN');
      }

      const { rows: openRows } = await client.query(
        `SELECT id FROM cashier_sessions
          WHERE cashier_id = $1 AND status = 'open'
          ORDER BY id DESC LIMIT 1`,
        [req.user.id]
      );
      const openSessionId = openRows[0]?.id ?? null;
      if (openSessionId === null || row.session_id !== openSessionId) {
        throw AppError.forbidden(
          'Cashiers can only void advances from their currently open session.',
          'FORBIDDEN'
        );
      }
    } else if (req.user.role !== 'admin') {
      throw AppError.forbidden('Insufficient role.', 'INSUFFICIENT_ROLE');
    }

    const { rows: updatedRows } = await client.query(
      `UPDATE cashier_advances
          SET is_voided   = TRUE,
              voided_at   = NOW(),
              voided_by   = $1,
              void_reason = $2
        WHERE id = $3
        RETURNING *`,
      [req.user.id, reason, advanceId]
    );

    // If this advance belonged to an already-closed session, recompute the session's register_ledger entry
    if (row.session_id) {
      await rebuildSessionCollection(client, row.session_id);
    }

    return { ...updatedRows[0], _direction: row.direction };
  });

  audit({
    userId:      req.user.id,
    action:      'VOID',
    table:       'cashier_advances',
    recordId:    updated.id,
    oldValues:   { is_voided: false, direction: updated._direction },
    newValues:   {
      is_voided: true,
      direction: updated._direction,
      void_reason: reason,
    },
    description: updated._direction,
    ip:          req.clientIp,
  });

  sendSuccess(res, {
    id:         updated.id,
    is_voided:  updated.is_voided,
    voided_at:  updated.voided_at,
    voided_by:  updated.voided_by,
  }, 200, 'Advance voided.');
});

// ─── Payroll ────────────────────────────────────────────────────────────────

const SALARY_LIMITS = { min: 0, max: 9999999.99, decimals_allowed: 2 };

const PAYROLL_SETTING_DEFAULTS = {
  sim_commission:           50,
  app_install_commission:   25,
  new_client_commission:    25,
  daily_storm_threshold:    25000,
  daily_storm_bonus:        100,
  punctuality_daily_bonus:  35,
  punctuality_grace_minutes: 15,
  looks_bonus:              0,
  top_storm_bonus:          1000,
  absence_day_penalty:      0,
  insurance_amount:         0,
};

const normalizeDaysOff = (raw) => {
  if (raw === undefined || raw === null || raw === '') return '';
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  const valid = [...new Set(
    items
      .map((x) => String(x).trim())
      .filter((x) => /^[0-6]$/.test(x))
      .map((x) => Number(x))
  )].sort((a, b) => a - b);
  return valid.join(',');
};

let payrollSchemaInitialized = false;

/**
 * Automatically ensures the new commission & work-schedule columns exist on `users`
 * and seeds the default commission rates into `payroll_settings` without requiring
 * manual migration execution.
 */
const ensurePayrollSchema = async (client = db) => {
  if (payrollSchemaInitialized) return;
  // 1. Ensure users columns
  try {
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS new_client_commission_enabled BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_storm_bonus_enabled BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS work_start_time VARCHAR(5) DEFAULT '08:00';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS work_end_time VARCHAR(5) DEFAULT '15:00';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS days_off VARCHAR(32) NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS schedule_effective_from DATE DEFAULT date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers'))::date;
      ALTER TABLE cashier_sessions ADD COLUMN IF NOT EXISTS shift_mode VARCHAR(20) NOT NULL DEFAULT 'regular';
      ALTER TABLE cashier_sessions ADD COLUMN IF NOT EXISTS covered_cashier_id INT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE cashier_sessions ADD COLUMN IF NOT EXISTS shift_start_override VARCHAR(5);
      ALTER TABLE cashier_sessions DROP CONSTRAINT IF EXISTS one_session_per_cashier_per_day;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cashier_sessions_one_open
        ON cashier_sessions (cashier_id) WHERE (status = 'open'::public.session_status);
      ALTER TABLE salary_adjustments DROP CONSTRAINT IF EXISTS salary_adjustments_amount_check;
      ALTER TABLE salary_adjustments ADD CONSTRAINT salary_adjustments_amount_check CHECK (amount >= 0);
      ALTER TABLE salary_adjustments DROP CONSTRAINT IF EXISTS salary_adjustments_kind_check;
      ALTER TABLE salary_adjustments ADD CONSTRAINT salary_adjustments_kind_check
        CHECK (kind::text = ANY (ARRAY['absence', 'bonus', 'penalty', 'day_off']));
      ALTER TABLE users ALTER COLUMN app_commission_enabled SET DEFAULT TRUE;
      ALTER TABLE users ALTER COLUMN hours_bonus_enabled SET DEFAULT TRUE;
      UPDATE users SET app_commission_enabled = TRUE WHERE role = 'cashier' AND app_commission_enabled IS NULL;
      UPDATE users SET hours_bonus_enabled = TRUE WHERE role = 'cashier' AND hours_bonus_enabled IS NULL;
      UPDATE users SET work_start_time = '08:00' WHERE role = 'cashier' AND (work_start_time IS NULL OR work_start_time = '');
      UPDATE users SET work_end_time = '15:00' WHERE role = 'cashier' AND (work_end_time IS NULL OR work_end_time = '');
      UPDATE users SET days_off = '' WHERE days_off IS NULL;
      UPDATE users SET schedule_effective_from = date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers'))::date WHERE schedule_effective_from IS NULL;
    `);
  } catch (_) {}

  // 2. Ensure payroll_settings_history table exists
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS payroll_settings_history (
        id SERIAL PRIMARY KEY,
        effective_from DATE NOT NULL,
        sim_commission NUMERIC(12,2) NOT NULL DEFAULT 50,
        app_install_commission NUMERIC(12,2) NOT NULL DEFAULT 25,
        new_client_commission NUMERIC(12,2) NOT NULL DEFAULT 25,
        daily_storm_threshold NUMERIC(12,2) NOT NULL DEFAULT 25000,
        daily_storm_bonus NUMERIC(12,2) NOT NULL DEFAULT 100,
        punctuality_daily_bonus NUMERIC(12,2) NOT NULL DEFAULT 35,
        punctuality_grace_minutes NUMERIC(12,2) NOT NULL DEFAULT 15,
        looks_bonus NUMERIC(12,2) NOT NULL DEFAULT 0,
        top_storm_bonus NUMERIC(12,2) NOT NULL DEFAULT 1000,
        absence_day_penalty NUMERIC(12,2) NOT NULL DEFAULT 0,
        insurance_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        created_by INT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_payroll_settings_history_eff
        ON payroll_settings_history (effective_from DESC, id DESC);
      CREATE TABLE IF NOT EXISTS cashier_product_requests (
        id SERIAL PRIMARY KEY,
        cashier_id INT NOT NULL REFERENCES users(id),
        store_id INT REFERENCES stores(id),
        session_id INT REFERENCES cashier_sessions(id),
        product_type VARCHAR(30) NOT NULL DEFAULT 'product',
        product_id INT,
        offer_id INT,
        product_name VARCHAR(200) NOT NULL,
        quantity INT NOT NULL DEFAULT 1,
        customer_name VARCHAR(150),
        customer_phone VARCHAR(30),
        urgency VARCHAR(20) NOT NULL DEFAULT 'normal',
        note VARCHAR(500),
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        admin_note VARCHAR(500),
        resolved_by INT REFERENCES users(id),
        resolved_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_cashier_product_requests_status
        ON cashier_product_requests (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_cashier_product_requests_cashier
        ON cashier_product_requests (cashier_id, created_at DESC);
    `);
  } catch (_) {}

  // 3. Drop any restrictive CHECK constraint on payroll_settings.key so all new keys can be saved
  try {
    await client.query(`
      DO $$
      DECLARE r RECORD;
      BEGIN
        FOR r IN (
          SELECT conname
            FROM pg_constraint
           WHERE conrelid = 'payroll_settings'::regclass
             AND contype = 'c'
        ) LOOP
          EXECUTE 'ALTER TABLE payroll_settings DROP CONSTRAINT IF EXISTS ' || quote_ident(r.conname);
        END LOOP;
      END $$;
    `);
  } catch (_) {}

  // 4. Seed payroll_settings keys
  try {
    for (const [k, v] of Object.entries(PAYROLL_SETTING_DEFAULTS)) {
      await client.query(
        `INSERT INTO payroll_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
        [k, v]
      );
    }
    await client.query(
      `UPDATE payroll_settings SET value = 25 WHERE key = 'app_install_commission' AND value::numeric = 0`
    );
    await client.query(
      `UPDATE payroll_settings SET value = 0 WHERE key = 'hours_bonus' AND value::numeric <> 0`
    );
  } catch (_) {}

  // 5. Seed payroll_settings_history if empty
  try {
    const { rows: histCheck } = await client.query(`SELECT COUNT(*)::int AS cnt FROM payroll_settings_history`);
    if ((histCheck[0]?.cnt || 0) === 0) {
      await client.query(`
        INSERT INTO payroll_settings_history (
          effective_from,
          sim_commission, app_install_commission, new_client_commission,
          daily_storm_threshold, daily_storm_bonus,
          punctuality_daily_bonus, punctuality_grace_minutes,
          looks_bonus, top_storm_bonus, absence_day_penalty, insurance_amount
        ) VALUES (
          '2000-01-01'::date,
          0, 0, 0,
          25000, 0,
          0, 15,
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'looks_bonus'), 0),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'top_storm_bonus'), 1000),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'absence_day_penalty'), 0),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'insurance_amount'), 0)
        ), (
          date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers'))::date,
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'sim_commission'), 50),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'app_install_commission'), 25),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'new_client_commission'), 25),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'daily_storm_threshold'), 25000),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'daily_storm_bonus'), 100),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'punctuality_daily_bonus'), 35),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'punctuality_grace_minutes'), 15),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'looks_bonus'), 0),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'top_storm_bonus'), 1000),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'absence_day_penalty'), 0),
          COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'insurance_amount'), 0)
        )
      `);
    }
    try {
      await client.query(`
        CREATE OR REPLACE VIEW public.v_session_live_totals AS
        SELECT cs.id AS session_id,
           cs.cashier_id,
           u.full_name AS cashier_name,
           cs.store_id,
           s.name AS store_name,
           cs.session_date,
           cs.opening_cash,
           COALESCE(sim.sim_units_sold, (0)::bigint) AS sim_units_sold,
           COALESCE(sim.sim_total_real_price, (0)::numeric) AS sim_total_real_price,
           COALESCE(sim.sim_total_selling_price, (0)::numeric) AS sim_total_selling_price,
           COALESCE(sim.sim_total_points, (0)::bigint) AS sim_total_points,
           COALESCE(sim.sim_total_commission, (0)::numeric) AS sim_total_commission,
           COALESCE(sim.sim_total_profit, (0)::numeric) AS sim_total_profit,
           COALESCE(storm.storm_total, (0)::numeric) AS storm_total,
           COALESCE(acc.accessories_total, (0)::numeric) AS accessories_total,
           COALESCE(acc.accessories_total_real_price, (0)::numeric) AS accessories_total_real_price,
           COALESCE(acc.accessories_total_commission, (0)::numeric) AS accessories_total_commission,
           COALESCE(acc.accessories_total_profit, (0)::numeric) AS accessories_total_profit,
           COALESCE(debt.debt_total, (0)::numeric) AS debt_total,
           COALESCE(exp.expense_total, (0)::numeric) AS expense_total,
           COALESCE(adv.advance_total, (0)::numeric) AS advance_total,
           (COALESCE(sim.sim_total_commission, (0)::numeric) + COALESCE(acc.accessories_total_commission, (0)::numeric)) AS total_cashier_benefit,
           ((COALESCE(sim.loyalty_points_redeemed, (0)::numeric) + COALESCE(storm.loyalty_points_redeemed, (0)::numeric)) + COALESCE(acc.loyalty_points_redeemed, (0)::numeric)) AS loyalty_points_redeemed,
           ((COALESCE(sim.loyalty_driven_revenue, (0)::numeric) + COALESCE(storm.loyalty_driven_revenue, (0)::numeric)) + COALESCE(acc.loyalty_driven_revenue, (0)::numeric)) AS loyalty_driven_revenue,
           ((((cs.opening_cash + COALESCE(sim.sim_total_selling_price, (0)::numeric)) + COALESCE(storm.storm_total, (0)::numeric)) + COALESCE(acc.accessories_total, (0)::numeric)) - (((((((COALESCE(sim.loyalty_points_redeemed, (0)::numeric) + COALESCE(storm.loyalty_points_redeemed, (0)::numeric)) + COALESCE(acc.loyalty_points_redeemed, (0)::numeric)) * COALESCE(( SELECT loyalty_settings.value
                  FROM public.loyalty_settings
                 WHERE ((loyalty_settings.key)::text = 'point_to_dzd_value'::text)
                LIMIT 1), (1)::numeric)) + COALESCE(debt.debt_total, (0)::numeric)) + COALESCE(exp.expense_total, (0)::numeric)) + COALESCE(adv.advance_total, (0)::numeric)) + COALESCE(card.card_total, (0)::numeric))) AS expected_register_cash,
           COALESCE(card.card_total, (0)::numeric) AS card_total
          FROM (((((((((public.cashier_sessions cs
            JOIN public.users u ON ((u.id = cs.cashier_id)))
            JOIN public.stores s ON ((s.id = cs.store_id)))
            LEFT JOIN ( SELECT session_sim_sales.session_id,
                   count(session_sim_sales.id) AS sim_units_sold,
                   sum(session_sim_sales.real_price_snapshot) AS sim_total_real_price,
                   sum(session_sim_sales.selling_price_snapshot) AS sim_total_selling_price,
                   sum(session_sim_sales.commission_points_snapshot) AS sim_total_points,
                   sum(session_sim_sales.commission_snapshot) AS sim_total_commission,
                   sum((((session_sim_sales.commission_points_snapshot)::numeric + session_sim_sales.selling_price_snapshot) - session_sim_sales.real_price_snapshot)) AS sim_total_profit,
                   sum(session_sim_sales.loyalty_redeemed_snapshot) AS loyalty_points_redeemed,
                   sum(session_sim_sales.selling_price_snapshot) FILTER (WHERE (session_sim_sales.customer_id IS NOT NULL)) AS loyalty_driven_revenue
                  FROM public.session_sim_sales
                 WHERE (session_sim_sales.is_voided = false)
                 GROUP BY session_sim_sales.session_id) sim ON ((sim.session_id = cs.id)))
            LEFT JOIN ( SELECT session_storm_entries.session_id,
                   sum(session_storm_entries.amount) AS storm_total,
                   sum(session_storm_entries.loyalty_redeemed_snapshot) AS loyalty_points_redeemed,
                   sum(session_storm_entries.amount) FILTER (WHERE (session_storm_entries.customer_id IS NOT NULL)) AS loyalty_driven_revenue
                  FROM public.session_storm_entries
                 WHERE (session_storm_entries.is_voided = false)
                 GROUP BY session_storm_entries.session_id) storm ON ((storm.session_id = cs.id)))
            LEFT JOIN ( SELECT session_accessory_sales.session_id,
                   sum(session_accessory_sales.price_snapshot) AS accessories_total,
                   sum(session_accessory_sales.real_price_snapshot) AS accessories_total_real_price,
                   sum(session_accessory_sales.commission_snapshot) AS accessories_total_commission,
                   sum((session_accessory_sales.price_snapshot - session_accessory_sales.real_price_snapshot)) AS accessories_total_profit,
                   sum(session_accessory_sales.loyalty_redeemed_snapshot) AS loyalty_points_redeemed,
                   sum(session_accessory_sales.price_snapshot) FILTER (WHERE (session_accessory_sales.customer_id IS NOT NULL)) AS loyalty_driven_revenue
                  FROM public.session_accessory_sales
                 WHERE ((session_accessory_sales.is_voided = false) AND (session_accessory_sales.returned_at IS NULL))
                 GROUP BY session_accessory_sales.session_id) acc ON ((acc.session_id = cs.id)))
            LEFT JOIN ( SELECT session_debts.session_id,
                   sum(session_debts.amount) AS debt_total
                  FROM public.session_debts
                 WHERE (session_debts.is_voided = false)
                 GROUP BY session_debts.session_id) debt ON ((debt.session_id = cs.id)))
            LEFT JOIN ( SELECT register_expenses.session_id,
                   sum(register_expenses.amount) AS expense_total
                  FROM public.register_expenses
                 WHERE (register_expenses.is_voided = false)
                 GROUP BY register_expenses.session_id) exp ON ((exp.session_id = cs.id)))
            LEFT JOIN ( SELECT cashier_advances.session_id,
                   sum(cashier_advances.amount) AS advance_total
                  FROM public.cashier_advances
                 WHERE ((cashier_advances.is_voided = false) AND ((cashier_advances.direction)::text = 'advance'::text))
                 GROUP BY cashier_advances.session_id) adv ON ((adv.session_id = cs.id)))
            LEFT JOIN ( SELECT session_card_payments.session_id,
                   sum(session_card_payments.amount) AS card_total
                  FROM public.session_card_payments
                 WHERE (session_card_payments.is_voided = false)
                 GROUP BY session_card_payments.session_id) card ON ((card.session_id = cs.id)));
      `);
    } catch (_) {}
    payrollSchemaInitialized = true;
  } catch (_) {}
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** "YYYY-MM" (default: current month) -> { month, from, to } with `to` exclusive. */
const resolveMonth = (raw) => {
  const now = new Date();
  let y = now.getFullYear();
  let m = now.getMonth() + 1;
  if (raw !== undefined && raw !== '') {
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(raw));
    if (!match) throw AppError.badRequest('"month" must be in YYYY-MM format.', 'VALIDATION_ERROR');
    y = parseInt(match[1], 10);
    m = parseInt(match[2], 10);
  }
  const pad = (n) => String(n).padStart(2, '0');
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return { month: `${y}-${pad(m)}`, from: `${y}-${pad(m)}-01`, to: `${ny}-${pad(nm)}-01` };
};

// $1 = first day of month, $2 = first day of next month.
const PAYROLL_SQL = `
  SELECT u.id AS cashier_id, u.full_name AS cashier_name, u.store_id, st.name AS store_name,
         COALESCE(u.app_commission_enabled, TRUE)        AS app_commission_enabled,
         COALESCE(u.new_client_commission_enabled, TRUE) AS new_client_commission_enabled,
         COALESCE(u.daily_storm_bonus_enabled, TRUE)     AS daily_storm_bonus_enabled,
         u.looks_bonus_enabled,
         COALESCE(u.hours_bonus_enabled, TRUE)           AS hours_bonus_enabled,
         u.insurance_enabled,
         COALESCE(NULLIF(u.work_start_time, ''), '08:00') AS work_start_time,
         COALESCE(NULLIF(u.work_end_time, ''), '15:00')   AS work_end_time,
         COALESCE(u.days_off, '')                         AS days_off,
         to_char(COALESCE(u.schedule_effective_from, date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers'))::date), 'YYYY-MM-DD') AS schedule_effective_from,
         to_char(COALESCE(ps.effective_from, date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers'))::date), 'YYYY-MM-DD') AS settings_effective_from,
         COALESCE(ps.sim_commission, 0)                  AS sim_commission_rate,
         COALESCE(ps.app_install_commission, 0)          AS app_install_commission_rate,
         COALESCE(ps.new_client_commission, 0)           AS new_client_commission_rate,
         COALESCE(ps.daily_storm_threshold, 25000)       AS daily_storm_threshold_amount,
         COALESCE(ps.daily_storm_bonus, 0)               AS daily_storm_bonus_rate,
         COALESCE(ps.punctuality_daily_bonus, 0)         AS punctuality_daily_bonus_rate,
         COALESCE(ps.punctuality_grace_minutes, 15)      AS punctuality_grace_minutes,
         COALESCE(ps.looks_bonus, 0)                     AS looks_bonus_amount,
         COALESCE(ps.top_storm_bonus, 1000)              AS top_storm_bonus_amount,
         COALESCE(ps.absence_day_penalty, 0)             AS absence_day_penalty_amount,
         COALESCE(ps.insurance_amount, 0)                AS insurance_amount_setting,
         COALESCE(storm.total, 0)                  AS storm_total,
         COALESCE(topstorm.total, 0)               AS top_storm_total,
         COALESCE(dailystorm.qualifying_days, 0)   AS daily_storm_days,
         COALESCE(newclients.total_created_count, 0) AS new_clients_total_created,
         COALESCE(newclients.invalid_clients_count, 0) AS new_clients_invalid_count,
         COALESCE(newclients.clients_count, 0)     AS new_clients_count,
         COALESCE(punct.punctual_days, 0)          AS punctual_days,
         COALESCE(punct.on_time_work_days, 0)      AS on_time_work_days,
         COALESCE(punct.off_days_counted, 0)       AS off_days_counted,
         COALESCE(punct.auto_absence_days, 0)      AS auto_absence_days,
         COALESCE(punct.closed_sessions_count, 0)  AS closed_sessions_count,
         COALESCE(bs.base_salary, 0)               AS base_salary,
         COALESCE(sim.units, 0)                    AS sim_units,
         COALESCE(sim.commission, 0)               AS sim_commission,
         COALESCE(sim.app_installs, 0)             AS app_installs,
         COALESCE(sim.app_commission, 0)           AS app_commission_earned,
         COALESCE(acc.units, 0)                    AS accessory_units,
         COALESCE(acc.commission, 0)               AS accessory_commission,
         COALESCE(adv.outstanding, 0)              AS outstanding_advance,
         COALESCE(pay.paid, 0)                     AS paid_amount,
         COALESCE(pay.deducted, 0)                 AS advance_deducted,
         COALESCE(pay.extra, 0)                    AS payment_extra,
         COALESCE(pay.insurance_paid, 0)           AS insurance_paid,
         COALESCE(adj.absence_days, 0)             AS absence_days,
         COALESCE(adj.absence_penalty, 0)          AS absence_penalty,
         COALESCE(adj.manual_bonus, 0)             AS manual_bonus,
         COALESCE(adj.manual_penalty, 0)           AS manual_penalty
    FROM users u
    LEFT JOIN stores st ON st.id = u.store_id
    LEFT JOIN LATERAL (
      SELECT h.*
        FROM payroll_settings_history h
       WHERE h.effective_from <= ($2::date - 1)
       ORDER BY h.effective_from DESC, h.id DESC
       LIMIT 1
    ) ps ON TRUE
    LEFT JOIN LATERAL (
      SELECT h.base_salary
        FROM cashier_salary_history h
       WHERE h.cashier_id = u.id
         AND h.effective_from <= LEAST($2::date - 1, CURRENT_DATE)
       ORDER BY h.effective_from DESC, h.id DESC
       LIMIT 1
    ) bs ON TRUE
    LEFT JOIN LATERAL (
      SELECT COUNT(*) FILTER (WHERE ss.is_voided = FALSE) AS units,
             COALESCE(SUM(
               CASE WHEN COALESCE(ss.commission_snapshot, 0) > 0
                    THEN ss.commission_snapshot
                    WHEN cs.session_date >= COALESCE(ps.effective_from, '2000-01-01'::date)
                    THEN COALESCE(ps.sim_commission, 0)
                    ELSE 0
               END
             ) FILTER (WHERE ss.is_voided = FALSE), 0) AS commission,
             COUNT(*) FILTER (WHERE ss.is_voided = FALSE AND ss.my_ooredoo_app_installed) AS app_installs,
             COALESCE(SUM(
               CASE WHEN COALESCE(ss.app_commission_snapshot, 0) > 0
                    THEN ss.app_commission_snapshot
                    WHEN cs.session_date >= COALESCE(ps.effective_from, '2000-01-01'::date)
                    THEN COALESCE(ps.app_install_commission, 0)
                    ELSE 0
               END
             ) FILTER (WHERE ss.is_voided = FALSE AND ss.my_ooredoo_app_installed), 0) AS app_commission
        FROM session_sim_sales ss
        JOIN cashier_sessions cs ON cs.id = ss.session_id
       WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date
    ) sim ON TRUE
    LEFT JOIN LATERAL (
      SELECT COUNT(*) FILTER (WHERE sa.is_voided = FALSE AND sa.returned_at IS NULL) AS units,
             COALESCE(SUM(sa.commission_snapshot) FILTER (WHERE sa.is_voided = FALSE AND sa.returned_at IS NULL), 0) AS commission
        FROM session_accessory_sales sa
        JOIN cashier_sessions cs ON cs.id = sa.session_id
       WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date
    ) acc ON TRUE
    LEFT JOIN LATERAL (
      SELECT
        CASE WHEN COALESCE(ps.new_client_commission, 0) > 0
             THEN COUNT(*)::int ELSE 0 END AS total_created_count,
        CASE WHEN COALESCE(ps.new_client_commission, 0) > 0
             THEN COUNT(*) FILTER (WHERE cv.status = 'invalid')::int ELSE 0 END AS invalid_clients_count,
        CASE WHEN COALESCE(ps.new_client_commission, 0) > 0
             THEN COUNT(*) FILTER (WHERE COALESCE(cv.status, 'valid') <> 'invalid')::int ELSE 0 END AS clients_count
        FROM customers c
        LEFT JOIN customer_validations cv ON cv.customer_id = c.id
       WHERE c.created_by = u.id
         AND (c.created_at AT TIME ZONE 'Africa/Algiers')::date >= GREATEST($1::date, COALESCE(ps.effective_from, $1::date))
         AND (c.created_at AT TIME ZONE 'Africa/Algiers')::date < $2::date
         AND c.phone_number <> 'LEGACY-UNKNOWN'
    ) newclients ON TRUE
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(ca.amount) FILTER (WHERE ca.direction = 'advance'   AND ca.is_voided = FALSE), 0)
           - COALESCE(SUM(ca.amount) FILTER (WHERE ca.direction = 'repayment' AND ca.is_voided = FALSE), 0)
             AS outstanding
        FROM cashier_advances ca
       WHERE ca.cashier_id = u.id AND ca.month = to_char($1::date, 'YYYY-MM')
    ) adv ON TRUE
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(sp.amount), 0)           AS paid,
             COALESCE(SUM(sp.advance_deducted), 0) AS deducted,
             COALESCE(SUM(sp.extra_amount), 0)     AS extra,
             COALESCE(SUM(sp.insurance_amount), 0) AS insurance_paid
        FROM salary_payments sp
       WHERE sp.cashier_id = u.id
         AND sp.month = to_char($1::date, 'YYYY-MM')
         AND sp.is_voided = FALSE
    ) pay ON TRUE
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(sa.days)   FILTER (WHERE sa.kind = 'absence' AND sa.is_voided = FALSE), 0) AS absence_days,
             COALESCE(SUM(sa.amount) FILTER (WHERE sa.kind = 'absence' AND sa.is_voided = FALSE), 0) AS absence_penalty,
             COALESCE(SUM(sa.amount) FILTER (WHERE sa.kind = 'bonus'   AND sa.is_voided = FALSE), 0) AS manual_bonus,
             COALESCE(SUM(sa.amount) FILTER (WHERE sa.kind = 'penalty' AND sa.is_voided = FALSE), 0) AS manual_penalty
        FROM salary_adjustments sa
       WHERE sa.cashier_id = u.id
         AND sa.month = to_char($1::date, 'YYYY-MM')
    ) adj ON TRUE
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(x.amount) FILTER (WHERE x.is_voided = FALSE), 0) AS total
        FROM session_storm_entries x
        JOIN cashier_sessions cs ON cs.id = x.session_id
       WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date
    ) storm ON TRUE
    LEFT JOIN LATERAL (
      SELECT
        CASE WHEN COALESCE(ps.daily_storm_bonus, 0) > 0
             THEN COUNT(*)::int ELSE 0 END AS qualifying_days
        FROM (
          SELECT cs.session_date, SUM(x.amount) AS day_storm
            FROM session_storm_entries x
            JOIN cashier_sessions cs ON cs.id = x.session_id
           WHERE cs.cashier_id = u.id
             AND x.is_voided = FALSE
             AND cs.session_date >= GREATEST($1::date, COALESCE(ps.effective_from, $1::date))
             AND cs.session_date < $2::date
           GROUP BY cs.session_date
          HAVING SUM(x.amount) > COALESCE(ps.daily_storm_threshold, 25000)
        ) ds
    ) dailystorm ON TRUE
    LEFT JOIN LATERAL (
      WITH grace AS (
        SELECT COALESCE(ps.punctuality_grace_minutes, 15) AS mins,
               GREATEST(
                 $1::date,
                 COALESCE(ps.effective_from, $1::date),
                 COALESCE(u.schedule_effective_from, $1::date)
               ) AS start_date,
               (COALESCE(NULLIF(u.work_start_time, ''), '08:00')::time) AS start_time,
               (NOW() AT TIME ZONE 'Africa/Algiers')::date AS today_algiers,
               (NOW() AT TIME ZONE 'Africa/Algiers')::time AS now_time_algiers
      ),
      work_days AS (
        SELECT
          COUNT(DISTINCT cs.session_date)::int AS total_session_days,
          CASE WHEN COALESCE(ps.punctuality_daily_bonus, 0) > 0 THEN
            COUNT(DISTINCT cs.session_date) FILTER (
              WHERE cs.session_date >= (SELECT start_date FROM grace)
                AND EXTRACT(EPOCH FROM (
                      ((cs.created_at AT TIME ZONE 'Africa/Algiers')::time) -
                      COALESCE(
                        NULLIF(cs.shift_start_override, '')::time,
                        (SELECT NULLIF(u2.work_start_time, '')::time
                           FROM cashier_sessions cs_sw
                           JOIN users u2 ON u2.id = cs_sw.cashier_id
                          WHERE cs_sw.session_date = cs.session_date
                            AND cs_sw.shift_mode = 'swap'
                            AND cs_sw.covered_cashier_id = u.id
                          ORDER BY cs_sw.id DESC LIMIT 1),
                        (SELECT start_time FROM grace)
                      )
                    )) / 60.0 <= (SELECT mins FROM grace)
            )::int
          ELSE 0 END AS on_time_work_days
        FROM cashier_sessions cs
        WHERE cs.cashier_id = u.id
          AND cs.session_date >= $1::date
          AND cs.session_date < $2::date
      ),
      off_days AS (
        SELECT
          COUNT(*)::int AS off_days_counted
        FROM generate_series(
          (SELECT start_date FROM grace),
          LEAST($2::date - 1, (SELECT today_algiers FROM grace)),
          '1 day'::interval
        ) AS d(day_date)
        WHERE (SELECT start_date FROM grace) <= LEAST($2::date - 1, (SELECT today_algiers FROM grace))
          AND (
            (COALESCE(u.days_off, '') <> '' AND EXTRACT(DOW FROM d.day_date)::int::text = ANY(string_to_array(u.days_off, ',')))
            OR EXISTS (
              SELECT 1 FROM salary_adjustments sa_do
               WHERE sa_do.cashier_id = u.id
                 AND sa_do.kind = 'day_off'
                 AND sa_do.is_voided = FALSE
                 AND sa_do.absence_date = d.day_date::date
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM cashier_sessions cs2
             WHERE cs2.cashier_id = u.id
               AND cs2.session_date = d.day_date::date
          )
      ),
      auto_absences AS (
        SELECT
          COUNT(*)::int AS auto_absence_days
        FROM generate_series(
          (SELECT start_date FROM grace),
          LEAST($2::date - 1, (SELECT today_algiers FROM grace)),
          '1 day'::interval
        ) AS d(day_date)
        CROSS JOIN LATERAL (
          SELECT COALESCE(
            (SELECT NULLIF(cs_ov.shift_start_override, '')::time
               FROM cashier_sessions cs_ov
              WHERE cs_ov.cashier_id = u.id
                AND cs_ov.session_date = d.day_date::date
                AND NULLIF(cs_ov.shift_start_override, '') IS NOT NULL
              ORDER BY cs_ov.id ASC LIMIT 1),
            (SELECT NULLIF(u2.work_start_time, '')::time
               FROM cashier_sessions cs_sw
               JOIN users u2 ON u2.id = cs_sw.cashier_id
              WHERE cs_sw.session_date = d.day_date::date
                AND cs_sw.shift_mode = 'swap'
                AND cs_sw.covered_cashier_id = u.id
              ORDER BY cs_sw.id DESC LIMIT 1),
            (SELECT start_time FROM grace)
          ) AS eff_start_time
        ) es
        WHERE (SELECT start_date FROM grace) <= LEAST($2::date - 1, (SELECT today_algiers FROM grace))
          AND (
            COALESCE(u.days_off, '') = ''
            OR NOT (EXTRACT(DOW FROM d.day_date)::int::text = ANY(string_to_array(u.days_off, ',')))
          )
          AND (
            d.day_date::date < (SELECT today_algiers FROM grace)
            OR (
              d.day_date::date = (SELECT today_algiers FROM grace)
              AND (SELECT now_time_algiers FROM grace) > (es.eff_start_time + interval '2 hours')
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM cashier_sessions cs3
             WHERE cs3.cashier_id = u.id
               AND cs3.session_date = d.day_date::date
               AND ((cs3.created_at AT TIME ZONE 'Africa/Algiers')::time) <= (
                 COALESCE(NULLIF(cs3.shift_start_override, '')::time, es.eff_start_time) + interval '2 hours'
               )
          )
          AND NOT EXISTS (
            SELECT 1 FROM salary_adjustments sa
             WHERE sa.cashier_id = u.id
               AND sa.kind IN ('absence', 'day_off')
               AND sa.is_voided = FALSE
               AND sa.absence_date = d.day_date::date
          )
      )
      SELECT
        COALESCE(work_days.total_session_days, 0)::int AS closed_sessions_count,
        COALESCE(work_days.on_time_work_days, 0)::int AS on_time_work_days,
        COALESCE(off_days.off_days_counted, 0)::int AS off_days_counted,
        COALESCE(work_days.on_time_work_days, 0)::int AS punctual_days,
        COALESCE(auto_absences.auto_absence_days, 0)::int AS auto_absence_days
      FROM work_days, off_days, auto_absences
    ) punct ON TRUE
    LEFT JOIN LATERAL (
      SELECT MAX(t.total) AS total
        FROM (SELECT SUM(x.amount) AS total
                FROM session_storm_entries x
                JOIN cashier_sessions cs ON cs.id = x.session_id
                JOIN users cu ON cu.id = cs.cashier_id AND cu.role = 'cashier' AND cu.is_active = TRUE
               WHERE x.is_voided = FALSE AND cs.session_date >= $1::date AND cs.session_date < $2::date
               GROUP BY cs.cashier_id) t
    ) topstorm ON TRUE
   WHERE u.role = 'cashier' AND u.is_active = TRUE`;

const shapePayroll = (r) => {
  const base                    = round2(r.base_salary);
  const simC                    = round2(r.sim_commission);
  const accC                    = round2(r.accessory_commission);
  const appEarned               = round2(r.app_commission_earned);
  const enabled                 = r.app_commission_enabled !== false;
  const appCounted              = enabled ? appEarned : 0;

  const newClientEnabled        = r.new_client_commission_enabled !== false;
  const newClientsTotalCreated  = parseInt(r.new_clients_total_created, 10) || 0;
  const newClientsInvalidCount  = parseInt(r.new_clients_invalid_count, 10) || 0;
  const newClientsCount         = parseInt(r.new_clients_count, 10) || 0;
  const newClientRate           = round2(r.new_client_commission_rate ?? 25);
  const newClientDeducted       = round2(newClientsInvalidCount * newClientRate);
  const newClientEarned         = round2(newClientsCount * newClientRate);
  const newClientCommission     = newClientEnabled ? newClientEarned : 0;

  const dailyStormEnabled       = r.daily_storm_bonus_enabled !== false;
  const dailyStormDays          = parseInt(r.daily_storm_days, 10) || 0;
  const dailyStormThreshold     = round2(r.daily_storm_threshold_amount ?? 25000);
  const dailyStormRate          = round2(r.daily_storm_bonus_rate ?? 100);
  const dailyStormEarned        = round2(dailyStormDays * dailyStormRate);
  const dailyStormBonus         = dailyStormEnabled ? dailyStormEarned : 0;

  const looksOn                 = r.looks_bonus_enabled === true;
  const hoursOn                 = r.hours_bonus_enabled !== false;
  const looksBonus              = looksOn ? round2(r.looks_bonus_amount) : 0;

  const punctualDays            = parseInt(r.punctual_days, 10) || 0;
  const onTimeWorkDays          = parseInt(r.on_time_work_days, 10) || 0;
  const offDaysCounted          = parseInt(r.off_days_counted, 10) || 0;
  const closedSessionsCount     = parseInt(r.closed_sessions_count, 10) || 0;
  const punctualityDailyRate    = round2(r.punctuality_daily_bonus_rate ?? 35);
  const punctualityGraceMins    = parseInt(r.punctuality_grace_minutes, 10) || 15;
  const punctualityEarned       = round2(punctualDays * punctualityDailyRate);
  const punctualityBonus        = hoursOn ? punctualityEarned : 0;
  const hoursBonus              = punctualityBonus;

  const stormTotal              = round2(r.storm_total);
  const isTopStorm              = stormTotal > 0 && stormTotal >= round2(r.top_storm_total);
  const stormBonus              = isTopStorm ? round2(r.top_storm_bonus_amount) : 0;

  // Insurance: not taken by the cashier, but withdrawn from the register when salary is paid
  const insuranceOn             = r.insurance_enabled === true;
  const insuranceAmount         = insuranceOn ? round2(r.insurance_amount_setting) : 0;
  const insurancePaid           = round2(r.insurance_paid);
  const insuranceRemaining      = round2(Math.max(insuranceAmount - insurancePaid, 0));

  const manualAbsenceDays       = round2(r.absence_days);
  const manualAbsencePenalty    = round2(r.absence_penalty);
  const autoAbsenceDays         = parseInt(r.auto_absence_days, 10) || 0;
  const absenceDayPenaltyRate   = round2(r.absence_day_penalty_amount ?? 0);
  const autoAbsencePenalty      = round2(autoAbsenceDays * absenceDayPenaltyRate);
  const absenceDays             = round2(manualAbsenceDays + autoAbsenceDays);
  const absencePenalty          = round2(manualAbsencePenalty + autoAbsencePenalty);
  const manualBonus             = round2(r.manual_bonus);
  const manualPenalty           = round2(r.manual_penalty);
  const paymentExtra            = round2(r.payment_extra);

  const totalBonuses            = round2(looksBonus + hoursBonus + dailyStormBonus + stormBonus + manualBonus + paymentExtra);
  const totalPenalties          = round2(absencePenalty + manualPenalty);

  const gross                   = round2(base + simC + accC + appCounted + newClientCommission + totalBonuses);
  const total                   = round2(Math.max(gross - totalPenalties, 0));
  const outstanding             = round2(r.outstanding_advance);
  const paid                    = round2(r.paid_amount);
  const deducted                = round2(r.advance_deducted);
  const remaining               = round2(Math.max(total - paid - deducted, 0));
  const deductible              = round2(Math.min(Math.max(outstanding, 0), remaining));

  return {
    kind:                          'cashier',
    staff_id:                      null,
    person_key:                    `cashier:${r.cashier_id}`,
    cashier_id:                    r.cashier_id,
    cashier_name:                  r.cashier_name,
    store_id:                      r.store_id,
    store_name:                    r.store_name,
    work_start_time:               r.work_start_time || '08:00',
    work_end_time:                 r.work_end_time || '15:00',
    days_off:                      r.days_off || '',
    schedule_effective_from:       r.schedule_effective_from || null,
    settings_effective_from:       r.settings_effective_from || null,
    base_salary:                   base,
    sim_units:                     parseInt(r.sim_units, 10) || 0,
    sim_commission_rate:           round2(r.sim_commission_rate ?? 50),
    sim_commission:                simC,
    accessory_units:               parseInt(r.accessory_units, 10) || 0,
    accessory_commission:          accC,
    app_commission_enabled:        enabled,
    app_installs:                  parseInt(r.app_installs, 10) || 0,
    app_commission_rate:           round2(r.app_install_commission_rate ?? 25),
    app_commission_earned:         appEarned,
    app_commission:                appCounted,
    new_client_commission_enabled:   newClientEnabled,
    new_clients_total_created:       newClientsTotalCreated,
    new_clients_invalid_count:       newClientsInvalidCount,
    new_client_commission_deducted:  newClientDeducted,
    new_clients_count:               newClientsCount,
    new_client_commission_rate:      newClientRate,
    new_client_commission_earned:    newClientEarned,
    new_client_commission:           newClientCommission,
    daily_storm_bonus_enabled:     dailyStormEnabled,
    daily_storm_days:              dailyStormDays,
    daily_storm_threshold:         dailyStormThreshold,
    daily_storm_bonus_rate:        dailyStormRate,
    daily_storm_bonus_earned:      dailyStormEarned,
    daily_storm_bonus:             dailyStormBonus,
    looks_bonus_enabled:           looksOn,
    looks_bonus:                   looksBonus,
    hours_bonus_enabled:           hoursOn,
    punctual_days:                 punctualDays,
    on_time_work_days:             onTimeWorkDays,
    off_days_counted:              offDaysCounted,
    closed_sessions_count:         closedSessionsCount,
    punctuality_daily_rate:        punctualityDailyRate,
    punctuality_grace_minutes:     punctualityGraceMins,
    punctuality_bonus_earned:      punctualityEarned,
    punctuality_bonus:             punctualityBonus,
    hours_bonus:                   hoursBonus,
    insurance_enabled:             insuranceOn,
    insurance_amount:              insuranceAmount,
    insurance_paid:                insurancePaid,
    insurance_remaining:           insuranceRemaining,
    storm_total:                   stormTotal,
    is_top_storm:                  isTopStorm,
    storm_bonus:                   stormBonus,
    manual_absence_days:           manualAbsenceDays,
    manual_absence_penalty:        manualAbsencePenalty,
    auto_absence_days:             autoAbsenceDays,
    auto_absence_penalty:          autoAbsencePenalty,
    absence_day_penalty_rate:      absenceDayPenaltyRate,
    absence_days:                  absenceDays,
    absence_penalty:               absencePenalty,
    manual_bonus:                  manualBonus,
    manual_penalty:                manualPenalty,
    payment_extra:                 paymentExtra,
    total_bonuses:                 totalBonuses,
    total_penalties:               totalPenalties,
    total_salary:                  total,
    outstanding_advance:           outstanding,
    net_after_advances:            round2(total - outstanding),
    amount_paid:                   paid,
    advance_deducted:              deducted,
    remaining_salary:              remaining,
    advance_deductible:            deductible,
    suggested_cash:                round2(remaining - deductible),
  };
};

// Non-session staff: base salary + any admin bonuses / extra / absence penalties + insurance.
const STAFF_PAYROLL_SQL = `
  SELECT m.id AS staff_id, m.full_name AS staff_name, m.insurance_enabled,
         COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'insurance_amount'), 0) AS insurance_amount_setting,
         COALESCE(bs.base_salary, 0)       AS base_salary,
         COALESCE(adv.outstanding, 0)      AS outstanding_advance,
         COALESCE(pay.paid, 0)             AS paid_amount,
         COALESCE(pay.deducted, 0)         AS advance_deducted,
         COALESCE(pay.extra, 0)            AS payment_extra,
         COALESCE(pay.insurance_paid, 0)   AS insurance_paid,
         COALESCE(adj.absence_days, 0)     AS absence_days,
         COALESCE(adj.absence_penalty, 0)  AS absence_penalty,
         COALESCE(adj.manual_bonus, 0)     AS manual_bonus,
         COALESCE(adj.manual_penalty, 0)   AS manual_penalty
    FROM staff_members m
    LEFT JOIN LATERAL (
      SELECT h.base_salary
        FROM cashier_salary_history h
       WHERE h.staff_id = m.id
         AND h.effective_from <= LEAST($2::date - 1, CURRENT_DATE)
       ORDER BY h.effective_from DESC, h.id DESC
       LIMIT 1
    ) bs ON TRUE
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(ca.amount) FILTER (WHERE ca.direction = 'advance'   AND ca.is_voided = FALSE), 0)
           - COALESCE(SUM(ca.amount) FILTER (WHERE ca.direction = 'repayment' AND ca.is_voided = FALSE), 0)
             AS outstanding
        FROM cashier_advances ca
       WHERE ca.staff_id = m.id AND ca.month = to_char($1::date, 'YYYY-MM')
    ) adv ON TRUE
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(sp.amount), 0)           AS paid,
             COALESCE(SUM(sp.advance_deducted), 0) AS deducted,
             COALESCE(SUM(sp.extra_amount), 0)     AS extra,
             COALESCE(SUM(sp.insurance_amount), 0) AS insurance_paid
        FROM salary_payments sp
       WHERE sp.staff_id = m.id
         AND sp.month = to_char($1::date, 'YYYY-MM')
         AND sp.is_voided = FALSE
    ) pay ON TRUE
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(sa.days)   FILTER (WHERE sa.kind = 'absence' AND sa.is_voided = FALSE), 0) AS absence_days,
             COALESCE(SUM(sa.amount) FILTER (WHERE sa.kind = 'absence' AND sa.is_voided = FALSE), 0) AS absence_penalty,
             COALESCE(SUM(sa.amount) FILTER (WHERE sa.kind = 'bonus'   AND sa.is_voided = FALSE), 0) AS manual_bonus,
             COALESCE(SUM(sa.amount) FILTER (WHERE sa.kind = 'penalty' AND sa.is_voided = FALSE), 0) AS manual_penalty
        FROM salary_adjustments sa
       WHERE sa.staff_id = m.id
         AND sa.month = to_char($1::date, 'YYYY-MM')
    ) adj ON TRUE
   WHERE m.is_active = TRUE`;

const shapeStaffPayroll = (r) => ({
  ...shapePayroll({
    ...r,
    cashier_id: null, cashier_name: r.staff_name, store_id: null, store_name: null,
    app_commission_enabled: false, new_client_commission_enabled: false, daily_storm_bonus_enabled: false,
    looks_bonus_enabled: false, hours_bonus_enabled: false,
    sim_commission: 0, accessory_commission: 0, app_commission_earned: 0,
    new_clients_count: 0, daily_storm_days: 0, punctual_days: 0,
    storm_total: 0, top_storm_total: 0,
  }),
  kind: 'staff',
  staff_id: r.staff_id,
  person_key: `staff:${r.staff_id}`,
});

const readPayrollSettings = async (client = db, monthOrDate = null) => {
  await ensurePayrollSchema(client);
  let targetDate = null;
  if (monthOrDate) {
    const s = String(monthOrDate).trim();
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) {
      const { to } = resolveMonth(s);
      // Last day of that month
      const d = new Date(`${to}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 1);
      targetDate = d.toISOString().slice(0, 10);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      targetDate = s;
    }
  }

  const { rows: histRows } = await client.query(
    targetDate
      ? `SELECT *, to_char(effective_from, 'YYYY-MM-DD') AS effective_from_str
           FROM payroll_settings_history
          WHERE effective_from <= $1::date
          ORDER BY effective_from DESC, id DESC
          LIMIT 1`
      : `SELECT *, to_char(effective_from, 'YYYY-MM-DD') AS effective_from_str
           FROM payroll_settings_history
          WHERE effective_from > '2000-01-01'::date
          ORDER BY id DESC
          LIMIT 1`,
    targetDate ? [targetDate] : []
  );

  if (histRows[0]) {
    const h = histRows[0];
    const out = { ...PAYROLL_SETTING_DEFAULTS, effective_from: h.effective_from_str };
    for (const k of Object.keys(PAYROLL_SETTING_DEFAULTS)) {
      const v = parseFloat(h[k]);
      if (Number.isFinite(v)) out[k] = v;
    }
    return out;
  }

  const keys = Object.keys(PAYROLL_SETTING_DEFAULTS);
  const { rows } = await client.query(`SELECT key, value FROM payroll_settings WHERE key = ANY($1::text[])`, [keys]);
  const out = { ...PAYROLL_SETTING_DEFAULTS };
  for (const r of rows) {
    const v = parseFloat(r.value);
    if (Number.isFinite(v)) out[r.key] = v;
  }
  return out;
};

const shapePayment = (r) => {
  const amount = parseFloat(r.amount) || 0;
  const insuranceAmount = parseFloat(r.insurance_amount) || 0;
  return {
    id:                 r.id,
    cashier_id:         r.cashier_id,
    staff_id:           r.staff_id,
    kind:               r.staff_id ? 'staff' : 'cashier',
    cashier_name:       r.cashier_name,
    month:              r.month,
    amount,
    insurance_amount:   insuranceAmount,
    register_total:     round2(amount + insuranceAmount),
    advance_deducted:   parseFloat(r.advance_deducted) || 0,
    extra_amount:       parseFloat(r.extra_amount) || 0,
    note:               r.note,
    is_voided:          r.is_voided,
    void_reason:        r.void_reason,
    store_id:           r.store_id,
    store_name:         r.store_name,
    paid_from_register: r.ledger_id !== null && r.ledger_id !== undefined,
    paid_by_name:       r.paid_by_name,
    created_at:         r.created_at,
  };
};

const loadPayments = async (month, cashierId = null, client = db) => {
  const params = [month];
  let where = 'sp.month = $1';
  if (cashierId) { params.push(cashierId); where += ' AND sp.cashier_id = $2'; }
  const { rows } = await client.query(
    `SELECT sp.id, sp.cashier_id, sp.staff_id, COALESCE(u.full_name, m.full_name) AS cashier_name,
            sp.month, sp.amount, sp.advance_deducted, sp.extra_amount, sp.insurance_amount,
            sp.note, sp.is_voided, sp.void_reason,
            sp.created_at, sp.ledger_id, sp.store_id, st.name AS store_name, a.full_name AS paid_by_name
       FROM salary_payments sp
       LEFT JOIN users u         ON u.id = sp.cashier_id
       LEFT JOIN staff_members m ON m.id = sp.staff_id
       LEFT JOIN stores st       ON st.id = sp.store_id
       LEFT JOIN users a         ON a.id = sp.created_by
      WHERE ${where}
      ORDER BY sp.created_at DESC, sp.id DESC`,
    params
  );
  return rows.map(shapePayment);
};

const shapeAdjustment = (r) => ({
  id:              r.id,
  cashier_id:      r.cashier_id,
  staff_id:        r.staff_id,
  kind:            r.kind, // 'absence' | 'bonus' | 'penalty'
  person_kind:     r.staff_id ? 'staff' : 'cashier',
  cashier_name:    r.cashier_name,
  month:           r.month,
  days:            parseFloat(r.days) || 0,
  absence_date:    r.absence_date,
  amount:          parseFloat(r.amount) || 0,
  note:            r.note,
  is_voided:       r.is_voided,
  void_reason:     r.void_reason,
  created_by_name: r.created_by_name,
  created_at:      r.created_at,
});

const loadAdjustments = async (month, cashierId = null, client = db) => {
  const params = [month];
  let where = 'sa.month = $1';
  if (cashierId) { params.push(cashierId); where += ' AND sa.cashier_id = $2'; }
  const { rows } = await client.query(
    `SELECT sa.id, sa.cashier_id, sa.staff_id, COALESCE(u.full_name, m.full_name) AS cashier_name,
            sa.month, sa.kind, sa.days, to_char(sa.absence_date, 'YYYY-MM-DD') AS absence_date,
            sa.amount, sa.note, sa.is_voided, sa.void_reason, sa.created_at,
            a.full_name AS created_by_name
       FROM salary_adjustments sa
       LEFT JOIN users u         ON u.id = sa.cashier_id
       LEFT JOIN staff_members m ON m.id = sa.staff_id
       LEFT JOIN users a         ON a.id = sa.created_by
      WHERE ${where}
      ORDER BY sa.created_at DESC, sa.id DESC`,
    params
  );
  return rows.map(shapeAdjustment);
};

// GET /api/advances/salary?month=YYYY-MM  (admin)
const getPayroll = asyncHandler(async (req, res) => {
  await ensurePayrollSchema(db);
  const { month, from, to } = resolveMonth(req.query.month);
  const [{ rows: cashierRows }, { rows: staffRows }, settings, payments, adjustments] = await Promise.all([
    db.query(`${PAYROLL_SQL} ORDER BY u.full_name ASC`, [from, to]),
    db.query(`${STAFF_PAYROLL_SQL} ORDER BY m.full_name ASC`, [from, to]),
    readPayrollSettings(db, month),
    loadPayments(month),
    loadAdjustments(month),
  ]);

  const byPerson = new Map();
  for (const adj of adjustments) {
    const key = adj.staff_id ? `staff:${adj.staff_id}` : `cashier:${adj.cashier_id}`;
    if (!byPerson.has(key)) byPerson.set(key, []);
    byPerson.get(key).push(adj);
  }

  const items = [...cashierRows.map(shapePayroll), ...staffRows.map(shapeStaffPayroll)]
    .map((item) => ({ ...item, adjustments: byPerson.get(item.person_key) || [] }))
    .sort((a, b) => String(a.cashier_name).localeCompare(String(b.cashier_name)));

  sendSuccess(res, {
    month, from, to,
    app_install_commission: settings.app_install_commission,
    settings,
    items,
    payments,
    adjustments,
  });
});

// GET /api/advances/salary/me?month=YYYY-MM  (cashier)
const getMyPayroll = asyncHandler(async (req, res) => {
  if (req.user.role !== 'cashier') {
    throw AppError.forbidden('Only cashiers can view their own salary.', 'INSUFFICIENT_ROLE');
  }
  await ensurePayrollSchema(db);
  const { month, from, to } = resolveMonth(req.query.month);
  const [{ rows }, payments, adjustments, settings] = await Promise.all([
    db.query(`${PAYROLL_SQL} AND u.id = $3`, [from, to, req.user.id]),
    loadPayments(month, req.user.id),
    loadAdjustments(month, req.user.id),
    readPayrollSettings(db, month),
  ]);
  if (!rows[0]) throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');
  sendSuccess(res, {
    month,
    settings,
    ...shapePayroll(rows[0]),
    payments,
    adjustments,
  });
});

// POST /api/advances/salary/adjustments  (admin)
// { cashier_id | staff_id, month?: 'YYYY-MM', kind: 'absence' | 'bonus' | 'penalty', days?, absence_date?, amount?, note? }
const createSalaryAdjustment = asyncHandler(async (req, res) => {
  const { cashierId, staffId } = parsePayee(req.body);
  const { month } = resolveMonth(req.body.month);
  if (month > resolveMonth().month) {
    throw AppError.badRequest('Cannot record salary adjustments for a future month.', 'VALIDATION_ERROR');
  }

  await ensurePayrollSchema(db);
  let kind = req.body.kind;
  if (!['absence', 'bonus', 'penalty', 'day_off'].includes(kind)) {
    throw AppError.badRequest('"kind" must be "absence", "bonus", "penalty", or "day_off".', 'VALIDATION_ERROR');
  }

  const note = parseNote(req.body.note);
  let days = 0;
  let absenceDate = null;
  let amount = 0;

  if (kind === 'day_off' || (kind === 'absence' && req.body.amount !== undefined && req.body.amount !== '' && Number(req.body.amount) === 0)) {
    kind = 'day_off';
    const rawDays = req.body.days !== undefined && req.body.days !== '' ? req.body.days : 1;
    days = validateAmount(rawDays, { min: 0.5, max: 31, decimals_allowed: 2, fieldName: 'days' });
    const todayIso = new Date().toISOString().slice(0, 10);
    absenceDate = req.body.absence_date
      ? parseDateOnly(req.body.absence_date, 'absence_date')
      : todayIso;
    amount = 0;
  } else if (kind === 'absence') {
    const rawDays = req.body.days !== undefined && req.body.days !== '' ? req.body.days : 1;
    days = validateAmount(rawDays, { min: 0.5, max: 31, decimals_allowed: 2, fieldName: 'days' });
    const todayIso = new Date().toISOString().slice(0, 10);
    absenceDate = req.body.absence_date
      ? parseDateOnly(req.body.absence_date, 'absence_date')
      : todayIso;

    if (req.body.amount !== undefined && req.body.amount !== '') {
      amount = parseAdvanceAmount(req.body.amount);
    } else {
      const settings = await readPayrollSettings();
      const rate = Number(settings.absence_day_penalty) || 0;
      if (rate <= 0) {
        throw AppError.badRequest(
          'Set the daily absence penalty in Settings or enter a penalty amount.',
          'ABSENCE_PENALTY_NOT_SET'
        );
      }
      amount = round2(days * rate);
    }
  } else {
    amount = parseAdvanceAmount(req.body.amount);
  }

  if (cashierId) {
    const { rows: userRows } = await db.query(`SELECT id, role, is_active FROM users WHERE id = $1`, [cashierId]);
    const user = userRows[0];
    if (!user || user.role !== 'cashier' || user.is_active !== true) {
      throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');
    }
  } else {
    const { rows: sRows } = await db.query(`SELECT id FROM staff_members WHERE id = $1 AND is_active = TRUE`, [staffId]);
    if (!sRows[0]) throw AppError.notFound('Staff member not found.', 'STAFF_NOT_FOUND');
  }

  const { rows } = await db.query(
    `INSERT INTO salary_adjustments
       (cashier_id, staff_id, month, kind, days, absence_date, amount, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9)
     RETURNING id, cashier_id, staff_id, month, kind, days,
               to_char(absence_date, 'YYYY-MM-DD') AS absence_date,
               amount, note, is_voided, created_at`,
    [cashierId, staffId, month, kind, days, absenceDate, amount, note, req.user.id]
  );

  audit({
    userId: req.user.id, action: 'INSERT', table: 'salary_adjustments', recordId: rows[0].id,
    newValues: { cashier_id: cashierId, staff_id: staffId, month, kind, days, absence_date: rows[0].absence_date, amount, note },
    description: `salary_${kind}`, ip: req.clientIp,
  });

  sendCreated(res, shapeAdjustment(rows[0]), 'Salary adjustment recorded.');
});

// POST /api/advances/salary/adjustments/:id/void  (admin)
const voidSalaryAdjustment = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id, 'id');
  const reason = validateVoidReason(req.body.reason !== undefined ? req.body.reason : req.body.void_reason);

  const updated = await db.withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT * FROM salary_adjustments WHERE id = $1 FOR UPDATE`, [id]);
    const row = rows[0];
    if (!row) throw AppError.notFound('Salary adjustment not found.', 'NOT_FOUND');
    if (row.is_voided) throw AppError.conflict('This adjustment is already voided.', 'ALREADY_VOIDED');

    const { rows: out } = await client.query(
      `UPDATE salary_adjustments
          SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2
        WHERE id = $3
        RETURNING id, is_voided, voided_at, voided_by`,
      [req.user.id, reason, id]
    );
    return out[0];
  });

  audit({
    userId: req.user.id, action: 'VOID', table: 'salary_adjustments', recordId: id,
    oldValues: { is_voided: false }, newValues: { is_voided: true, void_reason: reason },
    description: 'salary_adjustment', ip: req.clientIp,
  });

  sendSuccess(res, updated, 200, 'Salary adjustment voided.');
});

// PUT /api/advances/salary/base  (admin)
const setBaseSalary = asyncHandler(async (req, res) => {
  const { cashierId, staffId } = parsePayee(req.body);
  const baseSalary = validateAmount(req.body.base_salary, { ...SALARY_LIMITS, fieldName: 'base_salary' });
  const effectiveFrom = req.body.effective_from ? parseDateOnly(req.body.effective_from, 'effective_from') : null;

  if (cashierId) {
    const { rows: userRows } = await db.query(`SELECT id, role, is_active FROM users WHERE id = $1`, [cashierId]);
    const user = userRows[0];
    if (!user || user.role !== 'cashier' || user.is_active !== true) {
      throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');
    }
  } else {
    const { rows: sRows } = await db.query(`SELECT id FROM staff_members WHERE id = $1 AND is_active = TRUE`, [staffId]);
    if (!sRows[0]) throw AppError.notFound('Staff member not found.', 'STAFF_NOT_FOUND');
  }

  const { rows } = await db.query(
    `INSERT INTO cashier_salary_history (cashier_id, staff_id, base_salary, effective_from, created_by)
     VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5)
     RETURNING id, cashier_id, staff_id, base_salary, to_char(effective_from, 'YYYY-MM-DD') AS effective_from`,
    [cashierId, staffId, baseSalary, effectiveFrom, req.user.id]
  );

  audit({
    userId: req.user.id, action: 'INSERT', table: 'cashier_salary_history', recordId: rows[0].id,
    newValues: { cashier_id: cashierId, staff_id: staffId, base_salary: baseSalary, effective_from: rows[0].effective_from },
    description: 'base_salary', ip: req.clientIp,
  });

  sendCreated(res, { ...rows[0], base_salary: parseFloat(rows[0].base_salary) }, 'Base salary updated.');
});

// PUT /api/advances/salary/schedule  (admin)
// Updates a cashier's clock-in time (HH:MM) and weekly days off (0..6) for the daily 35 DA punctuality bonus.
const setWorkSchedule = asyncHandler(async (req, res) => {
  await ensurePayrollSchema(db);
  const cashierId = parsePositiveInt(req.body.cashier_id, 'cashier_id');
  const startRaw = String(req.body.work_start_time || '').trim();
  const endRaw = req.body.work_end_time ? String(req.body.work_end_time).trim() : '15:00';
  const daysOff = normalizeDaysOff(req.body.days_off);
  const effectiveFrom = req.body.effective_from ? parseDateOnly(req.body.effective_from, 'effective_from') : null;
  const timeRe = /^([01]\d|2[0-3]):([0-5]\d)$/;

  if (!timeRe.test(startRaw)) {
    throw AppError.badRequest('work_start_time must be in HH:MM (24h) format.', 'VALIDATION_ERROR');
  }
  const safeEnd = timeRe.test(endRaw) ? endRaw : '15:00';

  const { rows } = await db.query(
    `UPDATE users
        SET work_start_time = $1,
            work_end_time = $2,
            days_off = $3,
            schedule_effective_from = COALESCE($4::date, date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers'))::date),
            updated_at = NOW()
      WHERE id = $5 AND role = 'cashier' AND is_active = TRUE
      RETURNING id, full_name, work_start_time, work_end_time, days_off,
                to_char(schedule_effective_from, 'YYYY-MM-DD') AS schedule_effective_from`,
    [startRaw, safeEnd, daysOff, effectiveFrom, cashierId]
  );
  if (!rows[0]) throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');

  audit({
    userId: req.user.id, action: 'UPDATE', table: 'users', recordId: cashierId,
    newValues: { work_start_time: startRaw, work_end_time: safeEnd, days_off: daysOff, schedule_effective_from: rows[0].schedule_effective_from },
    description: 'work_schedule', ip: req.clientIp,
  });

  sendSuccess(res, rows[0], 200, 'Work schedule updated.');
});

// PATCH /api/advances/salary/app-commission  (admin)
const setAppCommissionEnabled = asyncHandler(async (req, res) => {
  await ensurePayrollSchema(db);
  const cashierId = parsePositiveInt(req.body.cashier_id, 'cashier_id');
  if (typeof req.body.enabled !== 'boolean') {
    throw AppError.badRequest('"enabled" must be true or false.', 'VALIDATION_ERROR');
  }
  const { rows } = await db.query(
    `UPDATE users SET app_commission_enabled = $1
      WHERE id = $2 AND role = 'cashier' AND is_active = TRUE
      RETURNING id, app_commission_enabled`,
    [req.body.enabled, cashierId]
  );
  if (!rows[0]) throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');

  audit({
    userId: req.user.id, action: 'UPDATE', table: 'users', recordId: cashierId,
    newValues: { app_commission_enabled: req.body.enabled },
    description: 'app_commission_enabled', ip: req.clientIp,
  });

  sendSuccess(res, rows[0], 200, 'Updated.');
});

// PATCH /api/advances/salary/bonus  (admin)
const BONUS_FLAG_COLUMNS = {
  looks:       'looks_bonus_enabled',
  hours:       'hours_bonus_enabled',
  insurance:   'insurance_enabled',
  new_client:  'new_client_commission_enabled',
  daily_storm: 'daily_storm_bonus_enabled',
};

const setBonusFlag = asyncHandler(async (req, res) => {
  await ensurePayrollSchema(db);
  const column = BONUS_FLAG_COLUMNS[req.body.flag];
  if (!column) {
    throw AppError.badRequest('"flag" must be "looks", "hours", "insurance", "new_client", or "daily_storm".', 'VALIDATION_ERROR');
  }
  if (typeof req.body.enabled !== 'boolean') {
    throw AppError.badRequest('"enabled" must be true or false.', 'VALIDATION_ERROR');
  }

  if (req.body.staff_id !== undefined && req.body.staff_id !== null && req.body.staff_id !== '') {
    if (req.body.flag !== 'insurance') {
      throw AppError.badRequest('Only insurance can be toggled for non-session staff.', 'VALIDATION_ERROR');
    }
    const staffId = parsePositiveInt(req.body.staff_id, 'staff_id');
    const { rows } = await db.query(
      `UPDATE staff_members SET insurance_enabled = $1, updated_at = NOW()
        WHERE id = $2 AND is_active = TRUE
        RETURNING id, insurance_enabled`,
      [req.body.enabled, staffId]
    );
    if (!rows[0]) throw AppError.notFound('Staff member not found.', 'STAFF_NOT_FOUND');

    audit({
      userId: req.user.id, action: 'UPDATE', table: 'staff_members', recordId: staffId,
      newValues: { insurance_enabled: req.body.enabled }, description: 'insurance_enabled', ip: req.clientIp,
    });
    return sendSuccess(res, rows[0], 200, 'Updated.');
  }

  const cashierId = parsePositiveInt(req.body.cashier_id, 'cashier_id');
  const { rows } = await db.query(
    `UPDATE users SET ${column} = $1
      WHERE id = $2 AND role = 'cashier' AND is_active = TRUE
      RETURNING id, looks_bonus_enabled, hours_bonus_enabled, insurance_enabled,
                new_client_commission_enabled, daily_storm_bonus_enabled`,
    [req.body.enabled, cashierId]
  );
  if (!rows[0]) throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');

  audit({
    userId: req.user.id, action: 'UPDATE', table: 'users', recordId: cashierId,
    newValues: { [column]: req.body.enabled }, description: column, ip: req.clientIp,
  });
  sendSuccess(res, rows[0], 200, 'Updated.');
});

// GET /api/advances/settings  (admin)
const getPayrollSettings = asyncHandler(async (req, res) => {
  sendSuccess(res, await readPayrollSettings(db, req.query.month || req.query.effective_from));
});

// PUT /api/advances/settings  (admin)
const updatePayrollSettings = asyncHandler(async (req, res) => {
  await ensurePayrollSchema(db);
  const changes = {};
  for (const key of Object.keys(PAYROLL_SETTING_DEFAULTS)) {
    if (req.body[key] !== undefined) {
      changes[key] = validateAmount(req.body[key], { ...SALARY_LIMITS, fieldName: key });
    }
  }
  const syncAllSimOffers = req.body.sync_all_sim_offers === true;
  let effectiveFrom = null;
  if (req.body.effective_from) {
    const rawEff = String(req.body.effective_from).trim();
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(rawEff)) {
      effectiveFrom = `${rawEff}-01`;
    } else {
      effectiveFrom = parseDateOnly(rawEff, 'effective_from');
    }
  }

  if (Object.keys(changes).length === 0 && !syncAllSimOffers && !effectiveFrom) {
    throw AppError.badRequest('No setting provided.', 'VALIDATION_ERROR');
  }

  await db.withTransaction(async (client) => {
    const current = await readPayrollSettings(client);
    const merged = { ...PAYROLL_SETTING_DEFAULTS, ...current, ...changes };

    for (const [key, amount] of Object.entries(changes)) {
      await client.query('SAVEPOINT sp_ps_key');
      try {
        await client.query(
          `INSERT INTO payroll_settings (key, value, updated_by) VALUES ($1, $2, $3)
           ON CONFLICT (key) DO UPDATE
             SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
          [key, amount, req.user.id]
        );
        await client.query('RELEASE SAVEPOINT sp_ps_key');
      } catch (_) {
        await client.query('ROLLBACK TO SAVEPOINT sp_ps_key');
      }
    }

    // Remove any non-baseline history rows in the current/target period so the newly chosen effective_from date takes effect cleanly
    await client.query(
      `DELETE FROM payroll_settings_history
        WHERE effective_from > '2000-01-01'::date
          AND (
            effective_from >= COALESCE($1::date, date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers'))::date)
            OR date_trunc('month', effective_from) = date_trunc('month', COALESCE($1::date, (NOW() AT TIME ZONE 'Africa/Algiers')::date))
            OR date_trunc('month', effective_from) = date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers')::date)
          )`,
      [effectiveFrom]
    );

    await client.query(
      `INSERT INTO payroll_settings_history (
         effective_from,
         sim_commission, app_install_commission, new_client_commission,
         daily_storm_threshold, daily_storm_bonus,
         punctuality_daily_bonus, punctuality_grace_minutes,
         looks_bonus, top_storm_bonus, absence_day_penalty, insurance_amount,
         created_by
       ) VALUES (
         COALESCE($1::date, date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers'))::date),
         $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13
       )`,
      [
        effectiveFrom,
        merged.sim_commission,
        merged.app_install_commission,
        merged.new_client_commission,
        merged.daily_storm_threshold,
        merged.daily_storm_bonus,
        merged.punctuality_daily_bonus,
        merged.punctuality_grace_minutes,
        merged.looks_bonus,
        merged.top_storm_bonus,
        merged.absence_day_penalty,
        merged.insurance_amount,
        req.user.id,
      ]
    );

    if (syncAllSimOffers && changes.sim_commission !== undefined) {
      await client.query(
        `UPDATE offers SET commission_amount = $1, updated_at = NOW()`,
        [changes.sim_commission]
      );
    } else if (changes.sim_commission !== undefined) {
      // Automatically populate any SIM offers whose commission_amount was left at 0
      await client.query(
        `UPDATE offers SET commission_amount = $1, updated_at = NOW() WHERE COALESCE(commission_amount, 0) = 0`,
        [changes.sim_commission]
      );
    }
  });
  audit({
    userId: req.user.id, action: 'UPDATE', table: 'payroll_settings', recordId: 0,
    newValues: { ...changes, effective_from: effectiveFrom, sync_all_sim_offers: syncAllSimOffers }, ip: req.clientIp,
  });
  sendSuccess(res, await readPayrollSettings(), 200, 'Settings saved.');
});

// POST /api/advances/salary/payments  (admin)
// Takes (amount + insurance_remaining) out of the register while recording `amount` as the worker's salary paid.
const createSalaryPayment = asyncHandler(async (req, res) => {
  const { cashierId, staffId } = parsePayee(req.body);
  const { month, from, to } = resolveMonth(req.body.month);
  if (month > resolveMonth().month) {
    throw AppError.badRequest('You cannot pay the salary of a future month.', 'VALIDATION_ERROR');
  }
  const amount       = parseAdvanceAmount(req.body.amount);
  const hasExtra     = req.body.extra_amount !== undefined && req.body.extra_amount !== '' && Number(req.body.extra_amount) > 0;
  const extraAmount  = hasExtra ? validateAmount(req.body.extra_amount, { ...SALARY_LIMITS, fieldName: 'extra_amount' }) : 0;
  const deduct       = req.body.deduct_advance === true;
  const includeInsurance = req.body.include_insurance === true;
  const fromRegister = req.body.pay_from_register !== false;
  const note         = parseNote(req.body.note);

  const result = await db.withTransaction(async (client) => {
    let person;
    if (cashierId) {
      const { rows } = await client.query(
        `SELECT id, full_name, role, is_active, store_id FROM users WHERE id = $1 FOR NO KEY UPDATE`, [cashierId]
      );
      person = rows[0];
      if (!person || person.role !== 'cashier' || person.is_active !== true) {
        throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');
      }
    } else {
      const { rows } = await client.query(
        `SELECT id, full_name, is_active FROM staff_members WHERE id = $1 FOR NO KEY UPDATE`, [staffId]
      );
      person = rows[0];
      if (!person || person.is_active !== true) {
        throw AppError.notFound('Staff member not found.', 'STAFF_NOT_FOUND');
      }
    }

    let storeId = null;
    if (fromRegister) {
      if (cashierId) {
        storeId = person.store_id;
        if (!storeId) {
          throw AppError.badRequest('This cashier has no store, so there is no register to pay from.', 'NO_STORE');
        }
      } else {
        storeId = parsePositiveInt(req.body.store_id, 'store_id');
        const { rows: stRows } = await client.query(
          `SELECT id FROM stores WHERE id = $1 AND is_active = TRUE`, [storeId]
        );
        if (!stRows[0]) throw AppError.badRequest('Invalid store_id.', 'VALIDATION_ERROR');
      }
      await lockStore(client, storeId);
    }

    await ensurePayrollSchema(client);
    let payroll;
    if (cashierId) {
      const { rows } = await client.query(`${PAYROLL_SQL} AND u.id = $3`, [from, to, cashierId]);
      payroll = rows[0] ? shapePayroll(rows[0]) : null;
    } else {
      const { rows } = await client.query(`${STAFF_PAYROLL_SQL} AND m.id = $3`, [from, to, staffId]);
      payroll = rows[0] ? shapeStaffPayroll(rows[0]) : null;
    }
    if (!payroll) throw AppError.notFound('Person not found.', 'CASHIER_NOT_FOUND');

    const effectiveRemaining = round2(payroll.remaining_salary + extraAmount);
    if (effectiveRemaining <= 0) {
      throw AppError.badRequest('This salary is already fully paid for this month.', 'NOTHING_DUE');
    }

    const effectiveDeductible = round2(Math.min(Math.max(payroll.outstanding_advance, 0), effectiveRemaining));
    const deduction = deduct ? effectiveDeductible : 0;
    const maxCash   = round2(effectiveRemaining - deduction);
    if (amount > maxCash + 0.001) {
      throw AppError.badRequest('The payment is higher than the salary still due.', 'PAYMENT_EXCEEDS_DUE')
        .withDetails({ max_amount: maxCash });
    }

    // Include this month's unpaid insurance ONLY if the admin checked the box
    const insurancePortion   = includeInsurance ? round2(payroll.insurance_remaining || 0) : 0;
    const registerWithdrawal = round2(amount + insurancePortion);

    let balance = null;
    let ledgerId = null;
    if (fromRegister) {
      balance = await storeBalance(client, storeId);
      if (registerWithdrawal > balance + 0.001) {
        throw AppError.badRequest(
          `Not enough cash in this register: ${registerWithdrawal.toFixed(2)} DZD needed (Salary ${amount.toFixed(2)} + Insurance ${insurancePortion.toFixed(2)}), only ${balance.toFixed(2)} DZD available.`,
          'INSUFFICIENT_REGISTER_CASH'
        ).withDetails({ current_balance: balance });
      }
      const ledgerDesc = insurancePortion > 0
        ? `Salary payment — ${person.full_name} (${month}) [Salary ${amount.toFixed(2)} + Insurance ${insurancePortion.toFixed(2)} DZD]`
        : `Salary payment — ${person.full_name} (${month})`;

      const { rows: ledgerRows } = await client.query(
        `INSERT INTO register_ledger
           (store_id, user_id, source, direction, entry_date, description, total_amount, created_by)
         VALUES ($1, $2, 'manual', 'out', CURRENT_DATE, $3, $4, $2)
         RETURNING id`,
        [storeId, req.user.id, ledgerDesc, registerWithdrawal]
      );
      ledgerId = ledgerRows[0].id;
    }

    let repaymentId = null;
    if (deduction > 0) {
      const { rows: repRows } = await client.query(
        `INSERT INTO cashier_advances (cashier_id, staff_id, session_id, direction, amount, note, created_by, month)
         VALUES ($1, $2, NULL, 'repayment', $3, $4, $5, $6)
         RETURNING id`,
        [cashierId, staffId, deduction, `Deducted from ${month} salary`, req.user.id, month]
      );
      repaymentId = repRows[0].id;
    }

    const { rows: spRows } = await client.query(
      `INSERT INTO salary_payments
         (cashier_id, staff_id, store_id, month, amount, advance_deducted, extra_amount, insurance_amount, note, ledger_id, repayment_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id`,
      [cashierId, staffId, storeId, month, amount, deduction, extraAmount, insurancePortion, note, ledgerId, repaymentId, req.user.id]
    );

    return {
      id: spRows[0].id, ledger_id: ledgerId, repayment_id: repaymentId,
      cashier_id: cashierId, staff_id: staffId, kind: cashierId ? 'cashier' : 'staff',
      cashier_name: person.full_name, store_id: storeId, month,
      amount,
      insurance_amount: insurancePortion,
      register_total: registerWithdrawal,
      advance_deducted: deduction,
      extra_amount: extraAmount,
      paid_from_register: fromRegister,
      remaining_salary: round2(effectiveRemaining - amount - deduction),
      register_balance_after: fromRegister ? round2(balance - registerWithdrawal) : null,
    };
  });

  audit({
    userId: req.user.id, action: 'INSERT', table: 'salary_payments', recordId: result.id,
    newValues: {
      cashier_id: cashierId, staff_id: staffId, month, amount,
      insurance_amount: result.insurance_amount,
      register_total: result.register_total,
      advance_deducted: result.advance_deducted, extra_amount: result.extra_amount,
      ledger_id: result.ledger_id, store_id: result.store_id, paid_from_register: fromRegister,
    },
    description: 'salary_payment', ip: req.clientIp,
  });

  sendCreated(res, result, 'Salary payment recorded.');
});

// POST /api/advances/salary/payments/:id/void  (admin)
const voidSalaryPayment = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id, 'id');
  const reason = validateVoidReason(req.body.reason !== undefined ? req.body.reason : req.body.void_reason);

  const { rows: pre } = await db.query(`SELECT store_id FROM salary_payments WHERE id = $1`, [id]);
  if (!pre[0]) throw AppError.notFound('Salary payment not found.', 'PAYMENT_NOT_FOUND');

  const updated = await db.withTransaction(async (client) => {
    if (pre[0].store_id) await lockStore(client, pre[0].store_id);

    const { rows } = await client.query(`SELECT * FROM salary_payments WHERE id = $1 FOR UPDATE`, [id]);
    const row = rows[0];
    if (!row) throw AppError.notFound('Salary payment not found.', 'PAYMENT_NOT_FOUND');
    if (row.is_voided) throw AppError.conflict('This salary payment is already voided.', 'ALREADY_VOIDED');

    if (row.ledger_id) {
      await client.query(
        `UPDATE register_ledger
            SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2
          WHERE id = $3 AND is_voided = FALSE`,
        [req.user.id, reason, row.ledger_id]
      );
    }
    if (row.repayment_id) {
      await client.query(
        `UPDATE cashier_advances
            SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2
          WHERE id = $3 AND is_voided = FALSE`,
        [req.user.id, reason, row.repayment_id]
      );
    }
    const { rows: out } = await client.query(
      `UPDATE salary_payments
          SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2
        WHERE id = $3
        RETURNING id, is_voided, voided_at, voided_by`,
      [req.user.id, reason, id]
    );
    return out[0];
  });

  audit({
    userId: req.user.id, action: 'VOID', table: 'salary_payments', recordId: id,
    oldValues: { is_voided: false }, newValues: { is_voided: true, void_reason: reason },
    description: 'salary_payment', ip: req.clientIp,
  });

  sendSuccess(res, updated, 200, 'Salary payment voided.');
});

// ─── Non-session staff ──────────────────────────────────────────────────────

const parsePayee = (body) => {
  const has = (v) => v !== undefined && v !== null && v !== '';
  if (has(body.cashier_id) === has(body.staff_id)) {
    throw AppError.badRequest('Provide either cashier_id or staff_id.', 'VALIDATION_ERROR');
  }
  return has(body.cashier_id)
    ? { cashierId: parsePositiveInt(body.cashier_id, 'cashier_id'), staffId: null }
    : { cashierId: null, staffId: parsePositiveInt(body.staff_id, 'staff_id') };
};

const parseOptionalText = (raw, name, max) => {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw AppError.badRequest(`"${name}" must be a string.`, 'VALIDATION_ERROR');
  const t = raw.trim();
  if (t.length > max) throw AppError.badRequest(`"${name}" must be at most ${max} characters.`, 'VALIDATION_ERROR');
  return t || null;
};

const listStaff = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT m.id, m.full_name, m.phone, m.notes, m.is_active, m.created_at,
            COALESCE(bs.base_salary, 0) AS base_salary
       FROM staff_members m
       LEFT JOIN LATERAL (
         SELECT h.base_salary FROM cashier_salary_history h
          WHERE h.staff_id = m.id AND h.effective_from <= CURRENT_DATE
          ORDER BY h.effective_from DESC, h.id DESC LIMIT 1
       ) bs ON TRUE
      ORDER BY m.is_active DESC, m.full_name ASC`
  );
  sendSuccess(res, rows.map((r) => ({ ...r, base_salary: parseFloat(r.base_salary) || 0 })));
});

const createStaff = asyncHandler(async (req, res) => {
  const fullName = parseString(req.body.full_name, 'full_name', 100);
  const phone    = parseOptionalText(req.body.phone, 'phone', 30);
  const notes    = parseOptionalText(req.body.notes, 'notes', 500);
  const hasBase  = req.body.base_salary !== undefined && req.body.base_salary !== '';
  const base     = hasBase ? validateAmount(req.body.base_salary, { ...SALARY_LIMITS, fieldName: 'base_salary' }) : null;

  const created = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO staff_members (full_name, phone, notes, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id, full_name, phone, notes, is_active, created_at`,
      [fullName, phone, notes, req.user.id]
    );
    if (base !== null) {
      await client.query(
        `INSERT INTO cashier_salary_history (staff_id, base_salary, effective_from, created_by)
         VALUES ($1, $2, CURRENT_DATE, $3)`,
        [rows[0].id, base, req.user.id]
      );
    }
    return rows[0];
  });

  audit({
    userId: req.user.id, action: 'INSERT', table: 'staff_members', recordId: created.id,
    newValues: { full_name: fullName, phone, base_salary: base }, ip: req.clientIp,
  });
  sendCreated(res, { ...created, base_salary: base || 0 }, 'Staff member added.');
});

const updateStaff = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id, 'id');
  const updates = {};
  if (req.body.full_name !== undefined) updates.full_name = parseString(req.body.full_name, 'full_name', 100);
  if (req.body.phone     !== undefined) updates.phone     = parseOptionalText(req.body.phone, 'phone', 30);
  if (req.body.notes     !== undefined) updates.notes     = parseOptionalText(req.body.notes, 'notes', 500);
  if (req.body.is_active !== undefined) updates.is_active = req.body.is_active === true;
  if (Object.keys(updates).length === 0) {
    throw AppError.badRequest('No updateable fields provided.', 'VALIDATION_ERROR');
  }

  const sets = Object.keys(updates).map((k, i) => `${k} = $${i + 2}`);
  const { rows } = await db.query(
    `UPDATE staff_members SET ${sets.join(', ')}, updated_at = NOW()
      WHERE id = $1
      RETURNING id, full_name, phone, notes, is_active`,
    [id, ...Object.values(updates)]
  );
  if (!rows[0]) throw AppError.notFound('Staff member not found.', 'STAFF_NOT_FOUND');

  audit({
    userId: req.user.id, action: 'UPDATE', table: 'staff_members', recordId: id,
    newValues: updates, ip: req.clientIp,
  });
  sendSuccess(res, rows[0], 200, 'Staff member updated.');
});

const createStaffAdvance = asyncHandler(async (req, res) => {
  const staffId = parsePositiveInt(req.body.staff_id, 'staff_id');
  const amount  = parseAdvanceAmount(req.body.amount);
  const note    = parseNote(req.body.note);
  const { month } = resolveMonth(req.body.month);
  if (month > resolveMonth().month) {
    throw AppError.badRequest('You cannot record an advance for a future month.', 'VALIDATION_ERROR');
  }

  const { rows: sRows } = await db.query(
    `SELECT id FROM staff_members WHERE id = $1 AND is_active = TRUE`, [staffId]
  );
  if (!sRows[0]) throw AppError.notFound('Staff member not found.', 'STAFF_NOT_FOUND');

  const { rows } = await db.query(
    `INSERT INTO cashier_advances (cashier_id, staff_id, session_id, direction, amount, note, created_by, month)
     VALUES (NULL, $1, NULL, 'advance', $2, $3, $4, $5)
     RETURNING *`,
    [staffId, amount, note, req.user.id, month]
  );

  audit({
    userId: req.user.id, action: 'INSERT', table: 'cashier_advances', recordId: rows[0].id,
    newValues: { staff_id: staffId, direction: 'advance', amount, note, month },
    description: 'staff_advance', ip: req.clientIp,
  });
  sendCreated(res, shapeRow(rows[0]), 'Advance recorded.');
});

const getStaffAdvances = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id, 'id');
  const { month } = resolveMonth(req.query.month);
  const { rows: sRows } = await db.query(`SELECT id, full_name FROM staff_members WHERE id = $1`, [id]);
  if (!sRows[0]) throw AppError.notFound('Staff member not found.', 'STAFF_NOT_FOUND');

  const [{ rows: items }, { rows: bal }] = await Promise.all([
    db.query(
      `SELECT * FROM cashier_advances WHERE staff_id = $1 AND month = $2 ORDER BY created_at DESC, id DESC LIMIT 200`,
      [id, month]
    ),
    db.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'advance'   AND is_voided = FALSE), 0)
            - COALESCE(SUM(amount) FILTER (WHERE direction = 'repayment' AND is_voided = FALSE), 0) AS outstanding
         FROM cashier_advances WHERE staff_id = $1 AND month = $2`,
      [id, month]
    ),
  ]);
  sendSuccess(res, {
    staff: sRows[0], month,
    outstanding_balance: parseFloat(bal[0].outstanding) || 0,
    items: items.map(shapeRow),
  });
});


// ─── Product Requests & Cashier 360° Command Center ─────────────────────────

// POST /api/advances/product-requests  (cashier or admin)
const createProductRequest = asyncHandler(async (req, res) => {
  await ensurePayrollSchema(db);
  const cashierId = req.user.role === 'admin' && req.body.cashier_id
    ? parsePositiveInt(req.body.cashier_id, 'cashier_id')
    : req.user.id;

  const productType = ['product', 'sim_offer', 'custom'].includes(req.body.product_type)
    ? req.body.product_type
    : 'product';
  const productId = req.body.product_id ? parsePositiveInt(req.body.product_id, 'product_id') : null;
  const offerId = req.body.offer_id ? parsePositiveInt(req.body.offer_id, 'offer_id') : null;
  const productName = parseString(req.body.product_name, 'product_name', 200);
  const quantity = req.body.quantity !== undefined && req.body.quantity !== ''
    ? parsePositiveInt(req.body.quantity, 'quantity')
    : 1;
  const customerName = parseOptionalText(req.body.customer_name, 'customer_name', 150);
  const customerPhone = parseOptionalText(req.body.customer_phone, 'customer_phone', 30);
  const urgency = ['normal', 'high', 'urgent'].includes(req.body.urgency) ? req.body.urgency : 'normal';
  const note = parseNote(req.body.note);

  const { rows: sessRows } = await db.query(
    `SELECT id, store_id FROM cashier_sessions WHERE cashier_id = $1 AND status = 'open' ORDER BY id DESC LIMIT 1`,
    [cashierId]
  );
  const sessionId = sessRows[0]?.id || null;
  let storeId = sessRows[0]?.store_id || null;
  if (!storeId) {
    const { rows: uRows } = await db.query(`SELECT store_id FROM users WHERE id = $1`, [cashierId]);
    storeId = uRows[0]?.store_id || null;
  }

  const { rows } = await db.query(
    `INSERT INTO cashier_product_requests
       (cashier_id, store_id, session_id, product_type, product_id, offer_id,
        product_name, quantity, customer_name, customer_phone, urgency, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING *`,
    [
      cashierId, storeId, sessionId, productType, productId, offerId,
      productName, quantity, customerName, customerPhone, urgency, note,
    ]
  );

  audit({
    userId: req.user.id, action: 'INSERT', table: 'cashier_product_requests', recordId: rows[0].id,
    newValues: { cashier_id: cashierId, product_name: productName, quantity, urgency },
    description: 'product_request', ip: req.clientIp,
  });

  sendCreated(res, rows[0], 'Product request sent to admin.');
});

// GET /api/advances/product-requests  (cashier or admin)
const listProductRequests = asyncHandler(async (req, res) => {
  await ensurePayrollSchema(db);
  const params = [];
  const where = [];

  if (req.user.role === 'cashier') {
    params.push(req.user.id);
    where.push(`pr.cashier_id = $${params.length}`);
  } else if (req.query.cashier_id) {
    params.push(parsePositiveInt(req.query.cashier_id, 'cashier_id'));
    where.push(`pr.cashier_id = $${params.length}`);
  }

  if (req.query.status && ['pending', 'approved', 'delivered', 'rejected'].includes(req.query.status)) {
    params.push(req.query.status);
    where.push(`pr.status = $${params.length}`);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const { rows } = await db.query(
    `SELECT pr.*,
            u.full_name AS cashier_name,
            st.name AS store_name,
            ru.full_name AS resolved_by_name
       FROM cashier_product_requests pr
       LEFT JOIN users u ON u.id = pr.cashier_id
       LEFT JOIN stores st ON st.id = pr.store_id
       LEFT JOIN users ru ON ru.id = pr.resolved_by
      ${whereSql}
      ORDER BY (pr.status = 'pending') DESC, pr.created_at DESC, pr.id DESC
      LIMIT 200`,
    params
  );

  sendSuccess(res, rows);
});

// PUT /api/advances/product-requests/:id/resolve  (admin)
const resolveProductRequest = asyncHandler(async (req, res) => {
  await ensurePayrollSchema(db);
  const id = parseId(req.params.id, 'id');
  const status = req.body && req.body.status;
  if (!['pending', 'approved', 'delivered', 'rejected'].includes(status)) {
    throw AppError.badRequest('status must be pending, approved, delivered, or rejected.', 'VALIDATION_ERROR');
  }
  const adminNote = parseNote(req.body.admin_note !== undefined ? req.body.admin_note : req.body.note);

  const { rows } = await db.query(
    `UPDATE cashier_product_requests
        SET status = $1,
            admin_note = COALESCE($2, admin_note),
            resolved_by = $3,
            resolved_at = NOW()
      WHERE id = $4
      RETURNING *`,
    [status, adminNote, req.user.id, id]
  );
  if (!rows[0]) throw AppError.notFound('Product request not found.', 'NOT_FOUND');

  audit({
    userId: req.user.id, action: 'UPDATE', table: 'cashier_product_requests', recordId: id,
    newValues: { status, admin_note: adminNote }, description: `product_request_${status}`, ip: req.clientIp,
  });

  sendSuccess(res, rows[0], 200, `Product request marked as ${status}.`);
});

// GET /api/advances/cashier-360?month=YYYY-MM&cashier_id=...  (admin)
const getCashier360 = asyncHandler(async (req, res) => {
  await ensurePayrollSchema(db);
  const { month, from, to } = resolveMonth(req.query.month);

  // 1. Load payroll rows for all active cashiers in the selected month + settings
  const [{ rows: payrollRows }, settings, { rows: todayClockRows }, { rows: monthWorkRows }] = await Promise.all([
    db.query(`${PAYROLL_SQL} ORDER BY u.full_name ASC`, [from, to]),
    readPayrollSettings(db, month),
    db.query(
      `SELECT u.id AS cashier_id,
              u.username,
              (NOW() AT TIME ZONE 'Africa/Algiers')::date AS today_algiers,
              to_char((NOW() AT TIME ZONE 'Africa/Algiers')::date, 'YYYY-MM-DD') AS today_str,
              EXTRACT(DOW FROM (NOW() AT TIME ZONE 'Africa/Algiers')::date)::int AS today_dow,
              (NOW() AT TIME ZONE 'Africa/Algiers')::time AS now_time_algiers,
              EXISTS (
                SELECT 1 FROM salary_adjustments sa_do
                 WHERE sa_do.cashier_id = u.id
                   AND sa_do.kind = 'day_off'
                   AND sa_do.is_voided = FALSE
                   AND sa_do.absence_date = (NOW() AT TIME ZONE 'Africa/Algiers')::date
              ) AS has_bonus_day_off_today,
              ts.open_session_id,
              ts.session_count_today,
              ts.first_clock_in_at,
              ts.first_clock_in_time,
              ts.last_closed_at,
              COALESCE(
                ts.first_shift_override,
                (SELECT NULLIF(u2.work_start_time, '')
                   FROM cashier_sessions cs_sw
                   JOIN users u2 ON u2.id = cs_sw.cashier_id
                  WHERE cs_sw.session_date = (NOW() AT TIME ZONE 'Africa/Algiers')::date
                    AND cs_sw.shift_mode = 'swap'
                    AND cs_sw.covered_cashier_id = u.id
                  ORDER BY cs_sw.id DESC LIMIT 1),
                NULLIF(u.work_start_time, ''),
                '08:00'
              ) AS effective_start_time_today,
              COALESCE(ts.today_sales, 0) AS today_sales
         FROM users u
         LEFT JOIN LATERAL (
           SELECT MAX(cs.id) FILTER (WHERE cs.status = 'open') AS open_session_id,
                  COUNT(*)::int AS session_count_today,
                  MIN(cs.created_at) AS first_clock_in_at,
                  to_char(MIN(cs.created_at AT TIME ZONE 'Africa/Algiers'), 'HH24:MI') AS first_clock_in_time,
                  MAX(NULLIF(cs.shift_start_override, '')) AS first_shift_override,
                  MAX(cs.closed_at) AS last_closed_at,
                  (
                    COALESCE((SELECT SUM(ss.selling_price_snapshot)
                                FROM session_sim_sales ss JOIN cashier_sessions csx ON csx.id = ss.session_id
                               WHERE csx.cashier_id = u.id AND csx.session_date = (NOW() AT TIME ZONE 'Africa/Algiers')::date AND ss.is_voided = FALSE), 0)
                    +
                    COALESCE((SELECT SUM(st.amount)
                                FROM session_storm_entries st JOIN cashier_sessions csx ON csx.id = st.session_id
                               WHERE csx.cashier_id = u.id AND csx.session_date = (NOW() AT TIME ZONE 'Africa/Algiers')::date AND st.is_voided = FALSE), 0)
                    +
                    COALESCE((SELECT SUM(sa.price_snapshot)
                                FROM session_accessory_sales sa JOIN cashier_sessions csx ON csx.id = sa.session_id
                               WHERE csx.cashier_id = u.id AND csx.session_date = (NOW() AT TIME ZONE 'Africa/Algiers')::date AND sa.is_voided = FALSE AND sa.returned_at IS NULL), 0)
                  ) AS today_sales
             FROM cashier_sessions cs
            WHERE cs.cashier_id = u.id
              AND cs.session_date = (NOW() AT TIME ZONE 'Africa/Algiers')::date
         ) ts ON TRUE
        WHERE u.role = 'cashier' AND u.is_active = TRUE`
    ),
    db.query(
      `SELECT u.id AS cashier_id,
              (SELECT COUNT(*)::int FROM cashier_sessions cs WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date) AS sessions_count,
              COALESCE((SELECT SUM(ss.selling_price_snapshot)
                          FROM session_sim_sales ss JOIN cashier_sessions cs ON cs.id = ss.session_id
                         WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date AND ss.is_voided = FALSE), 0) AS sim_revenue,
              COALESCE((SELECT SUM(st.amount)
                          FROM session_storm_entries st JOIN cashier_sessions cs ON cs.id = st.session_id
                         WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date AND st.is_voided = FALSE), 0) AS storm_revenue,
              COALESCE((SELECT SUM(sa.price_snapshot)
                          FROM session_accessory_sales sa JOIN cashier_sessions cs ON cs.id = sa.session_id
                         WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date AND sa.is_voided = FALSE AND sa.returned_at IS NULL), 0) AS accessories_revenue,
              COALESCE((SELECT SUM(sd.amount)
                          FROM session_debts sd JOIN cashier_sessions cs ON cs.id = sd.session_id
                         WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date AND sd.is_voided = FALSE), 0) AS debts_total,
              (
                (SELECT COUNT(*)::int FROM session_sim_sales ss JOIN cashier_sessions cs ON cs.id = ss.session_id WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date AND ss.is_voided = TRUE) +
                (SELECT COUNT(*)::int FROM session_storm_entries st JOIN cashier_sessions cs ON cs.id = st.session_id WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date AND st.is_voided = TRUE) +
                (SELECT COUNT(*)::int FROM session_accessory_sales sa JOIN cashier_sessions cs ON cs.id = sa.session_id WHERE cs.cashier_id = u.id AND cs.session_date >= $1::date AND cs.session_date < $2::date AND sa.is_voided = TRUE)
              ) AS voids_count,
              (SELECT COUNT(*)::int FROM cashier_product_requests pr WHERE pr.cashier_id = u.id AND pr.status = 'pending') AS pending_product_requests,
              (SELECT COUNT(*)::int FROM cashier_product_requests pr WHERE pr.cashier_id = u.id AND (pr.created_at AT TIME ZONE 'Africa/Algiers')::date >= $1::date AND (pr.created_at AT TIME ZONE 'Africa/Algiers')::date < $2::date) AS month_product_requests
         FROM users u
        WHERE u.role = 'cashier' AND u.is_active = TRUE`,
      [from, to]
    ),
  ]);

  const todayMap = new Map(todayClockRows.map((r) => [r.cashier_id, r]));
  const workMap = new Map(monthWorkRows.map((r) => [r.cashier_id, r]));

  const timeToMins = (hhmm) => {
    const [h, m] = String(hhmm || '08:00').split(':').map((x) => parseInt(x, 10) || 0);
    return h * 60 + m;
  };

  const cashiersOverview = payrollRows.map((rawRow) => {
    const p = shapePayroll(rawRow);
    const td = todayMap.get(p.cashier_id) || {};
    const wk = workMap.get(p.cashier_id) || {};
    const daysOffArr = String(p.days_off || '').split(',').map((x) => x.trim()).filter(Boolean);
    const isTodayDayOff = Boolean(td.has_bonus_day_off_today) || daysOffArr.includes(String(td.today_dow ?? ''));
    const startMins = timeToMins(td.effective_start_time_today || p.work_start_time || '08:00');
    const nowTimeStr = String(td.now_time_algiers || '00:00').slice(0, 5);
    const nowMins = timeToMins(nowTimeStr);
    const graceMins = p.punctuality_grace_minutes || 15;

    let todayStatus = 'awaiting_clock_in';
    let clockInDiffMins = null;
    if ((td.session_count_today || 0) > 0 && td.first_clock_in_time) {
      const inMins = timeToMins(td.first_clock_in_time);
      clockInDiffMins = inMins - startMins;
      const isOpen = Boolean(td.open_session_id);
      if (clockInDiffMins <= graceMins) {
        todayStatus = isOpen ? 'working_on_time' : 'clocked_out_on_time';
      } else if (clockInDiffMins > 120) {
        todayStatus = isOpen ? 'working_absent_late' : 'clocked_out_absent_late';
      } else {
        todayStatus = isOpen ? 'working_late' : 'clocked_out_late';
      }
    } else if (isTodayDayOff) {
      todayStatus = 'day_off';
    } else if (nowMins > startMins + 120) {
      todayStatus = 'auto_absent';
    }

    const simRev = round2(wk.sim_revenue);
    const stormRev = round2(wk.storm_revenue);
    const accRev = round2(wk.accessories_revenue);

    return {
      cashier_id: p.cashier_id,
      cashier_name: p.cashier_name,
      username: td.username || '',
      store_id: p.store_id,
      store_name: p.store_name,
      work_start_time: p.work_start_time,
      work_end_time: p.work_end_time,
      days_off: p.days_off,
      schedule_effective_from: p.schedule_effective_from,
      today: {
        date: td.today_str || null,
        status: todayStatus,
        is_day_off: isTodayDayOff,
        open_session_id: td.open_session_id || null,
        first_clock_in_time: td.first_clock_in_time || null,
        clock_in_diff_minutes: clockInDiffMins,
        today_sales: round2(td.today_sales),
      },
      payroll: p,
      month_work: {
        sessions_count: parseInt(wk.sessions_count, 10) || 0,
        sim_units: p.sim_units,
        sim_revenue: simRev,
        app_installs: p.app_installs,
        storm_revenue: stormRev,
        accessories_units: p.accessory_units,
        accessories_revenue: accRev,
        total_revenue: round2(simRev + stormRev + accRev),
        debts_total: round2(wk.debts_total),
        voids_count: parseInt(wk.voids_count, 10) || 0,
        pending_product_requests: parseInt(wk.pending_product_requests, 10) || 0,
        month_product_requests: parseInt(wk.month_product_requests, 10) || 0,
      },
    };
  });

  const requestedCashierId = req.query.cashier_id ? parsePositiveInt(req.query.cashier_id, 'cashier_id') : null;
  const selectedOverview = (requestedCashierId && cashiersOverview.find((c) => c.cashier_id === requestedCashierId))
    || cashiersOverview[0]
    || null;

  if (!selectedOverview) {
    return sendSuccess(res, {
      month, from, to, settings,
      cashiers_overview: [],
      selected_cashier_id: null,
      detail: null,
    });
  }

  const cid = selectedOverview.cashier_id;

  // 2. Load detailed 360 records for the selected cashier in parallel
  const [
    { rows: calendarRows },
    { rows: sessionRows },
    { rows: voidRows },
    { rows: prodReqRows },
    { rows: customerRows },
    { rows: advanceRows },
    payments,
    adjustments,
  ] = await Promise.all([
    db.query(
      `WITH params AS (
         SELECT $1::date AS month_from,
                ($2::date - 1) AS month_end,
                (NOW() AT TIME ZONE 'Africa/Algiers')::date AS today_algiers,
                (NOW() AT TIME ZONE 'Africa/Algiers')::time AS now_time_algiers,
                (COALESCE(NULLIF($4, ''), '08:00')::time) AS start_time,
                COALESCE($5::numeric, 15) AS grace_mins,
                COALESCE($6::numeric, 35) AS punct_rate,
                COALESCE($7::numeric, 0) AS abs_rate,
                COALESCE($8::text, '') AS days_off_str,
                GREATEST($1::date, COALESCE($9::date, $1::date), COALESCE($10::date, $1::date)) AS rule_start_date
       ),
       day_sess AS (
         SELECT cs.session_date,
                COUNT(*)::int AS sessions_count,
                MIN((cs.created_at AT TIME ZONE 'Africa/Algiers')::time) AS first_in_time,
                to_char(MIN(cs.created_at AT TIME ZONE 'Africa/Algiers'), 'HH24:MI') AS first_in_str,
                CASE WHEN BOOL_OR(cs.status = 'open') THEN 'Open'
                     ELSE to_char(MAX(cs.closed_at AT TIME ZONE 'Africa/Algiers'), 'HH24:MI')
                END AS last_out_str,
                BOOL_OR(
                  EXTRACT(EPOCH FROM (
                    ((cs.created_at AT TIME ZONE 'Africa/Algiers')::time) -
                    COALESCE(
                      NULLIF(cs.shift_start_override, '')::time,
                      (SELECT NULLIF(u2.work_start_time, '')::time
                         FROM cashier_sessions cs_sw
                         JOIN users u2 ON u2.id = cs_sw.cashier_id
                        WHERE cs_sw.session_date = cs.session_date
                          AND cs_sw.shift_mode = 'swap'
                          AND cs_sw.covered_cashier_id = $3
                        ORDER BY cs_sw.id DESC LIMIT 1),
                      (SELECT start_time FROM params)
                    )
                  )) / 60.0 <= (SELECT grace_mins FROM params)
                ) AS any_on_time,
                BOOL_OR(
                  ((cs.created_at AT TIME ZONE 'Africa/Algiers')::time) <= (
                    COALESCE(
                      NULLIF(cs.shift_start_override, '')::time,
                      (SELECT NULLIF(u2.work_start_time, '')::time
                         FROM cashier_sessions cs_sw
                         JOIN users u2 ON u2.id = cs_sw.cashier_id
                        WHERE cs_sw.session_date = cs.session_date
                          AND cs_sw.shift_mode = 'swap'
                          AND cs_sw.covered_cashier_id = $3
                        ORDER BY cs_sw.id DESC LIMIT 1),
                      (SELECT start_time FROM params)
                    ) + interval '2 hours'
                  )
                ) AS any_within_2h,
                COALESCE(SUM(
                  (SELECT COALESCE(SUM(ss.selling_price_snapshot), 0)
                     FROM session_sim_sales ss WHERE ss.session_id = cs.id AND ss.is_voided = FALSE) +
                  (SELECT COALESCE(SUM(st.amount), 0)
                     FROM session_storm_entries st WHERE st.session_id = cs.id AND st.is_voided = FALSE) +
                  (SELECT COALESCE(SUM(sa.price_snapshot), 0)
                     FROM session_accessory_sales sa WHERE sa.session_id = cs.id AND sa.is_voided = FALSE AND sa.returned_at IS NULL)
                ), 0) AS day_revenue,
                COALESCE(SUM(
                  (SELECT COUNT(*)::int FROM session_sim_sales ss WHERE ss.session_id = cs.id AND ss.is_voided = FALSE)
                ), 0)::int AS day_sim_units
           FROM cashier_sessions cs
          WHERE cs.cashier_id = $3
            AND cs.session_date >= $1::date
            AND cs.session_date < $2::date
          GROUP BY cs.session_date
       ),
       man_abs AS (
         SELECT sa.absence_date, SUM(sa.days) AS days, SUM(sa.amount) AS penalty_amount, STRING_AGG(sa.note, '; ') AS note
           FROM salary_adjustments sa
          WHERE sa.cashier_id = $3
            AND sa.kind = 'absence'
            AND sa.is_voided = FALSE
            AND sa.absence_date >= $1::date
            AND sa.absence_date < $2::date
          GROUP BY sa.absence_date
       ),
       bonus_off AS (
         SELECT sa.absence_date, STRING_AGG(sa.note, '; ') AS note
           FROM salary_adjustments sa
          WHERE sa.cashier_id = $3
            AND sa.kind = 'day_off'
            AND sa.is_voided = FALSE
            AND sa.absence_date >= $1::date
            AND sa.absence_date < $2::date
          GROUP BY sa.absence_date
       )
       SELECT to_char(d.day_date, 'YYYY-MM-DD') AS date,
              EXTRACT(DOW FROM d.day_date)::int AS dow,
              (
                (SELECT days_off_str FROM params) <> ''
                AND EXTRACT(DOW FROM d.day_date)::int::text = ANY(string_to_array((SELECT days_off_str FROM params), ','))
              ) AS is_day_off,
              (d.day_date::date >= (SELECT rule_start_date FROM params)) AS is_rule_active,
              (d.day_date::date > (SELECT today_algiers FROM params)) AS is_future_day,
              (
                d.day_date::date < (SELECT today_algiers FROM params)
                OR (
                  d.day_date::date = (SELECT today_algiers FROM params)
                  AND (SELECT now_time_algiers FROM params) > ((SELECT start_time FROM params) + interval '2 hours')
                )
              ) AS past_2h_deadline,
              COALESCE(ds.sessions_count, 0) AS sessions_count,
              ds.first_in_str,
              ds.last_out_str,
              CASE WHEN ds.first_in_time IS NOT NULL THEN
                ROUND(EXTRACT(EPOCH FROM (ds.first_in_time - (SELECT start_time FROM params))) / 60.0)::int
              ELSE NULL END AS diff_minutes,
              COALESCE(ds.any_on_time, FALSE) AS any_on_time,
              COALESCE(ds.any_within_2h, FALSE) AS any_within_2h,
              COALESCE(ds.day_revenue, 0) AS day_revenue,
              COALESCE(ds.day_sim_units, 0) AS day_sim_units,
              ma.absence_date IS NOT NULL AS has_manual_absence,
              COALESCE(ma.penalty_amount, 0) AS manual_absence_penalty,
              ma.note AS manual_absence_note,
              bo.absence_date IS NOT NULL AS has_bonus_day_off,
              bo.note AS bonus_day_off_note
         FROM generate_series($1::date, ($2::date - 1), '1 day'::interval) AS d(day_date)
         LEFT JOIN day_sess ds ON ds.session_date = d.day_date::date
         LEFT JOIN man_abs ma ON ma.absence_date = d.day_date::date
         LEFT JOIN bonus_off bo ON bo.absence_date = d.day_date::date
        ORDER BY d.day_date ASC`,
      [
        from,
        to,
        cid,
        selectedOverview.work_start_time || '08:00',
        selectedOverview.payroll.punctuality_grace_minutes || 15,
        selectedOverview.payroll.punctuality_daily_rate || 35,
        selectedOverview.payroll.absence_day_penalty_rate || 0,
        selectedOverview.days_off || '',
        selectedOverview.payroll.settings_effective_from || from,
        selectedOverview.schedule_effective_from || from,
      ]
    ),
    db.query(
      `SELECT cs.id AS session_id,
              to_char(cs.session_date, 'YYYY-MM-DD') AS session_date,
              cs.status,
              cs.shift_mode,
              cs.shift_start_override,
              cu.full_name AS covered_cashier_name,
              cs.opening_cash,
              cs.closing_cash,
              cs.created_at,
              cs.closed_at,
              to_char(cs.created_at AT TIME ZONE 'Africa/Algiers', 'HH24:MI') AS clock_in_time,
              to_char(cs.closed_at AT TIME ZONE 'Africa/Algiers', 'HH24:MI') AS clock_out_time,
              st.name AS store_name,
              (ROW_NUMBER() OVER (PARTITION BY cs.session_date ORDER BY cs.id ASC) = 1) AS is_first_session_of_day,
              (
                EXTRACT(EPOCH FROM (
                  ((cs.created_at AT TIME ZONE 'Africa/Algiers')::time) -
                  COALESCE(
                    NULLIF(cs.shift_start_override, '')::time,
                    (SELECT NULLIF(u2.work_start_time, '')::time
                       FROM cashier_sessions cs_sw
                       JOIN users u2 ON u2.id = cs_sw.cashier_id
                      WHERE cs_sw.session_date = cs.session_date
                        AND cs_sw.shift_mode = 'swap'
                        AND cs_sw.covered_cashier_id = cs.cashier_id
                      ORDER BY cs_sw.id DESC LIMIT 1),
                    COALESCE(NULLIF(u.work_start_time, ''), '08:00')::time
                  )
                )) / 60.0 <= COALESCE(ps.punctuality_grace_minutes, 15)
              ) AS opened_on_time,
              COALESCE(sim.units, 0)::int AS sim_units,
              COALESCE(sim.rev, 0) AS sim_revenue,
              COALESCE(sim.sim_comm, 0) AS sim_commission,
              COALESCE(sim.app_installs, 0)::int AS app_installs,
              CASE WHEN COALESCE(u.app_commission_enabled, TRUE)
                   THEN COALESCE(sim.app_comm, 0) ELSE 0 END AS app_commission,
              COALESCE(stm.rev, 0) AS storm_revenue,
              COALESCE(day_stm.day_total, 0) AS day_storm_total,
              COALESCE(acc.units, 0)::int AS accessory_units,
              COALESCE(acc.rev, 0) AS accessory_revenue,
              COALESCE(acc.acc_comm, 0) AS accessory_commission,
              COALESCE(nc.valid_clients, 0)::int AS new_clients_count,
              COALESCE(dbt.total, 0) AS debt_total,
              COALESCE(ps.effective_from, '2000-01-01'::date) AS rule_effective_from,
              GREATEST(
                COALESCE(ps.effective_from, '2000-01-01'::date),
                COALESCE(u.schedule_effective_from, '2000-01-01'::date)
              ) AS punct_effective_from,
              COALESCE(u.new_client_commission_enabled, TRUE) AS new_client_commission_enabled,
              COALESCE(u.daily_storm_bonus_enabled, TRUE) AS daily_storm_bonus_enabled,
              COALESCE(u.hours_bonus_enabled, TRUE) AS hours_bonus_enabled,
              COALESCE(ps.new_client_commission, 0) AS new_client_rate,
              COALESCE(ps.daily_storm_threshold, 25000) AS daily_storm_threshold,
              COALESCE(ps.daily_storm_bonus, 0) AS daily_storm_rate,
              COALESCE(ps.punctuality_daily_bonus, 0) AS punctuality_rate
         FROM cashier_sessions cs
         JOIN users u ON u.id = cs.cashier_id
         LEFT JOIN users cu ON cu.id = cs.covered_cashier_id
         LEFT JOIN stores st ON st.id = cs.store_id
         LEFT JOIN LATERAL (
           SELECT h.*
             FROM payroll_settings_history h
            WHERE h.effective_from <= cs.session_date
            ORDER BY h.effective_from DESC, h.id DESC
            LIMIT 1
         ) ps ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(*) FILTER (WHERE is_voided = FALSE) AS units,
                  COALESCE(SUM(selling_price_snapshot) FILTER (WHERE is_voided = FALSE), 0) AS rev,
                  COALESCE(SUM(
                    CASE WHEN COALESCE(commission_snapshot, 0) > 0 THEN commission_snapshot
                         WHEN cs.session_date >= COALESCE(ps.effective_from, '2000-01-01'::date) THEN COALESCE(ps.sim_commission, 0)
                         ELSE 0 END
                  ) FILTER (WHERE is_voided = FALSE), 0) AS sim_comm,
                  COUNT(*) FILTER (WHERE is_voided = FALSE AND my_ooredoo_app_installed = TRUE) AS app_installs,
                  COALESCE(SUM(
                    CASE WHEN COALESCE(app_commission_snapshot, 0) > 0 THEN app_commission_snapshot
                         WHEN cs.session_date >= COALESCE(ps.effective_from, '2000-01-01'::date) THEN COALESCE(ps.app_install_commission, 0)
                         ELSE 0 END
                  ) FILTER (WHERE is_voided = FALSE AND my_ooredoo_app_installed = TRUE), 0) AS app_comm
             FROM session_sim_sales WHERE session_id = cs.id
         ) sim ON TRUE
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(amount) FILTER (WHERE is_voided = FALSE), 0) AS rev
             FROM session_storm_entries WHERE session_id = cs.id
         ) stm ON TRUE
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(se.amount) FILTER (WHERE se.is_voided = FALSE), 0) AS day_total
             FROM session_storm_entries se
             JOIN cashier_sessions csx ON csx.id = se.session_id
            WHERE csx.cashier_id = cs.cashier_id AND csx.session_date = cs.session_date
         ) day_stm ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(*) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL) AS units,
                  COALESCE(SUM(price_snapshot) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL), 0) AS rev,
                  COALESCE(SUM(commission_snapshot) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL), 0) AS acc_comm
             FROM session_accessory_sales WHERE session_id = cs.id
         ) acc ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS valid_clients
             FROM customers c
             LEFT JOIN customer_validations cv ON cv.customer_id = c.id
            WHERE c.created_by = cs.cashier_id
              AND (c.created_at AT TIME ZONE 'Africa/Algiers')::date = cs.session_date
              AND c.phone_number <> 'LEGACY-UNKNOWN'
              AND COALESCE(cv.status, 'valid') <> 'invalid'
         ) nc ON TRUE
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(amount) FILTER (WHERE is_voided = FALSE), 0) AS total
             FROM session_debts WHERE session_id = cs.id
         ) dbt ON TRUE
        WHERE cs.cashier_id = $1
          AND cs.session_date >= $2::date
          AND cs.session_date < $3::date
        ORDER BY cs.session_date DESC, cs.id DESC`,
      [cid, from, to]
    ),
    db.query(
      `SELECT 'sim' AS type, ss.id, ss.voided_at, ss.void_reason,
              COALESCE(ss.offer_name_snapshot, o.name, 'SIM') AS detail,
              ss.selling_price_snapshot AS amount
         FROM session_sim_sales ss
         JOIN cashier_sessions cs ON cs.id = ss.session_id
         LEFT JOIN offers o ON o.id = ss.offer_id
        WHERE cs.cashier_id = $1 AND cs.session_date >= $2::date AND cs.session_date < $3::date AND ss.is_voided = TRUE
       UNION ALL
       SELECT 'storm' AS type, st.id, st.voided_at, st.void_reason,
              COALESCE(st.note, 'Storm Recharge') AS detail,
              st.amount
         FROM session_storm_entries st
         JOIN cashier_sessions cs ON cs.id = st.session_id
        WHERE cs.cashier_id = $1 AND cs.session_date >= $2::date AND cs.session_date < $3::date AND st.is_voided = TRUE
       UNION ALL
       SELECT 'accessory' AS type, sa.id, sa.voided_at, sa.void_reason,
              COALESCE(sa.product_name_snapshot, 'Product') AS detail,
              sa.price_snapshot AS amount
         FROM session_accessory_sales sa
         JOIN cashier_sessions cs ON cs.id = sa.session_id
        WHERE cs.cashier_id = $1 AND cs.session_date >= $2::date AND cs.session_date < $3::date AND sa.is_voided = TRUE
       ORDER BY voided_at DESC NULLS LAST
       LIMIT 100`,
      [cid, from, to]
    ),
    db.query(
      `SELECT pr.*, u.full_name AS cashier_name, st.name AS store_name, ru.full_name AS resolved_by_name
         FROM cashier_product_requests pr
         LEFT JOIN users u ON u.id = pr.cashier_id
         LEFT JOIN stores st ON st.id = pr.store_id
         LEFT JOIN users ru ON ru.id = pr.resolved_by
        WHERE pr.cashier_id = $1
        ORDER BY (pr.status = 'pending') DESC, pr.created_at DESC
        LIMIT 100`,
      [cid]
    ),
    db.query(
      `SELECT c.id, c.phone_number, c.first_name, c.last_name, c.address, c.profession, c.created_at,
              v.status AS validation_status, v.review_note, v.reviewed_at, rb.full_name AS reviewed_by_name
         FROM customers c
         LEFT JOIN customer_validations v ON v.customer_id = c.id
         LEFT JOIN users rb ON rb.id = v.reviewed_by
        WHERE c.created_by = $1
          AND (c.created_at AT TIME ZONE 'Africa/Algiers')::date >= $2::date
          AND (c.created_at AT TIME ZONE 'Africa/Algiers')::date < $3::date
          AND c.phone_number <> 'LEGACY-UNKNOWN'
        ORDER BY c.created_at DESC, c.id DESC`,
      [cid, from, to]
    ),
    db.query(
      `SELECT * FROM cashier_advances WHERE cashier_id = $1 AND month = $2 ORDER BY created_at DESC, id DESC`,
      [cid, month]
    ),
    loadPayments(month, cid),
    loadAdjustments(month, cid),
  ]);

  const punctRate = selectedOverview.payroll.hours_bonus_enabled !== false
    ? (selectedOverview.payroll.punctuality_daily_rate || 35)
    : 0;
  const absPenaltyRate = selectedOverview.payroll.absence_day_penalty_rate || 0;

  const attendanceCalendar = calendarRows.map((d) => {
    const worked = (d.sessions_count || 0) > 0;
    let status = 'upcoming';
    let punctBonus = 0;
    let absPenalty = 0;

    if (worked) {
      if (d.any_on_time && d.is_rule_active) {
        status = 'on_time';
        punctBonus = punctRate;
      } else if (!d.any_within_2h && d.is_rule_active && !d.is_day_off) {
        status = 'auto_absent_late';
        absPenalty = d.has_manual_absence ? round2(d.manual_absence_penalty) : absPenaltyRate;
      } else {
        status = 'late_under_2h';
      }
    } else if (d.has_bonus_day_off) {
      status = 'bonus_day_off';
      absPenalty = 0;
    } else if (d.has_manual_absence) {
      status = 'manual_absent';
      absPenalty = round2(d.manual_absence_penalty);
    } else if (d.is_future_day) {
      status = d.is_day_off ? 'scheduled_day_off' : 'upcoming';
    } else if (d.is_day_off) {
      status = 'day_off_rest';
    } else if (d.is_rule_active && d.past_2h_deadline) {
      status = 'auto_absent_noshow';
      absPenalty = absPenaltyRate;
    } else {
      status = 'awaiting_clock_in';
    }

    return {
      date: d.date,
      dow: d.dow,
      is_day_off: d.is_day_off,
      sessions_count: d.sessions_count || 0,
      first_clock_in: d.first_in_str || null,
      last_clock_out: d.last_out_str || null,
      diff_minutes: d.diff_minutes,
      status,
      punctuality_bonus_da: round2(punctBonus),
      absence_penalty_da: round2(absPenalty),
      day_revenue: round2(d.day_revenue),
      day_sim_units: d.day_sim_units || 0,
      has_bonus_day_off: Boolean(d.has_bonus_day_off),
      bonus_day_off_note: d.bonus_day_off_note || null,
      manual_absence_note: d.manual_absence_note || null,
    };
  });

  sendSuccess(res, {
    month,
    from,
    to,
    settings,
    cashiers_overview: cashiersOverview,
    selected_cashier_id: cid,
    detail: {
      cashier: selectedOverview,
      attendance_calendar: attendanceCalendar,
      sessions: sessionRows.map((s) => {
        const isFirst = s.is_first_session_of_day === true;
        const isRuleActive = String(s.session_date) >= String(s.rule_effective_from || '').slice(0, 10);
        const isPunctActive = String(s.session_date) >= String(s.punct_effective_from || '').slice(0, 10);

        const simComm = round2(s.sim_commission);
        const appComm = round2(s.app_commission);
        const accComm = round2(s.accessory_commission);
        const newClientComm = (isFirst && isRuleActive && s.new_client_commission_enabled !== false)
          ? round2((parseInt(s.new_clients_count, 10) || 0) * (Number(s.new_client_rate) || 0))
          : 0;
        const stormBonus = (
          isFirst &&
          isRuleActive &&
          s.daily_storm_bonus_enabled !== false &&
          (Number(s.day_storm_total) || 0) > (Number(s.daily_storm_threshold) || 25000)
        )
          ? round2(s.daily_storm_rate)
          : 0;
        const punctBonus = (
          isFirst &&
          isPunctActive &&
          s.hours_bonus_enabled !== false &&
          s.opened_on_time === true
        )
          ? round2(s.punctuality_rate)
          : 0;
        const dailyCommission = round2(simComm + appComm + accComm + newClientComm + stormBonus + punctBonus);

        return {
          ...s,
          opening_cash: round2(s.opening_cash),
          closing_cash: s.closing_cash !== null ? round2(s.closing_cash) : null,
          sim_revenue: round2(s.sim_revenue),
          sim_commission: simComm,
          app_commission: appComm,
          storm_revenue: round2(s.storm_revenue),
          daily_storm_bonus: stormBonus,
          accessory_revenue: round2(s.accessory_revenue),
          accessory_commission: accComm,
          new_client_commission: newClientComm,
          punctuality_bonus: punctBonus,
          daily_commission: dailyCommission,
          total_revenue: round2((Number(s.sim_revenue) || 0) + (Number(s.storm_revenue) || 0) + (Number(s.accessory_revenue) || 0)),
          debt_total: round2(s.debt_total),
        };
      }),
      voided_transactions: voidRows.map((v) => ({ ...v, amount: round2(v.amount) })),
      product_requests: prodReqRows,
      customers_created: customerRows.map((c) => ({
        ...c,
        commission_amount: selectedOverview.payroll.new_client_commission_rate || 25,
      })),
      advances: advanceRows.map(shapeRow),
      payments,
      adjustments,
    },
  });
});

module.exports = {
  listStaff,
  createStaff,
  updateStaff,
  createStaffAdvance,
  getStaffAdvances,
  createSalaryPayment,
  voidSalaryPayment,
  createSalaryAdjustment,
  voidSalaryAdjustment,
  createAdvance,
  createRepayment,
  getMyAdvances,
  getAllAdvances,
  getCashierAdvances,
  voidAdvance,
  getPayroll,
  getMyPayroll,
  setBaseSalary,
  setWorkSchedule,
  setAppCommissionEnabled,
  ensurePayrollSchema,
  PAYROLL_SQL,
  STAFF_PAYROLL_SQL,
  shapePayroll,
  shapeStaffPayroll,
  resolveMonth,
  setBonusFlag,
  getPayrollSettings,
  updatePayrollSettings,
  createProductRequest,
  listProductRequests,
  resolveProductRequest,
  getCashier360,
};