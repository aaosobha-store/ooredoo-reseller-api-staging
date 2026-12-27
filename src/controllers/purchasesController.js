'use strict';

const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const inv = require('../services/inventoryService');
const q = require('../services/inventoryQueries');
const db = require('../config/db');
const AppError = require('../utils/AppError');
const { boundStore } = require('../utils/storeDocuments');

const list = asyncHandler(async (req, res) => sendSuccess(res, await q.listPurchases(boundStore(req, req.query))));

const options = asyncHandler(async (_req, res) => {
  const { rows } = await db.query('SELECT id,name FROM suppliers WHERE is_active ORDER BY name,id');
  sendSuccess(res, rows);
});

const get = asyncHandler(async (req, res) => sendSuccess(res, await inv.getPurchase(db, inv.int(req.params.id, 'id'))));

const create = asyncHandler(async (req, res) => {
  const body = boundStore(req, req.body);
  if (!body.store_id) throw AppError.badRequest('Select a receiving store.', 'STORE_REQUIRED');
  const { purchase, duplicate } = await inv.tx((c) => inv.createPurchase(c, req.user.id, body));
  if (!duplicate) audit({ userId: req.user.id, action: 'INSERT', table: 'purchases', recordId: purchase.id, newValues: { number: purchase.purchase_number, grand_total: purchase.grand_total }, ip: req.clientIp });
  (duplicate ? sendSuccess : sendCreated)(res, purchase, ...(duplicate ? [200, 'Already created.'] : ['Purchase created.']));
});

const update = asyncHandler(async (req, res) => {
  const id = inv.int(req.params.id, 'id');
  const p = await inv.tx((c) => inv.updateDraftPurchase(c, id, boundStore(req, req.body)));
  audit({ userId: req.user.id, action: 'UPDATE', table: 'purchases', recordId: id, description: 'draft edited', ip: req.clientIp });
  sendSuccess(res, p, 200, 'Draft updated.');
});

const confirm = asyncHandler(async (req, res) => {
  const id = inv.int(req.params.id, 'id');
  const p = await inv.tx((c) => inv.confirmPurchase(c, id));
  audit({ userId: req.user.id, action: 'UPDATE', table: 'purchases', recordId: id, description: 'purchase confirmed (ordered)', ip: req.clientIp });
  sendSuccess(res, p, 200, 'Purchase confirmed. No stock moved yet.');
});

const cancel = asyncHandler(async (req, res) => {
  const id = inv.int(req.params.id, 'id');
  const p = await inv.tx((c) => inv.cancelPurchase(c, req.user.id, id, req.body && req.body.reason));
  audit({ userId: req.user.id, action: 'VOID', table: 'purchases', recordId: id, description: p.cancel_reason, ip: req.clientIp });
  sendSuccess(res, p, 200, 'Purchase cancelled.');
});

const receive = asyncHandler(async (req, res) => {
  const id = inv.int(req.params.id, 'id');
  const { receipt, duplicate } = await inv.tx((c) => inv.receivePurchase(c, req.user.id, id, boundStore(req, req.body)));
  if (!duplicate) audit({ userId: req.user.id, action: 'INSERT', table: 'goods_receipts', recordId: receipt.id, newValues: { purchase_id: id, number: receipt.receipt_number }, ip: req.clientIp });
  sendSuccess(res, receipt, duplicate ? 200 : 201, duplicate ? 'Receipt already recorded (retry ignored).' : 'Goods received.');
});

module.exports = { list, get, create, update, confirm, cancel, receive, options };
