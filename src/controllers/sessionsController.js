'use strict';

const db       = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit }  = require('../utils/audit');
const { parseId, parseDate } = require('../utils/validators');
const { getLiveSessionTotals, closeSessionTx } = require('../utils/registerLedger');

let sessionShiftSchemaReady = false;
const ensureSessionShiftSchema = async (client = db) => {
  if (sessionShiftSchemaReady) return;
  try {
    await client.query(`
      ALTER TABLE cashier_sessions ADD COLUMN IF NOT EXISTS shift_mode VARCHAR(20) NOT NULL DEFAULT 'regular';
      ALTER TABLE cashier_sessions ADD COLUMN IF NOT EXISTS covered_cashier_id INT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE cashier_sessions ADD COLUMN IF NOT EXISTS shift_start_override VARCHAR(5);
      ALTER TABLE cashier_sessions DROP CONSTRAINT IF EXISTS one_session_per_cashier_per_day;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cashier_sessions_one_open
        ON cashier_sessions (cashier_id) WHERE (status = 'open'::public.session_status);
    `);
    sessionShiftSchemaReady = true;
  } catch (_) {}
};

const resolveSession = async (sessionId, req, client) => {
  const db_ = client || db;
  await ensureSessionShiftSchema(db_);
  const { rows } = await db_.query(
    `SELECT cs.*, u.role AS cashier_role, cu.full_name AS covered_cashier_name
     FROM cashier_sessions cs
     JOIN users u ON u.id = cs.cashier_id
     LEFT JOIN users cu ON cu.id = cs.covered_cashier_id
     WHERE cs.id = $1`,
    [sessionId]
  );
  if (!rows[0]) throw AppError.notFound('Session not found.');

  const session = rows[0];
  if (!req.user.isSuperuser && session.store_id !== req.user.storeId) {
    throw AppError.notFound('Session not found.');
  }
  if (req.user.role !== 'admin' && session.cashier_id !== req.user.id) {
    throw AppError.forbidden('Access denied to this session.', 'INSUFFICIENT_OWNERSHIP');
  }
  return session;
};

const openSession = asyncHandler(async (req, res) => {
  await ensureSessionShiftSchema(db);

  const cashierId = req.user.role === 'admin'
    ? parseInt(req.body.cashier_id, 10)
    : req.user.id;

  if (!cashierId) throw AppError.badRequest('cashier_id is required.', 'VALIDATION_ERROR');

  const { rows: userRows } = await db.query(
    `SELECT id, store_id, role, COALESCE(NULLIF(work_start_time, ''), '08:00') AS work_start_time
       FROM users WHERE id = $1 AND is_active = TRUE
         AND ($2::int IS NULL OR EXISTS (
           SELECT 1 FROM user_store_memberships m WHERE m.user_id=users.id AND m.store_id=$2 AND m.role='cashier'
         ))`,
    [cashierId, req.user.storeId]
  );
  if (!userRows[0]) throw AppError.notFound('Cashier not found.');
  if (!req.user.storeId && userRows[0].role !== 'cashier') throw AppError.badRequest('Only cashier accounts can have sessions.', 'VALIDATION_ERROR');

  const storeId = req.user.storeId ?? userRows[0].store_id;

  // Check if this cashier already has an OPEN session
  const { rows: openExisting } = await db.query(
    `SELECT * FROM cashier_sessions WHERE cashier_id = $1 AND status = 'open' ORDER BY id DESC LIMIT 1`,
    [cashierId]
  );
  if (openExisting[0]) {
    throw AppError.conflict(
      `An open session already exists for this cashier (id: ${openExisting[0].id}).`,
      'SESSION_ALREADY_EXISTS'
    );
  }

  let shiftMode = ['regular', 'cover', 'swap'].includes(req.body.shift_mode)
    ? req.body.shift_mode
    : 'regular';
  let coveredCashierId = req.body.covered_cashier_id ? parseInt(req.body.covered_cashier_id, 10) : null;
  let shiftStartOverride = null;

  if (shiftMode !== 'regular' && coveredCashierId && coveredCashierId !== cashierId) {
    const { rows: peerRows } = await db.query(
      `SELECT id, full_name, COALESCE(NULLIF(work_start_time, ''), '08:00') AS work_start_time
         FROM users WHERE id = $1 AND is_active AND EXISTS (
           SELECT 1 FROM user_store_memberships m WHERE m.user_id=users.id AND m.store_id=$2 AND m.role='cashier'
         )`,
      [coveredCashierId, storeId]
    );
    if (peerRows[0]) {
      shiftStartOverride = peerRows[0].work_start_time;
    } else {
      coveredCashierId = null;
      shiftMode = 'regular';
    }
  } else {
    coveredCashierId = null;
    shiftMode = 'regular';
    // Check if another cashier already initiated a 'swap' with this cashier today
    const { rows: swapPeerRows } = await db.query(
      `SELECT cs.cashier_id, COALESCE(NULLIF(u.work_start_time, ''), '08:00') AS peer_start_time
         FROM cashier_sessions cs
         JOIN users u ON u.id = cs.cashier_id
        WHERE cs.session_date = (NOW() AT TIME ZONE 'Africa/Algiers')::date
          AND cs.shift_mode = 'swap'
          AND cs.covered_cashier_id = $1
          AND cs.store_id = $2
        ORDER BY cs.id DESC LIMIT 1`,
      [cashierId, storeId]
    );
    if (swapPeerRows[0]) {
      shiftMode = 'swap';
      coveredCashierId = swapPeerRows[0].cashier_id;
      shiftStartOverride = swapPeerRows[0].peer_start_time;
    }
  }

  // STRICT OVERRIDE: Every cashier starts their register completely empty at 0 DZD.
  const openingCash = 0;

  const { rows } = await db.query(
    `INSERT INTO cashier_sessions
       (cashier_id, store_id, session_date, opening_cash, shift_mode, covered_cashier_id, shift_start_override)
     VALUES ($1, $2, (NOW() AT TIME ZONE 'Africa/Algiers')::date, $3, $4, $5, $6)
     RETURNING *`,
    [cashierId, storeId, openingCash, shiftMode, coveredCashierId, shiftStartOverride]
  );

  audit({
    userId:    req.user.id,
    action:    'SESSION_OPEN',
    table:     'cashier_sessions',
    recordId:  rows[0].id,
    newValues: {
      cashier_id: cashierId,
      store_id: storeId,
      opening_cash: openingCash,
      shift_mode: shiftMode,
      covered_cashier_id: coveredCashierId,
      shift_start_override: shiftStartOverride,
    },
    ip:        req.clientIp,
  });

  sendCreated(res, rows[0], 'Session opened.');
});

const listSessions = asyncHandler(async (req, res) => {
  await ensureSessionShiftSchema(db);

  // Return fellow active cashiers and their shift schedules for the POS shift cover/swap selector
  if (req.query.peers === '1') {
    const myStoreId = req.user.storeId;
    const { rows: peers } = await db.query(
      `SELECT u.id,
              u.full_name,
              u.username,
              COALESCE($1::int, u.store_id) AS store_id,
              st.name AS store_name,
              COALESCE(NULLIF(u.work_start_time, ''), '08:00') AS work_start_time,
              COALESCE(NULLIF(u.work_end_time, ''), '15:00') AS work_end_time,
              COALESCE(u.days_off, '') AS days_off,
              EXISTS (
                SELECT 1 FROM cashier_sessions cs
                 WHERE cs.cashier_id = u.id
                   AND cs.session_date = (NOW() AT TIME ZONE 'Africa/Algiers')::date
              ) AS worked_today
         FROM users u
         LEFT JOIN stores st ON st.id = COALESCE($1::int, u.store_id)
        WHERE u.is_active = TRUE AND (
          ($1::int IS NULL AND u.role='cashier') OR EXISTS (
            SELECT 1 FROM user_store_memberships m WHERE m.user_id=u.id AND m.store_id=$1 AND m.role='cashier'
          ))
        ORDER BY u.full_name ASC`,
      [myStoreId]
    );
    return sendSuccess(res, peers);
  }

  const params = [];
  const conditions = [];

  if (req.user.storeId) {
    params.push(req.user.storeId);
    conditions.push(`cs.store_id = $${params.length}`);
  }

  if (req.user.role !== 'admin') {
    params.push(req.user.id);
    conditions.push(`cs.cashier_id = $${params.length}`);
  }

  if (req.query.date) {
    const date = parseDate(req.query.date, 'date');
    params.push(date);
    conditions.push(`cs.session_date = $${params.length}`);
  }

  if (req.query.store_id && req.user.role === 'admin') {
    const storeId = parseId(req.query.store_id, 'store_id');
    params.push(storeId);
    conditions.push(`cs.store_id = $${params.length}`);
  }

  if (req.query.status) {
    params.push(req.query.status);
    conditions.push(`cs.status = $${params.length}`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const { rows } = await db.query(
    `SELECT cs.id, cs.cashier_id, cs.store_id, cs.session_date,
            cs.status, cs.opening_cash, cs.closing_cash, cs.cash_discrepancy,
            cs.closed_at, cs.created_at,
            cs.shift_mode, cs.covered_cashier_id, cs.shift_start_override,
            cu.full_name AS covered_cashier_name,
            u.full_name AS cashier_name, s.name AS store_name
     FROM cashier_sessions cs
     JOIN users  u ON u.id = cs.cashier_id
     JOIN stores s ON s.id = cs.store_id
     LEFT JOIN users cu ON cu.id = cs.covered_cashier_id
     ${where}
     ORDER BY cs.session_date DESC, cs.created_at DESC`,
    params
  );
  sendSuccess(res, rows);
});

const getSession = asyncHandler(async (req, res) => {
  const id      = parseId(req.params.id);
  const session = await resolveSession(id, req);
  sendSuccess(res, session);
});

const getSessionTotals = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  await resolveSession(id, req);

  const rows = await db.withRLS(req.user.id, req.user.role, (client) =>
    getLiveSessionTotals(client, { sessionId: id })
  );
  if (!rows[0]) throw AppError.notFound('Session totals not found.');
  sendSuccess(res, rows[0]);
});

const getLiveSessions = asyncHandler(async (req, res) => {
  const storeId = req.query.store_id ? parseId(req.query.store_id, 'store_id') : null;
  const rows = await getLiveSessionTotals(db, { storeId, onlyOpen: true });
  sendSuccess(res, rows);
});

const closeSession = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  await resolveSession(id, req);

  const manualCash = req.body.closing_cash !== undefined && req.body.closing_cash !== null && req.body.closing_cash !== ''
    ? parseFloat(req.body.closing_cash)
    : null;

  // Close the session AND put its money into the register ledger atomically using the exact same formula.
  const closed = await db.withTransaction(async (client) => {
    const row = await closeSessionTx(client, id, req.user.id, { closingCash: manualCash });
    if (!row) throw AppError.badRequest('Session already closed.');
    return row;
  });

  audit({ userId: req.user.id, action: 'SESSION_CLOSE', table: 'cashier_sessions', recordId: id, ip: req.clientIp });
  sendSuccess(res, closed, 200, 'Session closed and cash recorded.');
});

const assignStock = asyncHandler(async (req, res) => {
  throw AppError.unprocessable(
    'Stock is now assigned per cashier (not per session). Use POST /api/stock/assign.',
    'STOCK_ASSIGNMENT_MOVED'
  );
});

const getSessionStock = asyncHandler(async (req, res) => {
  const id      = parseId(req.params.id);
  const session = await resolveSession(id, req, db);

  const { rows } = await db.query(
    `SELECT quantity FROM sim_balances WHERE owner_type = 'store' AND owner_id = $1`,
    [session.store_id]
  );

  const available_count = rows[0] ? rows[0].quantity : 0;

  sendSuccess(res, {
    available_count: available_count,
    sold_count:      0, voided_count: 0, next_serial: null, last_serial: null,
    is_low_stock:    available_count <= 5,
  });
});

module.exports = {
  openSession, listSessions, getSession,
  getSessionTotals, getLiveSessions,
  closeSession, assignStock, getSessionStock,
};
