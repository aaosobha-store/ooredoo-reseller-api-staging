'use strict';

const { createHash } = require('node:crypto');
const db = require('../config/db');
const AppError = require('../utils/AppError');

function identity(user, key) {
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(key)) {
    throw AppError.badRequest('Invalid operation ID.', 'INVALID_OPERATION');
  }
  return [user.id, key];
}

async function lookup(client, ids, storeId) {
  const { rows: [row] } = await client.query(
    `SELECT kind, fingerprint, finished_at,
            CASE WHEN finished_at > now() - interval '24 hours' THEN response END AS response
       FROM pos_operations WHERE cashier_id=$1 AND operation_id=$2
         AND ($3::int IS NULL OR store_id=$3)`, [...ids, storeId]);
  if (!row) throw AppError.notFound('Operation not recorded.', 'OPERATION_MISSING');
  return row;
}

function result(row) {
  if (!row.finished_at) throw AppError.conflict('Awaiting reconciliation. Do not submit again.', 'OPERATION_PENDING');
  if (!row.response) throw AppError.conflict('Check the ledger before continuing.', 'OPERATION_EXPIRED');
  return row.response;
}

// A batch claim, sale, movement and receipt share one database transaction.
// A provider claim is committed BEFORE calling the external service.
async function claim(client, req, kind) {
  const key = req.get('Idempotency-Key');
  if (!key) throw AppError.badRequest('Checkout requires an operation ID. Update this terminal and retry.', 'OPERATION_KEY_REQUIRED');
  const ids = identity(req.user, key);
  if (kind === 'ussd' && req.operationSessionId) {
    const { rows } = await client.query("SELECT id FROM cashier_sessions WHERE id=$1 AND cashier_id=$2 AND store_id=$3 AND status='open' FOR UPDATE",
      [req.operationSessionId, req.user.id, req.user.storeId]);
    if (!rows.length) throw AppError.conflict('The shift is closed.', 'SESSION_CLOSED');
  }
  const payload = ['batch', 'ussd'].includes(kind) ? req.body : { path: req.originalUrl.split('?')[0], body: req.body };
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const inserted = await client.query(
    `INSERT INTO pos_operations(cashier_id, operation_id, kind, fingerprint, store_id, session_id)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [...ids, kind, fingerprint, req.user.storeId, req.operationSessionId || null]);
  if (inserted.rowCount) return { ids };
  const row = await lookup(client, ids, req.user.storeId);
  if (row.kind !== kind || row.fingerprint !== fingerprint) {
    throw AppError.conflict('Operation ID already used for another request.', 'OPERATION_MISMATCH');
  }
  return { replay: result(row) };
}

async function finish(client, operation, response) {
  await client.query(
    `UPDATE pos_operations SET response=$3::jsonb, finished_at=now()
      WHERE cashier_id=$1 AND operation_id=$2`, [...operation.ids, JSON.stringify(response)]);
  return response;
}

async function status(req, res) {
  const row = await lookup(db, identity(req.user, req.params.key), req.user.storeId);
  res.set('Cache-Control', 'no-store').json({ kind: row.kind, result: result(row) });
}

async function transact(req, kind, work) {
  return db.withTransaction(async client => {
    const operation = await claim(client, req, kind);
    if (operation.replay !== undefined) return operation.replay;
    return finish(client, operation, await work(client));
  });
}

module.exports = { claim, finish, status, transact };
