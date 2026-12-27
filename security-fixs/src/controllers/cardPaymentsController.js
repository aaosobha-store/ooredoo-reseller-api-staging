'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { auditWithin } = require('../utils/audit');
const { parseId, parseString, validateAmount, validateVoidReason } = require('../utils/validators');
const { lockStore, sessionLiveTakings, rebuildSessionCollection } = require('../utils/registerLedger');

const num = (v) => parseFloat(v) || 0;

/** Find the cashier's currently open session id, or throw NO_OPEN_SESSION. */
const findOpenSessionId = async (client, cashierId) => {
  const { rows } = await client.query(
    `SELECT id FROM cashier_sessions WHERE cashier_id = $1 AND status = 'open' ORDER BY id DESC LIMIT 1`,
    [cashierId]
  );
  if (!rows[0]) {
    throw AppError.badRequest('You have no open session.', 'NO_OPEN_SESSION');
  }
  return rows[0].id;
};

// POST /api/card-payments  { amount, note? }
// "A customer paid <amount> by credit card: the sale is recorded but no cash came into the drawer."
const createCardPayment = asyncHandler(async (req, res) => {
  const amount = validateAmount(req.body && req.body.amount, {
    min: 0.01, max: 9999999.99, decimals_allowed: 2, fieldName: 'amount',
  });
  const note = req.body && req.body.note && String(req.body.note).trim()
    ? parseString(req.body.note, 'note', 500)
    : null;

  const created = await db.withTransaction(async (client) => {
    const candidateSessionId = await findOpenSessionId(client, req.user.id);

    // Lock the cashier's open session and the store (HI-12)
    const { rows: sessRows } = await client.query(
      `SELECT id, store_id, status
         FROM cashier_sessions
        WHERE id = $1 AND cashier_id = $2
        FOR UPDATE`,
      [candidateSessionId, req.user.id]
    );
    const sess = sessRows[0];
    if (!sess || sess.status !== 'open') {
      throw AppError.badRequest('You have no open session.', 'NO_OPEN_SESSION');
    }

    await lockStore(client, sess.store_id);

    // Card payments can never exceed net non-credit cash sales of the session (HI-11)
    const live = await sessionLiveTakings(client, sess.id);
    if (live.card + amount > live.netCashSales + 0.001) {
      throw AppError.badRequest(
        'Card payments cannot exceed the net non-credit sales of this session.',
        'CARD_EXCEEDS_SALES'
      ).withDetails({
        net_cash_sales: live.netCashSales,
        existing_card_payments: live.card,
      });
    }

    const { rows } = await client.query(
      `INSERT INTO session_card_payments (session_id, amount, note, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id, session_id, amount, note, is_voided, entered_at`,
      [sess.id, amount, note, req.user.id]
    );

    await auditWithin(client, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'session_card_payments',
      recordId: rows[0].id,
      newValues: { session_id: sess.id, amount, note },
      description: 'Card payment recorded',
      ip: req.clientIp,
    });

    return rows[0];
  });

  sendCreated(res, { ...created, amount: num(created.amount) }, 'Card payment recorded.');
});

// GET /api/card-payments/me  → card payments of the cashier's open session + total
const listMyCardPayments = asyncHandler(async (req, res) => {
  const { rows: s } = await db.query(
    `SELECT id FROM cashier_sessions WHERE cashier_id = $1 AND status = 'open' LIMIT 1`,
    [req.user.id]
  );
  if (!s[0]) return sendSuccess(res, { items: [], total: 0 });

  const { rows } = await db.query(
    `SELECT id, session_id, amount, note, is_voided, void_reason, entered_at
       FROM session_card_payments
      WHERE session_id = $1
      ORDER BY entered_at DESC, id DESC`,
    [s[0].id]
  );
  const items = rows.map((r) => ({ ...r, amount: num(r.amount) }));
  const total = items.filter((r) => !r.is_voided).reduce((sum, r) => sum + r.amount, 0);
  sendSuccess(res, { items, total: Math.round(total * 100) / 100 });
});

// POST /api/card-payments/:id/void  { reason }
// Cashiers can void their own card payments in an open session; admins can void any card payment
// and automatically rebuild the closed session's register_ledger entry.
const voidCardPayment = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id, 'id');
  const reason = validateVoidReason(req.body && (req.body.reason ?? req.body.void_reason));

  await db.withTransaction(async (client) => {
    const { rows: found } = await client.query(
      `SELECT p.*, cs.cashier_id, cs.store_id, cs.status AS session_status
         FROM session_card_payments p
         JOIN cashier_sessions cs ON cs.id = p.session_id
        WHERE p.id = $1
          FOR UPDATE OF p, cs`,
      [id]
    );
    const row = found[0];
    if (!row) {
      throw AppError.notFound('Card payment not found.');
    }
    if (row.is_voided) {
      throw AppError.conflict('Card payment is already voided.', 'ALREADY_VOIDED');
    }

    if (req.user.role !== 'admin') {
      if (row.cashier_id !== req.user.id || row.session_status !== 'open') {
        throw AppError.notFound('Card payment not found, already voided, or its session is closed.');
      }
    }

    await lockStore(client, row.store_id);

    const { rows } = await client.query(
      `UPDATE session_card_payments
          SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2
        WHERE id = $3
        RETURNING id, session_id, amount`,
      [req.user.id, reason, id]
    );

    if (row.session_id) {
      await rebuildSessionCollection(client, row.session_id);
    }

    await auditWithin(client, {
      userId: req.user.id,
      action: 'VOID',
      table: 'session_card_payments',
      recordId: id,
      oldValues: { is_voided: false },
      newValues: { is_voided: true, void_reason: reason, amount: num(rows[0].amount) },
      description: `Voided card payment #${id}`,
      ip: req.clientIp,
    });
  });

  sendSuccess(res, { id, is_voided: true }, 200, 'Card payment voided.');
});

module.exports = { createCardPayment, listMyCardPayments, voidCardPayment };