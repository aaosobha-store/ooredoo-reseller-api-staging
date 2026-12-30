'use strict';
const db = require('../config/db');
const AppError = require('../utils/AppError');
const { validateAmount } = require('../utils/validators');

async function record(user, sessionId, id, transaction, operationKey = null, response = null) {
  const amount = validateAmount(transaction.amount, { min: 0.01 });
  await db.withTransaction(async client => {
  await client.query(`INSERT INTO pending_recharges(id,store_id,cashier_id,session_id,amount,target_number,provider_reference,service_code)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO NOTHING`,
  [id,user.storeId,user.id,sessionId,amount,transaction.targetNumber,transaction.operationId,transaction.serviceCode]);
  // The confirmation and its replay receipt commit together, so recovery does
  // not leave a confirmed recharge blocked behind an unfinished provider key.
  if (operationKey && response) {
    const saved = await client.query(`UPDATE pos_operations SET finished_at=now(),response=$4::jsonb
      WHERE cashier_id=$1 AND operation_id=$2 AND store_id=$3 AND kind='ussd'`,
    [user.id,operationKey,user.storeId,JSON.stringify(response)]);
    if (!saved.rowCount) throw AppError.conflict('Provider operation not found.', 'OPERATION_MISSING');
  }
  });
  return id;
}

async function consume(client, req, session, items) {
  for (const item of items) {
    if (!item.pending_recharge_id) continue;
    if (typeof item.pending_recharge_id !== 'string' || !/^[a-f\d-]{36}$/i.test(item.pending_recharge_id)) {
      throw AppError.badRequest('Invalid recharge reference.');
    }
    const { rows: [row] } = await client.query(`SELECT * FROM pending_recharges WHERE id=$1
      AND store_id=$2 AND cashier_id=$3 AND session_id=$4 FOR UPDATE`,
    [item.pending_recharge_id,session.store_id,req.user.id,session.id]);
    if (!row) throw AppError.notFound('Recharge not found in your shift.');
    if (row.recorded_at) throw AppError.conflict('Recharge is already recorded.', 'RECHARGE_RECORDED');
    if (item.type !== 'storm' || validateAmount(item.amount) !== Number(row.amount)) {
      throw AppError.badRequest('The sale must match the confirmed recharge amount.', 'RECHARGE_MISMATCH');
    }
    await client.query('UPDATE pending_recharges SET recorded_at=now(),checkout_operation_id=$2 WHERE id=$1',
      [row.id,req.get('Idempotency-Key')]);
  }
}

async function list(req, res) {
  const { rows } = await db.query(`SELECT id,store_id,cashier_id,session_id,amount,target_number,service_code,confirmed_at
    FROM pending_recharges WHERE recorded_at IS NULL
      AND ($1::int IS NULL OR store_id=$1) AND ($2 OR cashier_id=$3)
    ORDER BY confirmed_at LIMIT 200`, [req.user.storeId,req.user.role==='admin',req.user.id]);
  res.set('Cache-Control','no-store').json({success:true,data:rows});
}

async function assertSettled(client, sessionId) {
  const { rows: [row] } = await client.query(`SELECT
    EXISTS(SELECT 1 FROM pending_recharges WHERE session_id=$1 AND recorded_at IS NULL) OR
    EXISTS(SELECT 1 FROM pos_operations WHERE session_id=$1 AND kind='ussd' AND finished_at IS NULL) AS pending`, [sessionId]);
  if (row.pending) throw AppError.conflict('Record pending recharges or resolve the provider operation before closing this shift.', 'PENDING_RECHARGES');
}
module.exports = { record, consume, list, assertSettled };
