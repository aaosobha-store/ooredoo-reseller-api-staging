'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit, auditWithin } = require('../utils/audit');
const { sanitizeFormulaText } = require('../utils/validators');
const inv = require('../services/inventoryService');
const M = require('../utils/inventoryMath');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_PAYMENT_METHODS = ['cash', 'bank_transfer', 'check', 'mobile', 'other'];
const PAYABLE_PURCHASE_STATUSES = ['ordered', 'partially_received', 'received'];

let supplierPaymentsHasIdemCol = null;
const checkSupplierPaymentsIdemCol = async (client) => {
  if (supplierPaymentsHasIdemCol !== null) return supplierPaymentsHasIdemCol;
  try {
    const { rows } = await client.query(
      `SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'supplier_payments'
          AND column_name = 'idempotency_key'
        LIMIT 1`
    );
    supplierPaymentsHasIdemCol = Boolean(rows[0]);
  } catch {
    supplierPaymentsHasIdemCol = false;
  }
  return supplierPaymentsHasIdemCol;
};

const safeSupplierStr = (val, field, maxLen, opts = {}) => {
  const raw = inv.str(val, field, maxLen, opts);
  if (raw === null) return null;
  const cleaned = sanitizeFormulaText(raw);
  if (!cleaned) {
    if (opts.optional !== false) return null;
    throw AppError.badRequest(`${field} must contain valid non-formula characters.`, 'VALIDATION_ERROR');
  }
  return cleaned;
};

const parseSupplier = (b, { partial = false } = {}) => {
  if (!b || typeof b !== 'object' || Array.isArray(b)) {
    throw AppError.badRequest('Request body must be a JSON object.', 'VALIDATION_ERROR');
  }
  const out = {};
  const set = (k, v) => {
    if (!partial || Object.hasOwn(b, k) && b[k] !== undefined) out[k] = v;
  };
  set('name', safeSupplierStr(b.name, 'name', 150, { optional: partial }));
  set('phone', inv.str(b.phone, 'phone', 30));
  set('email', inv.str(b.email, 'email', 150));
  set('address', safeSupplierStr(b.address, 'address', 500));
  set('tax_id', safeSupplierStr(b.tax_id, 'tax_id', 50));
  set('payment_terms', safeSupplierStr(b.payment_terms, 'payment_terms', 100));
  if (b.is_active !== undefined) {
    if (typeof b.is_active !== 'boolean') {
      throw AppError.badRequest('is_active must be a boolean.', 'VALIDATION_ERROR');
    }
    out.is_active = b.is_active;
  }
  if (out.email && !EMAIL_RE.test(out.email)) {
    throw AppError.badRequest('email is not valid.', 'VALIDATION_ERROR');
  }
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
  const row = await inv.tx(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO suppliers (name, phone, email, address, tax_id, payment_terms) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [d.name, d.phone, d.email, d.address, d.tax_id, d.payment_terms]
    );
    await auditWithin(c, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'suppliers',
      recordId: rows[0].id,
      newValues: rows[0],
      ip: req.clientIp,
    });
    return rows[0];
  });
  sendCreated(res, row, 'Supplier created.');
});

const update = asyncHandler(async (req, res) => {
  const id = inv.int(req.params.id, 'id');
  const d = parseSupplier(req.body || {}, { partial: true });
  const keys = Object.keys(d);
  if (!keys.length) throw AppError.badRequest('Nothing to update.', 'VALIDATION_ERROR');
  const row = await inv.tx(async (c) => {
    const { rows } = await c.query(
      `UPDATE suppliers SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
      [id, ...keys.map((k) => d[k])]
    );
    if (!rows[0]) throw AppError.notFound('Supplier not found.');
    await auditWithin(c, {
      userId: req.user.id,
      action: 'UPDATE',
      table: 'suppliers',
      recordId: id,
      newValues: d,
      ip: req.clientIp,
    });
    return rows[0];
  });
  sendSuccess(res, row, 200, 'Supplier updated.');
});

// ── product ↔ supplier links ─────────────────────────────────────────────────
const listProducts = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT ps.*, p.name AS product_name, p.sku FROM product_suppliers ps JOIN products p ON p.id = ps.product_id
      WHERE ps.supplier_id = $1 ORDER BY p.name`,
    [inv.int(req.params.id, 'id')]
  );
  sendSuccess(res, rows);
});

// PUT /suppliers/:id/products/:productId  (upsert; a QUOTATION is stored separately from real purchases)
const upsertProductLink = asyncHandler(async (req, res) => {
  const supplierId = inv.int(req.params.id, 'id');
  const productId = inv.int(req.params.productId, 'productId');
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const quote =
    b.last_quoted_price === undefined || b.last_quoted_price === null || b.last_quoted_price === ''
      ? null
      : M.centsToStr(M.toCents(b.last_quoted_price, 'last_quoted_price'));

  const row = await inv.tx(async (c) => {
    if (!(await c.query('SELECT 1 FROM suppliers WHERE id=$1', [supplierId])).rows[0]) {
      throw AppError.notFound('Supplier not found.');
    }
    if (!(await c.query('SELECT 1 FROM products WHERE id=$1', [productId])).rows[0]) {
      throw AppError.notFound('Product not found.');
    }
    if (b.is_preferred === true) {
      await c.query('UPDATE product_suppliers SET is_preferred = false WHERE product_id = $1 AND supplier_id <> $2', [
        productId,
        supplierId,
      ]);
    }
    const { rows } = await c.query(
      `INSERT INTO product_suppliers (product_id, supplier_id, supplier_product_code, last_quoted_price, quoted_at, minimum_order_qty, lead_time_days, is_preferred)
       VALUES ($1,$2,$3,$4,CASE WHEN $4::numeric IS NULL THEN NULL ELSE NOW() END,$5,$6,$7)
       ON CONFLICT (product_id, supplier_id) DO UPDATE SET
         supplier_product_code = EXCLUDED.supplier_product_code,
         last_quoted_price = EXCLUDED.last_quoted_price,
         quoted_at = CASE WHEN EXCLUDED.last_quoted_price IS DISTINCT FROM product_suppliers.last_quoted_price THEN NOW() ELSE product_suppliers.quoted_at END,
         minimum_order_qty = EXCLUDED.minimum_order_qty, lead_time_days = EXCLUDED.lead_time_days, is_preferred = EXCLUDED.is_preferred
       RETURNING *`,
      [
        productId,
        supplierId,
        safeSupplierStr(b.supplier_product_code, 'supplier_product_code', 100),
        quote,
        inv.int(b.minimum_order_qty ?? 1, 'minimum_order_qty'),
        b.lead_time_days === undefined || b.lead_time_days === null || b.lead_time_days === ''
          ? null
          : inv.int(b.lead_time_days, 'lead_time_days', { min: 0, max: 3650 }),
        b.is_preferred === true,
      ]
    );
    await auditWithin(c, {
      userId: req.user.id,
      action: 'UPDATE',
      table: 'product_suppliers',
      recordId: rows[0].id || productId,
      newValues: rows[0],
      ip: req.clientIp,
    });
    return rows[0];
  });
  sendSuccess(res, row, 200, 'Supplier link saved.');
});

const removeProductLink = asyncHandler(async (req, res) => {
  const supplierId = inv.int(req.params.id, 'id');
  const productId = inv.int(req.params.productId, 'productId');
  const { rows } = await db.query(
    'DELETE FROM product_suppliers WHERE supplier_id = $1 AND product_id = $2 RETURNING *',
    [supplierId, productId]
  );
  if (!rows[0]) throw AppError.notFound('Link not found.');

  audit({
    userId: req.user.id,
    action: 'DELETE',
    table: 'product_suppliers',
    recordId: rows[0].id || productId,
    oldValues: rows[0],
    description: `Removed supplier #${supplierId} link for product #${productId}`,
    ip: req.clientIp,
  });

  sendSuccess(res, null, 200, 'Link removed. Past purchases are unaffected.');
});

// ── payments ─────────────────────────────────────────────────────────────────
const listPayments = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    'SELECT * FROM supplier_payments WHERE supplier_id = $1 ORDER BY paid_at DESC, id DESC LIMIT 200',
    [inv.int(req.params.id, 'id')]
  );
  sendSuccess(res, rows);
});

const addPayment = asyncHandler(async (req, res) => {
  const supplierId = inv.int(req.params.id, 'id');
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

  const amountC = M.toCents(b.amount, 'amount');
  if (amountC <= 0) throw AppError.badRequest('amount must be greater than zero.', 'VALIDATION_ERROR');

  const purchaseId =
    b.purchase_id !== undefined && b.purchase_id !== null && b.purchase_id !== ''
      ? inv.int(b.purchase_id, 'purchase_id')
      : null;

  let method = 'cash';
  if (b.method !== undefined && b.method !== null && b.method !== '') {
    if (typeof b.method !== 'string' || !ALLOWED_PAYMENT_METHODS.includes(b.method)) {
      throw AppError.badRequest(
        `method must be one of: ${ALLOWED_PAYMENT_METHODS.join(', ')}.`,
        'VALIDATION_ERROR'
      );
    }
    method = b.method;
  }

  let idemKey = null;
  if (b.idempotency_key !== undefined && b.idempotency_key !== null && b.idempotency_key !== '') {
    if (typeof b.idempotency_key !== 'string') {
      throw AppError.badRequest('idempotency_key must be a string.', 'VALIDATION_ERROR');
    }
    idemKey = inv.str(b.idempotency_key, 'idempotency_key', 100, { optional: false, min: 1 });
  }

  const paidAt = inv.dateStr(b.paid_at, 'paid_at');
  const reference = safeSupplierStr(b.reference, 'reference', 100);
  const notes = safeSupplierStr(b.notes, 'notes', 500);

  const { payment, duplicate } = await inv.tx(async (c) => {
    const hasIdemCol = await checkSupplierPaymentsIdemCol(c);

    if (idemKey) {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`supplier_payment:${idemKey}`]);

      if (hasIdemCol) {
        const { rows: dupCol } = await c.query(
          'SELECT * FROM supplier_payments WHERE idempotency_key = $1 LIMIT 1',
          [idemKey]
        );
        if (dupCol[0]) {
          if (dupCol[0].supplier_id !== supplierId) {
            throw AppError.conflict('This idempotency_key was already used for another supplier.', 'DUPLICATE_REQUEST');
          }
          return { payment: dupCol[0], duplicate: true };
        }
      }

      const { rows: dupAudit } = await c.query(
        `SELECT record_id
           FROM audit_logs
          WHERE table_name = 'supplier_payments'
            AND action = 'INSERT'
            AND new_values->>'idempotency_key' = $1
          ORDER BY id DESC
          LIMIT 1`,
        [idemKey]
      );
      if (dupAudit[0]?.record_id) {
        const { rows: exRows } = await c.query('SELECT * FROM supplier_payments WHERE id = $1', [
          dupAudit[0].record_id,
        ]);
        if (exRows[0]) {
          if (exRows[0].supplier_id !== supplierId) {
            throw AppError.conflict('This idempotency_key was already used for another supplier.', 'DUPLICATE_REQUEST');
          }
          return { payment: exRows[0], duplicate: true };
        }
      }
    }

    // MD-12: Verify supplier exists and is active (FOR UPDATE)
    const { rows: supRows } = await c.query('SELECT id, is_active FROM suppliers WHERE id = $1 FOR UPDATE', [
      supplierId,
    ]);
    if (!supRows[0]) throw AppError.notFound('Supplier not found.');
    if (!supRows[0].is_active) {
      throw AppError.badRequest('Supplier is inactive; cannot record payment.', 'SUPPLIER_INACTIVE');
    }

    if (purchaseId) {
      const { rows } = await c.query(
        'SELECT supplier_id, grand_total, status FROM purchases WHERE id = $1 FOR UPDATE',
        [purchaseId]
      );
      if (!rows[0] || rows[0].supplier_id !== supplierId) {
        throw AppError.badRequest('Purchase not found for this supplier.', 'VALIDATION_ERROR');
      }
      if (!PAYABLE_PURCHASE_STATUSES.includes(rows[0].status)) {
        throw AppError.conflict(
          `Cannot record payment against a "${rows[0].status}" purchase order.`,
          'INVALID_PURCHASE_STATUS'
        );
      }

      const { rows: paid } = await c.query(
        'SELECT COALESCE(SUM(amount), 0) AS p FROM supplier_payments WHERE purchase_id = $1',
        [purchaseId]
      );
      const { rows: cred } = await c.query(
        'SELECT COALESCE(SUM(credit_total), 0) AS cr FROM supplier_returns WHERE purchase_id = $1',
        [purchaseId]
      );
      const grandTotalC = M.toCents(rows[0].grand_total, 'grand_total');
      const alreadyPaidC = M.toCents(paid[0].p, 'paid');
      const creditedC = M.toCents(cred[0].cr, 'credit_total');
      const dueC = Math.max(0, grandTotalC - alreadyPaidC - creditedC);

      if (amountC > dueC) {
        throw AppError.unprocessable('Payment exceeds the amount due on this purchase.', 'OVERPAYMENT');
      }
    }

    let inserted;
    if (hasIdemCol) {
      ({ rows: inserted } = await c.query(
        `INSERT INTO supplier_payments
           (supplier_id, purchase_id, amount, paid_at, method, reference, notes, created_by, idempotency_key)
         VALUES ($1,$2,$3,COALESCE($4::date, CURRENT_DATE),$5,$6,$7,$8,$9)
         RETURNING *`,
        [supplierId, purchaseId, M.centsToStr(amountC), paidAt, method, reference, notes, req.user.id, idemKey]
      ));
    } else {
      ({ rows: inserted } = await c.query(
        `INSERT INTO supplier_payments
           (supplier_id, purchase_id, amount, paid_at, method, reference, notes, created_by)
         VALUES ($1,$2,$3,COALESCE($4::date, CURRENT_DATE),$5,$6,$7,$8)
         RETURNING *`,
        [supplierId, purchaseId, M.centsToStr(amountC), paidAt, method, reference, notes, req.user.id]
      ));
    }

    await auditWithin(c, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'supplier_payments',
      recordId: inserted[0].id,
      newValues: {
        ...inserted[0],
        ...(idemKey ? { idempotency_key: idemKey } : {}),
      },
      ip: req.clientIp,
    });

    return { payment: inserted[0], duplicate: false };
  });

  if (duplicate) {
    return sendSuccess(res, payment, 200, 'Payment already recorded (retry ignored).');
  }
  sendCreated(res, payment, 'Payment recorded.');
});

module.exports = {
  list,
  get,
  create,
  update,
  listProducts,
  upsertProductLink,
  removeProductLink,
  listPayments,
  addPayment,
};
