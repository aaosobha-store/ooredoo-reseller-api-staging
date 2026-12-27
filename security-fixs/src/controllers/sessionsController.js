'use strict';

const db       = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit, auditWithin } = require('../utils/audit');
const { parseId, parseDateOnly, parsePagination, validateAmount } = require('../utils/validators');
const { getLiveSessionTotals, closeSessionTx } = require('../utils/registerLedger');

const ALLOWED_STATUSES = ['open', 'closed'];

const resolveSession = async (sessionId, req, client) => {
  const db_ = client || db;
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
  if (req.user.role !== 'admin' && session.cashier_id !== req.user.id) {
    throw AppError.forbidden('Access denied to this session.', 'INSUFFICIENT_OWNERSHIP');
  }
  return session;
};

// ─── POST /api/sessions (MD-01: prevent unilateral shift-swap late-penalty sabotage; MD-15: no runtime DDL) ───

const openSession = asyncHandler(async (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const cashierId = isAdmin
    ? parseId(req.body.cashier_id, 'cashier_id')
    : req.user.id;

  const { rows: userRows } = await db.query(
    `SELECT id, store_id, role, COALESCE(NULLIF(work_start_time, ''), '08:00') AS work_start_time
       FROM users WHERE id = $1 AND is_active = TRUE`,
    [cashierId]
  );
  if (!userRows[0]) throw AppError.notFound('Cashier not found.');
  if (userRows[0].role !== 'cashier') throw AppError.badRequest('Only cashier accounts can have sessions.', 'VALIDATION_ERROR');

  const storeId = userRows[0].store_id;

  const { rows: openExisting } = await db.query(
    `SELECT id FROM cashier_sessions WHERE cashier_id = $1 AND status = 'open' ORDER BY id DESC LIMIT 1`,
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
  let coveredCashierId = req.body.covered_cashier_id
    ? parseId(req.body.covered_cashier_id, 'covered_cashier_id')
    : null;
  let shiftStartOverride = null;
  let swapConfirmed = false;

  if (shiftMode !== 'regular' && coveredCashierId && coveredCashierId !== cashierId) {
    // Require peer to be an active cashier in the SAME store (MD-01)
    const { rows: peerRows } = await db.query(
      `SELECT id, full_name, COALESCE(NULLIF(work_start_time, ''), '08:00') AS work_start_time
         FROM users
        WHERE id = $1 AND role = 'cashier' AND is_active = TRUE AND store_id = $2`,
      [coveredCashierId, storeId]
    );
    if (!peerRows[0]) {
      throw AppError.badRequest('Covered cashier must be an active cashier in the same store.', 'INVALID_SWAP_PEER');
    }

    if (isAdmin) {
      // Admin-opened session: swap/cover override is immediately authorized
      shiftStartOverride = peerRows[0].work_start_time;
      swapConfirmed = true;
    } else if (shiftMode === 'swap') {
      // Mutual consent check: only activate override if the peer ALSO explicitly opened a swap naming this cashier today!
      // NEVER unilaterally force a peer's regular session into a late penalty (MD-01).
      const { rows: mutualRows } = await db.query(
        `SELECT cs.id, COALESCE(NULLIF(u.work_start_time, ''), '08:00') AS peer_start_time
           FROM cashier_sessions cs
           JOIN users u ON u.id = cs.cashier_id
          WHERE cs.session_date = (NOW() AT TIME ZONE 'Africa/Algiers')::date
            AND cs.cashier_id = $1
            AND cs.shift_mode = 'swap'
            AND cs.covered_cashier_id = $2
          ORDER BY cs.id DESC LIMIT 1`,
        [coveredCashierId, cashierId]
      );
      if (mutualRows[0]) {
        shiftStartOverride = peerRows[0].work_start_time;
        swapConfirmed = true;
        // Confirm the peer's earlier pending swap request as well now that both sides consented
        await db.query(
          `UPDATE cashier_sessions
              SET swap_confirmed = TRUE,
                  shift_start_override = $2
            WHERE id = $1`,
          [mutualRows[0].id, userRows[0].work_start_time]
        );
      } else {
        // Pending admin/peer confirmation: record intent without overriding start time yet
        shiftStartOverride = null;
        swapConfirmed = false;
      }
    } else {
      // 'cover' mode requested by cashier: awaits admin approval before overriding late penalties
      shiftStartOverride = null;
      swapConfirmed = false;
    }
  } else {
    coveredCashierId = null;
    shiftMode = 'regular';
  }

  const openingCash = 0;

  const { rows } = await db.query(
    `INSERT INTO cashier_sessions
       (cashier_id, store_id, session_date, opening_cash, shift_mode, covered_cashier_id, shift_start_override, swap_confirmed)
     VALUES ($1, $2, (NOW() AT TIME ZONE 'Africa/Algiers')::date, $3, $4, $5, $6, $7)
     RETURNING *`,
    [cashierId, storeId, openingCash, shiftMode, coveredCashierId, shiftStartOverride, swapConfirmed]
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
      swap_confirmed: swapConfirmed,
    },
    ip:        req.clientIp,
  });

  sendCreated(res, rows[0], 'Session opened.');
});

/**
 * POST /api/sessions/:id/approve-swap (Admin only — approves a pending cover/swap override, MD-01)
 */
const approveShiftSwap = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  const updated = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT cs.*, COALESCE(NULLIF(peer.work_start_time, ''), '08:00') AS peer_start_time
         FROM cashier_sessions cs
         LEFT JOIN users peer ON peer.id = cs.covered_cashier_id
        WHERE cs.id = $1 FOR UPDATE OF cs`,
      [id]
    );
    if (!rows[0]) throw AppError.notFound('Session not found.');
    const s = rows[0];
    if (s.shift_mode === 'regular' || !s.covered_cashier_id) {
      throw AppError.badRequest('This session does not have a pending swap or cover.', 'NO_SWAP_REQUEST');
    }

    const { rows: upd } = await client.query(
      `UPDATE cashier_sessions
          SET swap_confirmed = TRUE,
              shift_start_override = $2
        WHERE id = $1
        RETURNING *`,
      [id, s.peer_start_time]
    );

    await auditWithin(client, {
      userId:      req.user.id,
      action:      'UPDATE',
      table:       'cashier_sessions',
      recordId:    id,
      newValues:   { swap_confirmed: true, shift_start_override: s.peer_start_time },
      description: `Admin approved ${s.shift_mode} for session #${id}`,
      ip:          req.clientIp,
    });

    return upd[0];
  });

  sendSuccess(res, updated, 200, 'Shift override approved.');
});

const listSessions = asyncHandler(async (req, res) => {
  if (req.query.peers === '1') {
    const { rows: meRows } = await db.query(`SELECT store_id FROM users WHERE id = $1`, [req.user.id]);
    const myStoreId = meRows[0]?.store_id || null;
    const { rows: peers } = await db.query(
      `SELECT u.id,
              u.full_name,
              u.username,
              u.store_id,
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
         LEFT JOIN stores st ON st.id = u.store_id
        WHERE u.role = 'cashier'
          AND u.is_active = TRUE
          AND ($1::int IS NULL OR u.store_id = $1 OR u.id = $2)
        ORDER BY u.full_name ASC`,
      [myStoreId, req.user.id]
    );
    return sendSuccess(res, peers);
  }

  const { limit, offset } = parsePagination(req.query);
  const params = [];
  const conditions = [];

  if (req.user.role !== 'admin') {
    params.push(req.user.id);
    conditions.push(`cs.cashier_id = $${params.length}`);
  }

  if (req.query.date) {
    const date = parseDateOnly(req.query.date, 'date');
    params.push(date);
    conditions.push(`cs.session_date = $${params.length}`);
  }

  if (req.query.store_id && req.user.role === 'admin') {
    const storeId = parseId(req.query.store_id, 'store_id');
    params.push(storeId);
    conditions.push(`cs.store_id = $${params.length}`);
  }

  if (req.query.status) {
    if (!ALLOWED_STATUSES.includes(req.query.status)) {
      throw AppError.badRequest('status must be "open" or "closed".', 'VALIDATION_ERROR');
    }
    params.push(req.query.status);
    conditions.push(`cs.status = $${params.length}`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit, offset);

  const { rows } = await db.query(
    `SELECT cs.id, cs.cashier_id, cs.store_id, cs.session_date,
            cs.status, cs.opening_cash, cs.closing_cash, cs.cash_discrepancy,
            cs.closed_at, cs.created_at,
            cs.shift_mode, cs.covered_cashier_id, cs.shift_start_override, cs.swap_confirmed,
            cu.full_name AS covered_cashier_name,
            u.full_name AS cashier_name, s.name AS store_name
     FROM cashier_sessions cs
     JOIN users  u ON u.id = cs.cashier_id
     JOIN stores s ON s.id = cs.store_id
     LEFT JOIN users cu ON cu.id = cs.covered_cashier_id
     ${where}
     ORDER BY cs.session_date DESC, cs.created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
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
    ? validateAmount(req.body.closing_cash, { min: 0, max: 9_999_999_999.99, decimals_allowed: 2, fieldName: 'closing_cash' })
    : null;

  const closed = await db.withTransaction(async (client) => {
    const row = await closeSessionTx(client, id, req.user.id, { closingCash: manualCash });
    if (!row) throw AppError.badRequest('Session already closed.');
    await auditWithin(client, {
      userId:   req.user.id,
      action:   'SESSION_CLOSE',
      table:    'cashier_sessions',
      recordId: id,
      newValues: { closing_cash: row.closing_cash, cash_discrepancy: row.cash_discrepancy },
      ip:       req.clientIp,
    });
    return row;
  });

  sendSuccess(res, closed, 200, 'Session closed and cash recorded.');
});

const assignStock = asyncHandler(async () => {
  throw AppError.unprocessable(
    'Stock is now assigned per store (not per session). Use POST /api/stock/transfer.',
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
    available_count,
    sold_count:   0,
    voided_count: 0,
    next_serial:  null,
    last_serial:  null,
    is_low_stock: available_count <= 5,
  });
});

module.exports = {
  openSession,
  approveShiftSwap,
  listSessions,
  getSession,
  getSessionTotals,
  getLiveSessions,
  closeSession,
  assignStock,
  getSessionStock,
};
