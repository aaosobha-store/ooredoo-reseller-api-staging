const operations = require('../services/operations');
'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const inv = require('../services/inventoryService');
const M = require('../utils/inventoryMath');

const parseSupplier = (b, { partial = false } = {}) => {
  const out = {};
  const set = (k, v) => { if (!partial || b[k] !== undefined) out[k] = v; };
  set('name', inv.str(b.name, 'name', 150, { optional: partial }));
  set('phone', inv.str(b.phone, 'phone', 30));
  set('email', inv.str(b.email, 'email', 150));
  set('address', inv.str(b.address, 'address', 500));
  set('tax_id', inv.str(b.tax_id, 'tax_id', 50));
  set('payment_terms', inv.str(b.payment_terms, 'payment_terms', 100));
  if (b.is_active !== undefined) out.is_active = b.is_active === true;
  if (out.email && !/^\S+@\S+\.\S+$/.test(out.email)) throw AppError.badRequest('email is not valid.', 'VALIDATION_ERROR');
  return out;
};

const SELECT = `SELECT s.*, COALESCE(b.invoiced_total,0) AS invoiced_total, COALESCE(b.paid_total,0) AS paid_total,
                       COALESCE(b.credit_total,0) AS credit_total, COALESCE(b.balance_due,0) AS balance_due
                  FROM suppliers s LEFT JOIN v_supplier_balances b ON b.supplier_id = s.id`;

const list = asyncHandler(async (req, res) => {
  const { rows } = await db.query(`${SELECT} ${req.query.active === 'true' ? 'WHERE s.is_active' : ''} ORDER BY s.name`);
  sendSuccess(res, rows);
});

const get = asyncHandler(async (req, res) => {
  const { rows } = await db.query(`${SELECT} WHERE s.id = $1`, [inv.int(req.params.id, 'id')]);
  if (!rows[0]) throw AppError.notFound('Supplier not found.');
  sendSuccess(res, rows[0]);
});

const create = asyncHandler(async (req, res) => {
  const d = parseSupplier(req.body || {});
  const row = await inv.tx(async (c) => (await c.query(
    `INSERT INTO suppliers (name, phone, email, address, tax_id, payment_terms) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [d.name, d.phone, d.email, d.address, d.tax_id, d.payment_terms])).rows[0]);
  audit({ userId: req.user.id, action: 'INSERT', table: 'suppliers', recordId: row.id, newValues: row, ip: req.clientIp });
  sendCreated(res, row, 'Supplier created.');
});

const update = asyncHandler(async (req, res) => {
  const id = inv.int(req.params.id, 'id');
  const d = parseSupplier(req.body || {}, { partial: true });
  const keys = Object.keys(d);
  if (!keys.length) throw AppError.badRequest('Nothing to update.', 'VALIDATION_ERROR');
  const row = await inv.tx(async (c) => (await c.query(
    `UPDATE suppliers SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`, [id, ...keys.map((k) => d[k])])).rows[0]);
  if (!row) throw AppError.notFound('Supplier not found.');
  audit({ userId: req.user.id, action: 'UPDATE', table: 'suppliers', recordId: id, newValues: d, ip: req.clientIp });
  sendSuccess(res, row, 200, 'Supplier updated.');
});

// ── product ↔ supplier links ─────────────────────────────────────────────────
const listProducts = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT ps.*, p.name AS product_name, p.sku FROM product_suppliers ps JOIN products p ON p.id = ps.product_id
      WHERE ps.supplier_id = $1 ORDER BY p.name`, [inv.int(req.params.id, 'id')]);
  sendSuccess(res, rows);
});

// PUT /suppliers/:id/products/:productId  (upsert; a QUOTATION is stored separately from real purchases)
const upsertProductLink = asyncHandler(async (req, res) => {
  const supplierId = inv.int(req.params.id, 'id');
  const productId = inv.int(req.params.productId, 'productId');
  const b = req.body || {};
  const quote = b.last_quoted_price === undefined || b.last_quoted_price === null || b.last_quoted_price === '' ? null : M.centsToStr(M.toCents(b.last_quoted_price, 'last_quoted_price'));
  const row = await inv.tx(async (c) => {
    if (!(await c.query('SELECT 1 FROM suppliers WHERE id=$1', [supplierId])).rows[0]) throw AppError.notFound('Supplier not found.');
    if (!(await c.query('SELECT 1 FROM products WHERE id=$1', [productId])).rows[0]) throw AppError.notFound('Product not found.');
    if (b.is_preferred === true) await c.query('UPDATE product_suppliers SET is_preferred = false WHERE product_id = $1 AND supplier_id <> $2', [productId, supplierId]);
    return (await c.query(
      `INSERT INTO product_suppliers (product_id, supplier_id, supplier_product_code, last_quoted_price, quoted_at, minimum_order_qty, lead_time_days, is_preferred)
       VALUES ($1,$2,$3,$4,CASE WHEN $4::numeric IS NULL THEN NULL ELSE NOW() END,$5,$6,$7)
       ON CONFLICT (product_id, supplier_id) DO UPDATE SET
         supplier_product_code = EXCLUDED.supplier_product_code,
         last_quoted_price = EXCLUDED.last_quoted_price,
         quoted_at = CASE WHEN EXCLUDED.last_quoted_price IS DISTINCT FROM product_suppliers.last_quoted_price THEN NOW() ELSE product_suppliers.quoted_at END,
         minimum_order_qty = EXCLUDED.minimum_order_qty, lead_time_days = EXCLUDED.lead_time_days, is_preferred = EXCLUDED.is_preferred
       RETURNING *`,
      [productId, supplierId, inv.str(b.supplier_product_code, 'supplier_product_code', 100), quote,
        inv.int(b.minimum_order_qty ?? 1, 'minimum_order_qty'), b.lead_time_days === undefined || b.lead_time_days === null || b.lead_time_days === '' ? null : inv.int(b.lead_time_days, 'lead_time_days', { min: 0, max: 3650 }),
        b.is_preferred === true])).rows[0];
  });
  audit({ userId: req.user.id, action: 'UPDATE', table: 'product_suppliers', recordId: row.id, newValues: row, ip: req.clientIp });
  sendSuccess(res, row, 200, 'Supplier link saved.');
});

const removeProductLink = asyncHandler(async (req, res) => {
  const { rowCount } = await db.query('DELETE FROM product_suppliers WHERE supplier_id = $1 AND product_id = $2',
    [inv.int(req.params.id, 'id'), inv.int(req.params.productId, 'productId')]);
  if (!rowCount) throw AppError.notFound('Link not found.');
  sendSuccess(res, null, 200, 'Link removed. Past purchases are unaffected.');
});

// ── payments ─────────────────────────────────────────────────────────────────
const listPayments = asyncHandler(async (req, res) => {
  const { rows } = await db.query('SELECT * FROM supplier_payments WHERE supplier_id = $1 ORDER BY paid_at DESC, id DESC LIMIT 200', [inv.int(req.params.id, 'id')]);
  sendSuccess(res, rows);
});

const addPayment = asyncHandler(async (req, res) => {
  const supplierId = inv.int(req.params.id, 'id');
  const b = req.body || {};
  const amountC = M.toCents(b.amount, 'amount');
  if (amountC <= 0) throw AppError.badRequest('amount must be greater than zero.', 'VALIDATION_ERROR');
  const purchaseId = b.purchase_id ? inv.int(b.purchase_id, 'purchase_id') : null;
  const method = ['cash', 'bank', 'cheque', 'other'].includes(b.method) ? b.method : 'cash';
  const row = await operations.transact(req, 'supplier-payment', async (c) => {
    if (purchaseId) {
      const { rows } = await c.query('SELECT supplier_id, grand_total, status FROM purchases WHERE id = $1 FOR UPDATE', [purchaseId]);
      if (!rows[0] || rows[0].supplier_id !== supplierId) throw AppError.badRequest('Purchase not found for this supplier.', 'VALIDATION_ERROR');
      const { rows: paid } = await c.query('SELECT COALESCE(SUM(amount),0) AS p FROM supplier_payments WHERE purchase_id = $1', [purchaseId]);
      if (M.toCents(paid[0].p) + amountC > M.toCents(rows[0].grand_total)) throw AppError.unprocessable('Payment exceeds the amount due on this purchase.', 'OVERPAYMENT');
    }
    return (await c.query(
      `INSERT INTO supplier_payments (supplier_id, purchase_id, amount, paid_at, method, reference, notes, created_by)
       VALUES ($1,$2,$3,COALESCE($4::date, CURRENT_DATE),$5,$6,$7,$8) RETURNING *`,
      [supplierId, purchaseId, M.centsToStr(amountC), inv.dateStr(b.paid_at, 'paid_at'), method, inv.str(b.reference, 'reference', 100), inv.str(b.notes, 'notes', 500), req.user.id])).rows[0];
  });
  audit({ userId: req.user.id, action: 'INSERT', table: 'supplier_payments', recordId: row.id, newValues: row, ip: req.clientIp });
  sendCreated(res, row, 'Payment recorded.');
});

module.exports = { list, get, create, update, listProducts, upsertProductLink, removeProductLink, listPayments, addPayment };
