'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// Inventory service — every function here takes a `client` that is ALREADY inside a
// transaction (callers use `tx(...)` below / db.withTransaction). Nothing here commits.
//
// Source of truth: stock_movements (append-only ledger).
//   - A DB trigger turns each movement into stock_balances (CHECK quantity >= 0, row-locked)
//     and keeps products.stock_quantity as a cache.
//   - Serialized devices: one product_serials row per physical unit + ONE movement (qty 1) per
//     in/out, so a device is never counted both as a record and as an extra quantity.
//
// COSTING POLICY (also stored in app_settings 'inventory'):
//   - Quantity-based products: WEIGHTED AVERAGE of landed cost (products.avg_cost). Receipts
//     (and restocks) update it; outgoing quantities leave at the current average and do not change it.
//   - Serialized devices: SPECIFIC COST — each device keeps the landed cost of its purchase line
//     (product_serials.unit_cost); that exact cost is the COGS when it is sold.
//   - COGS is frozen on the sale row (session_accessory_sales.unit_cost_snapshot).
// ─────────────────────────────────────────────────────────────────────────────

const db = require('../config/db');
const AppError = require('../utils/AppError');
const M = require('../utils/inventoryMath');
const { parseDateOnly } = require('../utils/validators');
const { rebuildSessionCollection } = require('../utils/registerLedger');

const IN_TYPES = new Set(['opening_balance', 'purchase_receipt', 'sale_reversal', 'customer_return', 'transfer_in', 'adjustment_in']);

// ── error mapping ────────────────────────────────────────────────────────────
function mapPgError(err) {
  if (err instanceof AppError || !err) return err;
  const c = err.constraint || '';
  if (err.code === '23505') {
    if (c === 'serial_identifiers_pkey') return AppError.conflict('A device with this IMEI / serial number is already registered.', 'DUPLICATE_IDENTIFIER');
    if (c === 'uq_acc_sales_serial_active') return AppError.conflict('This device is already on a sale.', 'SERIAL_ALREADY_SOLD');
    if (c === 'uq_purchases_supplier_invoice') return AppError.conflict('This supplier invoice number is already recorded for this supplier.', 'DUPLICATE_INVOICE');
    if (c === 'uq_products_sku') return AppError.conflict('This SKU is already used by another product.', 'DUPLICATE_SKU');
    if (c === 'uq_suppliers_name' || c === 'uq_suppliers_tax_id') return AppError.conflict('A supplier with this name / tax id already exists.', 'DUPLICATE_SUPPLIER');
    if (c === 'uq_brands_name') return AppError.conflict('A brand with this name already exists.', 'DUPLICATE_BRAND');
    if (c === 'uq_customer_returns_sale') return AppError.conflict('A return was already registered for this sale.', 'ALREADY_RETURNED');
    if (c === 'stock_movements_idem_uq' || c.startsWith('uq_') && c.endsWith('_idempotency')) {
      return AppError.conflict('This request is already being processed or was already applied. Retry to get the stored result.', 'DUPLICATE_REQUEST');
    }
    return AppError.conflict('Duplicate record.', 'DUPLICATE');
  }
  if (err.code === '23514' && (c === 'stock_balances_nonneg' || c === 'products_stock_quantity_nonneg')) {
    return AppError.unprocessable('Insufficient stock for this operation.', 'INSUFFICIENT_STOCK');
  }
  if (err.code === '23503') return AppError.badRequest('A referenced record does not exist or is still in use.', 'REFERENCE_ERROR');
  if (err.code === '23514') return AppError.badRequest(`A database rule was violated (${c || 'check'}).`, 'VALIDATION_ERROR');
  if (err.code === '23000') return AppError.conflict('Ledger entries cannot be edited or deleted; post a reversal or adjustment instead.', 'LEDGER_IMMUTABLE');
  return err;
}

/** Runs fn(client) in a transaction and translates database constraint errors to API errors. */
const tx = (fn) => db.withTransaction(fn).catch((e) => { throw mapPgError(e); });

// ── small validators (self-contained so this module has no hidden dependencies) ─
const int = (v, field, { min = 1, max = 2_147_483_647, optional = false } = {}) => {
  if (v === undefined || v === null || v === '') {
    if (optional) return null;
    throw AppError.badRequest(`${field} is required.`, 'VALIDATION_ERROR');
  }
  const s = String(v).trim();
  const n = Number(s);
  if (!/^-?\d+$/.test(s) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw AppError.badRequest(`${field} must be a whole number between ${min} and ${max}.`, 'VALIDATION_ERROR');
  }
  return n;
};
const str = (v, field, max, { optional = true, min = 0 } = {}) => {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) {
    if (optional) return null;
    throw AppError.badRequest(`${field} is required.`, 'VALIDATION_ERROR');
  }
  if (typeof v !== 'string' && typeof v !== 'number') {
    throw AppError.badRequest(`${field} must be a string.`, 'VALIDATION_ERROR');
  }
  const s = String(v).trim();
  if (!s) {
    if (optional) return null;
    throw AppError.badRequest(`${field} is required.`, 'VALIDATION_ERROR');
  }
  if (s.length > max || s.length < min) throw AppError.badRequest(`${field} must be ${min}-${max} characters.`, 'VALIDATION_ERROR');
  return s;
};
const dateStr = (v, field) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') {
    throw AppError.badRequest(`${field} must be a date in YYYY-MM-DD format.`, 'VALIDATION_ERROR');
  }
  return parseDateOnly(v.trim(), field);
};
const requireKey = (body) => {
  const k = str(body && body.idempotency_key, 'idempotency_key', 100, { optional: false, min: 8 });
  return k;
};
const asArray = (v, field, { min = 1, max = 500 } = {}) => {
  if (!Array.isArray(v) || v.length < min || v.length > max) {
    throw AppError.badRequest(`${field} must be a list of ${min === max ? `exactly ${min}` : `${min}-${max}`} entries.`, 'VALIDATION_ERROR');
  }
  return v;
};

// ── settings / lookups ───────────────────────────────────────────────────────
async function getSettings(client) {
  const { rows } = await client.query(`SELECT value FROM app_settings WHERE key = 'inventory'`);
  return rows[0]?.value || { default_store_id: null, costing_method: 'weighted_average', serialized_costing: 'specific_unit_cost' };
}

async function getDefaultStoreId(client) {
  const s = await getSettings(client);
  if (s.default_store_id) return Number(s.default_store_id);
  const { rows } = await client.query('SELECT id FROM stores WHERE is_active ORDER BY id LIMIT 1');
  if (!rows[0]) throw AppError.unprocessable('No active store exists; create a store first.', 'NO_STORE');
  return rows[0].id;
}

async function resolveStoreId(client, value, field = 'store_id') {
  const id = value === undefined || value === null || value === '' ? await getDefaultStoreId(client) : int(value, field);
  const { rows } = await client.query('SELECT id FROM stores WHERE id = $1 AND is_active', [id]);
  if (!rows[0]) throw AppError.notFound(`${field}: store not found or inactive.`);
  return id;
}

/** Locks products in ASCENDING id order (consistent order => no deadlocks) and returns them by id. */
async function lockProducts(client, ids) {
  const uniq = [...new Set(ids)].sort((a, b) => a - b);
  const { rows } = await client.query(
    `SELECT id, sku, name, price, real_price, track_serial, is_active, avg_cost, stock_quantity,
            warranty_duration_months, tax_rate, last_purchase_price
       FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [uniq]);
  const map = new Map(rows.map((r) => [r.id, r]));
  for (const id of uniq) if (!map.has(id)) throw AppError.notFound(`Product ${id} not found.`);
  return map;
}

async function balanceAt(client, productId, storeId, { lock = false } = {}) {
  const { rows } = await client.query(
    `SELECT quantity FROM stock_balances WHERE product_id = $1 AND store_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [productId, storeId]);
  return rows[0] ? rows[0].quantity : 0;
}

async function assertAvailable(client, product, storeId, qty) {
  const have = await balanceAt(client, product.id, storeId, { lock: true });
  if (have < qty) {
    throw AppError.unprocessable(
      `Insufficient stock for "${product.name}": ${have} available in this store, ${qty} requested.`, 'INSUFFICIENT_STOCK');
  }
}

// ── the ledger ───────────────────────────────────────────────────────────────
/**
 * Appends ONE movement. Idempotent on `key`: a retry returns the stored movement with duplicate=true
 * and the caller must then skip its side effects.
 */
async function postMovement(client, m) {
  const isIn = IN_TYPES.has(m.type);
  const { rows } = await client.query(
    `INSERT INTO stock_movements
       (product_id, store_id, serial_id, movement_type, quantity_in, quantity_out, unit_cost,
        reference_type, reference_id, reason, created_by, idempotency_key, reverses_movement_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    [m.productId, m.storeId, m.serialId || null, m.type, isIn ? m.qty : 0, isIn ? 0 : m.qty,
      m.unitCostT4 === undefined || m.unitCostT4 === null ? null : M.t4ToStr(m.unitCostT4),
      m.refType, m.refId, m.reason || null, m.userId || null, m.key, m.reversesId || null]);
  if (rows[0]) return { movement: rows[0], duplicate: false };
  const { rows: ex } = await client.query('SELECT * FROM stock_movements WHERE idempotency_key = $1', [m.key]);
  return { movement: ex[0], duplicate: true };
}

/** Weighted-average update for quantity-based products. Call BEFORE posting the inbound movement. */
async function applyInboundCost(client, product, qty, unitCostT4, { lastPurchasePrice } = {}) {
  const newAvg = M.weightedAverageT4(Number(product.stock_quantity) || 0, M.strToT4(product.avg_cost), qty, unitCostT4);
  const newAvgStr = M.t4ToStr(newAvg);
  const newRealStr = M.centsToStr(M.t4ToCents(newAvg));
  await client.query(
    `UPDATE products
        SET avg_cost = $2,
            real_price = CASE WHEN $4::numeric > 0 THEN $4::numeric ELSE real_price END,
            last_purchase_price = COALESCE($3, last_purchase_price)
      WHERE id = $1`,
    [product.id, newAvgStr, lastPurchasePrice || null, newRealStr]
  );
  product.avg_cost = newAvgStr;
  if (newAvg > 0) product.real_price = newRealStr;
  product.stock_quantity = (Number(product.stock_quantity) || 0) + qty;
}

// ── device helpers ───────────────────────────────────────────────────────────
async function findSerialByCode(client, code) {
  const norm = M.normalizeLookupCode(code);
  const { rows } = await client.query('SELECT serial_id FROM serial_identifiers WHERE identifier = $1', [norm]);
  return rows[0] ? rows[0].serial_id : null;
}

async function lockSerial(client, { serialId, serialCode }) {
  let id = serialId ? int(serialId, 'serial_id') : null;
  if (!id && serialCode) id = await findSerialByCode(client, serialCode);
  if (!id) throw AppError.notFound('Device not found for this IMEI / serial number.', 'SERIAL_NOT_FOUND');
  const { rows } = await client.query('SELECT * FROM product_serials WHERE id = $1 FOR UPDATE', [id]);
  if (!rows[0]) throw AppError.notFound('Device not found.', 'SERIAL_NOT_FOUND');
  return rows[0];
}

/** Reads a device WITHOUT locking (used to learn its product id so products can be locked FIRST). */
async function peekSerial(client, { serialId, serialCode }) {
  let id = serialId ? int(serialId, 'serial_id') : null;
  if (!id && serialCode) id = await findSerialByCode(client, serialCode);
  if (!id) throw AppError.notFound('Device not found for this IMEI / serial number.', 'SERIAL_NOT_FOUND');
  const { rows } = await client.query('SELECT id, product_id FROM product_serials WHERE id = $1', [id]);
  if (!rows[0]) throw AppError.notFound('Device not found.', 'SERIAL_NOT_FOUND');
  return rows[0];
}

async function setSerialStatus(client, serial, allowedFrom, to, extraSet = '', extraParams = []) {
  const { rows } = await client.query(
    `UPDATE product_serials SET status = $2 ${extraSet} WHERE id = $1 AND status = ANY($3::text[]) RETURNING *`,
    [serial.id, to, allowedFrom, ...extraParams]);
  if (!rows[0]) {
    throw AppError.conflict(`Device is "${serial.status}"; it must be ${allowedFrom.join(' or ')} for this operation.`, 'SERIAL_STATE_CONFLICT');
  }
  return rows[0];
}

// ═════════════════════════════════════════════════════════════════════════════
// PURCHASES
// ═════════════════════════════════════════════════════════════════════════════
async function parsePurchaseInput(client, body) {
  if (!body || typeof body !== 'object') throw AppError.badRequest('Request body is required.', 'VALIDATION_ERROR');
  const supplierId = int(body.supplier_id, 'supplier_id');
  const { rows: sup } = await client.query('SELECT id, is_active FROM suppliers WHERE id = $1', [supplierId]);
  if (!sup[0]) throw AppError.notFound('Supplier not found.');
  if (!sup[0].is_active) throw AppError.badRequest('Supplier is inactive.', 'SUPPLIER_INACTIVE');

  const storeId = await resolveStoreId(client, body.store_id);
  const rule = body.additional_cost_allocation || 'by_value';
  if (!['by_value', 'by_quantity'].includes(rule)) throw AppError.badRequest('additional_cost_allocation must be by_value or by_quantity.', 'VALIDATION_ERROR');
  const additionalC = body.additional_costs === undefined || body.additional_costs === '' ? 0 : M.toCents(body.additional_costs, 'additional_costs');

  const raw = asArray(body.items, 'items', { max: 200 });
  const productIds = raw.map((it, i) => int(it && it.product_id, `items[${i}].product_id`));
  const { rows: prods } = await client.query('SELECT id, name, is_active, tax_rate FROM products WHERE id = ANY($1::int[])', [productIds]);
  const pmap = new Map(prods.map((p) => [p.id, p]));

  const lines = raw.map((it, i) => {
    const p = pmap.get(productIds[i]);
    if (!p) throw AppError.notFound(`items[${i}]: product ${productIds[i]} not found.`);
    if (!p.is_active) throw AppError.badRequest(`items[${i}]: product "${p.name}" is inactive.`, 'PRODUCT_INACTIVE');
    return {
      productId: p.id,
      qty: int(it.quantity, `items[${i}].quantity`, { max: 1_000_000 }),
      unitPriceC: M.toCents(it.unit_purchase_price, `items[${i}].unit_purchase_price`),
      discountC: it.discount_amount === undefined || it.discount_amount === '' ? 0 : M.toCents(it.discount_amount, `items[${i}].discount_amount`),
      rateBp: M.ratePctToBp(it.tax_rate === undefined || it.tax_rate === '' ? p.tax_rate : it.tax_rate, `items[${i}].tax_rate`),
      taxRecoverable: it.tax_recoverable === undefined ? true : it.tax_recoverable === true,
    };
  });
  const calc = M.computePurchase(lines, additionalC, rule);
  const header = {
    supplierId, storeId, rule,
    invoice: str(body.supplier_invoice_number, 'supplier_invoice_number', 100),
    date: dateStr(body.purchase_date, 'purchase_date'),
    notes: str(body.notes, 'notes', 2000),
  };
  return { header, calc };
}

async function writePurchaseItems(client, purchaseId, calc) {
  for (const it of calc.items) {
    await client.query(
      `INSERT INTO purchase_items
         (purchase_id, product_id, quantity_ordered, unit_purchase_price, discount_amount, tax_rate, tax_recoverable,
          tax_amount, allocated_additional_cost, unit_landed_cost, line_total)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [purchaseId, it.productId, it.qty, M.centsToStr(it.unitPriceC), M.centsToStr(it.grossC - it.netC),
        (it.rateBp / 100).toFixed(2), it.taxRecoverable, M.centsToStr(it.taxC), M.centsToStr(it.allocC),
        M.t4ToStr(it.unitLandedT4), M.centsToStr(it.lineTotalC)]);
  }
}

async function createPurchase(client, userId, body) {
  const { header, calc } = await parsePurchaseInput(client, body);
  const status = body.status === 'ordered' ? 'ordered' : 'draft';
  let idemKey = null;
  if (body.idempotency_key !== undefined && body.idempotency_key !== null && body.idempotency_key !== '') {
    if (typeof body.idempotency_key !== 'string') {
      throw AppError.badRequest('idempotency_key must be a string.', 'VALIDATION_ERROR');
    }
    idemKey = str(body.idempotency_key, 'idempotency_key', 100, { optional: false, min: 1 });
    const { rows } = await client.query('SELECT id FROM purchases WHERE idempotency_key = $1', [idemKey]);
    if (rows[0]) return { purchase: await getPurchase(client, rows[0].id), duplicate: true };
  }
  const { rows } = await client.query(
    `INSERT INTO purchases (supplier_id, supplier_invoice_number, purchase_date, store_id, status, subtotal, discount_total,
        tax_total, additional_costs, additional_cost_allocation, grand_total, notes, created_by, idempotency_key)
     VALUES ($1,$2,COALESCE($3::date, CURRENT_DATE),$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [header.supplierId, header.invoice, header.date, header.storeId, status, M.centsToStr(calc.subtotalC),
      M.centsToStr(calc.discountTotalC), M.centsToStr(calc.taxTotalC), M.centsToStr(calc.additionalCostsC), header.rule,
      M.centsToStr(calc.grandTotalC), header.notes, userId, idemKey]);
  await writePurchaseItems(client, rows[0].id, calc);
  return { purchase: await getPurchase(client, rows[0].id), duplicate: false };
}

async function lockPurchase(client, id) {
  const { rows } = await client.query('SELECT * FROM purchases WHERE id = $1 FOR UPDATE', [id]);
  if (!rows[0]) throw AppError.notFound('Purchase not found.');
  return rows[0];
}

/** Only DRAFT purchases are editable; once ordered/received the document is frozen. */
async function updateDraftPurchase(client, id, body) {
  const cur = await lockPurchase(client, id);
  if (cur.status !== 'draft') throw AppError.conflict(`A ${cur.status} purchase can no longer be edited.`, 'PURCHASE_NOT_EDITABLE');
  const { header, calc } = await parsePurchaseInput(client, body);

  const { rows: payRows } = await client.query(
    'SELECT COUNT(*)::int AS cnt, COALESCE(SUM(amount), 0) AS paid FROM supplier_payments WHERE purchase_id = $1',
    [id]
  );
  const paymentCount = payRows[0]?.cnt || 0;
  const paidCents = M.toCents(payRows[0]?.paid || 0, 'paid_amount');
  if (paymentCount > 0 && header.supplierId !== cur.supplier_id) {
    throw AppError.conflict('Cannot change supplier_id on a purchase that already has recorded payments.', 'PURCHASE_HAS_PAYMENTS');
  }
  if (calc.grandTotalC < paidCents) {
    throw AppError.unprocessable('Cannot lower purchase grand_total below the amount already paid.', 'BELOW_PAID_AMOUNT');
  }

  await client.query(
    `UPDATE purchases SET supplier_id=$2, supplier_invoice_number=$3, purchase_date=COALESCE($4::date, purchase_date), store_id=$5,
        subtotal=$6, discount_total=$7, tax_total=$8, additional_costs=$9, additional_cost_allocation=$10, grand_total=$11, notes=$12
      WHERE id=$1`,
    [id, header.supplierId, header.invoice, header.date, header.storeId, M.centsToStr(calc.subtotalC), M.centsToStr(calc.discountTotalC),
      M.centsToStr(calc.taxTotalC), M.centsToStr(calc.additionalCostsC), header.rule, M.centsToStr(calc.grandTotalC), header.notes]);
  await client.query('DELETE FROM purchase_items WHERE purchase_id = $1', [id]);
  await writePurchaseItems(client, id, calc);
  return getPurchase(client, id);
}

async function confirmPurchase(client, id) {
  const cur = await lockPurchase(client, id);
  if (cur.status === 'ordered') return getPurchase(client, id); // idempotent
  if (cur.status !== 'draft') throw AppError.conflict(`A ${cur.status} purchase cannot be confirmed.`, 'INVALID_STATE');
  const { rows } = await client.query('SELECT 1 FROM purchase_items WHERE purchase_id = $1 LIMIT 1', [id]);
  if (!rows[0]) throw AppError.badRequest('A purchase needs at least one line.', 'VALIDATION_ERROR');
  await client.query(`UPDATE purchases SET status = 'ordered' WHERE id = $1`, [id]);
  return getPurchase(client, id);
}

async function cancelPurchase(client, userId, id, reason) {
  const cur = await lockPurchase(client, id);
  if (cur.status === 'cancelled') return getPurchase(client, id); // idempotent
  const r = str(reason, 'reason', 500, { optional: false, min: 3 });
  const { rows: rec } = await client.query('SELECT 1 FROM goods_receipts WHERE purchase_id = $1 LIMIT 1', [id]);
  if (rec[0] || !['draft', 'ordered'].includes(cur.status)) {
    throw AppError.conflict('Goods were already received against this purchase. Use a supplier return to reverse received stock.', 'PURCHASE_HAS_RECEIPTS');
  }
  const { rows: pay } = await client.query('SELECT 1 FROM supplier_payments WHERE purchase_id = $1 LIMIT 1', [id]);
  if (pay[0]) {
    throw AppError.conflict('Cannot cancel a purchase order that has recorded supplier payments.', 'PURCHASE_HAS_PAYMENTS');
  }
  await client.query(`UPDATE purchases SET status='cancelled', cancelled_at=NOW(), cancelled_by=$2, cancel_reason=$3 WHERE id=$1`, [id, userId, r]);
  return getPurchase(client, id);
}

async function getPurchase(client, id) {
  const { rows } = await client.query(
    `SELECT pu.*, s.name AS supplier_name, st.name AS store_name,
            COALESCE(pay.paid, 0) AS amount_paid,
            COALESCE((SELECT SUM(credit_total) FROM supplier_returns WHERE purchase_id = pu.id), 0) AS credit_total,
            GREATEST(
              0,
              pu.grand_total
              - COALESCE(pay.paid, 0)
              - COALESCE((SELECT SUM(credit_total) FROM supplier_returns WHERE purchase_id = pu.id), 0)
            ) AS amount_due
       FROM purchases pu
       JOIN suppliers s ON s.id = pu.supplier_id
       JOIN stores st ON st.id = pu.store_id
       LEFT JOIN (SELECT purchase_id, SUM(amount) AS paid FROM supplier_payments GROUP BY purchase_id) pay ON pay.purchase_id = pu.id
      WHERE pu.id = $1`, [id]);
  if (!rows[0]) throw AppError.notFound('Purchase not found.');
  const { rows: items } = await client.query(
    `SELECT pi.*, p.name AS product_name, p.sku, p.track_serial,
            (pi.quantity_ordered - pi.quantity_received) AS quantity_remaining
       FROM purchase_items pi JOIN products p ON p.id = pi.product_id WHERE pi.purchase_id = $1 ORDER BY pi.id`, [id]);
  const { rows: receipts } = await client.query(
    `SELECT gr.id, gr.receipt_number, gr.received_at, gr.received_by, gr.notes,
            (SELECT COALESCE(SUM(quantity),0) FROM goods_receipt_items WHERE receipt_id = gr.id) AS quantity
       FROM goods_receipts gr WHERE gr.purchase_id = $1 ORDER BY gr.id`, [id]);
  return { ...rows[0], items, receipts };
}

/**
 * Receives goods (complete or partial). Stock only moves HERE — never when a purchase is created/ordered.
 * body: { idempotency_key, notes?, items: [{ purchase_item_id, quantity, serials?: [{imei_1,imei_2,serial_number}] }] }
 */
async function receivePurchase(client, userId, purchaseId, body) {
  const key = requireKey(body);
  const purchase = await lockPurchase(client, purchaseId); // serialises concurrent receipts of the same purchase

  const { rows: dup } = await client.query('SELECT id, purchase_id FROM goods_receipts WHERE idempotency_key = $1', [key]);
  if (dup[0]) {
    if (dup[0].purchase_id !== purchase.id) throw AppError.conflict('This idempotency key was used for another purchase.', 'DUPLICATE_REQUEST');
    return { receipt: await getReceipt(client, dup[0].id), duplicate: true };
  }
  if (purchase.status === 'draft') throw AppError.conflict('Confirm the purchase order before receiving goods.', 'PURCHASE_NOT_CONFIRMED');
  if (purchase.status === 'cancelled') throw AppError.conflict('This purchase is cancelled.', 'PURCHASE_CANCELLED');
  if (purchase.status === 'received') throw AppError.conflict('This purchase is already fully received.', 'PURCHASE_ALREADY_RECEIVED');

  const reqItems = asArray(body.items, 'items', { max: 200 });
  const seenLines = new Set();
  const parsed = reqItems.map((it, i) => {
    const piId = int(it && it.purchase_item_id, `items[${i}].purchase_item_id`);
    if (seenLines.has(piId)) throw AppError.badRequest(`items[${i}]: purchase_item_id ${piId} appears twice.`, 'VALIDATION_ERROR');
    seenLines.add(piId);
    return { piId, qty: int(it.quantity, `items[${i}].quantity`, { max: 1_000_000 }), serials: it.serials };
  });

  const { rows: lines } = await client.query(
    'SELECT * FROM purchase_items WHERE purchase_id = $1 AND id = ANY($2::int[]) ORDER BY id FOR UPDATE', [purchase.id, parsed.map((p) => p.piId)]);
  const lineMap = new Map(lines.map((l) => [l.id, l]));
  const products = await lockProducts(client, lines.map((l) => l.product_id));

  // ── validate everything BEFORE writing anything ──
  const allIdentifiers = [];
  for (const p of parsed) {
    const line = lineMap.get(p.piId);
    if (!line) throw AppError.notFound(`Purchase line ${p.piId} does not belong to this purchase.`);
    const remaining = line.quantity_ordered - line.quantity_received;
    if (p.qty > remaining) {
      throw AppError.unprocessable(`Line ${p.piId}: cannot receive ${p.qty}; only ${remaining} still expected (ordered ${line.quantity_ordered}, received ${line.quantity_received}).`, 'OVER_RECEIPT');
    }
    const product = products.get(line.product_id);
    if (product.track_serial) {
      const list = asArray(p.serials, `serials for purchase line ${p.piId}`, { min: p.qty, max: p.qty });
      p.devices = list.map((d, i) => M.normalizeDevice(d, i));
      for (const d of p.devices) for (const v of [d.imei_1, d.imei_2, d.serial_number]) if (v) allIdentifiers.push(v);
    } else if (Array.isArray(p.serials) && p.serials.length) {
      throw AppError.badRequest(`"${product.name}" is not serial-tracked; do not send IMEI/serial numbers for it.`, 'VALIDATION_ERROR');
    }
  }
  const dupInRequest = allIdentifiers.find((v, i) => allIdentifiers.indexOf(v) !== i);
  if (dupInRequest) throw AppError.badRequest(`Identifier ${dupInRequest} appears more than once in this request.`, 'DUPLICATE_IDENTIFIER');
  if (allIdentifiers.length) {
    const { rows: taken } = await client.query('SELECT identifier FROM serial_identifiers WHERE identifier = ANY($1::text[])', [allIdentifiers]);
    if (taken.length) {
      throw AppError.conflict(`Already registered: ${taken.map((t) => t.identifier).join(', ')}.`, 'DUPLICATE_IDENTIFIER');
    }
  }

  // ── write ──
  const { rows: gr } = await client.query(
    `INSERT INTO goods_receipts (purchase_id, store_id, received_by, notes, idempotency_key) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [purchase.id, purchase.store_id, userId, str(body.notes, 'notes', 1000), key]);
  const receipt = gr[0];

  for (const p of parsed) {
    const line = lineMap.get(p.piId);
    const product = products.get(line.product_id);
    const costT4 = M.strToT4(line.unit_landed_cost);

    const { rows: ri } = await client.query(
      `INSERT INTO goods_receipt_items (receipt_id, purchase_item_id, product_id, quantity, unit_cost) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [receipt.id, line.id, line.product_id, p.qty, M.t4ToStr(costT4)]);
    await client.query('UPDATE purchase_items SET quantity_received = quantity_received + $2 WHERE id = $1', [line.id, p.qty]);

    if (product.track_serial) {
      for (const d of p.devices) {
        const { rows: sr } = await client.query(
          `INSERT INTO product_serials (product_id, imei_1, imei_2, serial_number, purchase_item_id, receipt_item_id,
              unit_cost, store_id, status, purchase_date)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'in_stock',$9) RETURNING id`,
          [line.product_id, d.imei_1, d.imei_2, d.serial_number, line.id, ri[0].id, M.t4ToStr(costT4), purchase.store_id, purchase.purchase_date]);
        await postMovement(client, {
          productId: line.product_id, storeId: purchase.store_id, serialId: sr[0].id, type: 'purchase_receipt', qty: 1,
          unitCostT4: costT4, refType: 'goods_receipt', refId: receipt.id, userId,
          reason: `Receipt ${receipt.receipt_number} / ${purchase.purchase_number}`, key: `receipt:${receipt.id}:serial:${sr[0].id}`,
        });
      }
      const landedCentsStr = M.centsToStr(M.t4ToCents(costT4));
      await client.query(
        `UPDATE products
            SET last_purchase_price = $2,
                avg_cost = CASE WHEN COALESCE(avg_cost, 0) = 0 THEN $3::numeric ELSE avg_cost END,
                real_price = GREATEST(COALESCE(real_price, 0), $4::numeric)
          WHERE id = $1`,
        [line.product_id, line.unit_purchase_price, M.t4ToStr(costT4), landedCentsStr]
      );
    } else {
      await applyInboundCost(client, product, p.qty, costT4, { lastPurchasePrice: line.unit_purchase_price });
      await postMovement(client, {
        productId: line.product_id, storeId: purchase.store_id, type: 'purchase_receipt', qty: p.qty,
        unitCostT4: costT4, refType: 'goods_receipt', refId: receipt.id, userId,
        reason: `Receipt ${receipt.receipt_number} / ${purchase.purchase_number}`, key: `receipt:${receipt.id}:item:${ri[0].id}`,
      });
    }
    // Supplier price history: cache on the product-supplier link (the purchase line itself is the real record).
    await client.query(
      `INSERT INTO product_suppliers (product_id, supplier_id, last_purchase_price, last_purchase_at)
       VALUES ($1,$2,$3,NOW())
       ON CONFLICT (product_id, supplier_id) DO UPDATE SET last_purchase_price = EXCLUDED.last_purchase_price, last_purchase_at = NOW()`,
      [line.product_id, purchase.supplier_id, line.unit_purchase_price]);
  }

  const { rows: left } = await client.query('SELECT 1 FROM purchase_items WHERE purchase_id = $1 AND quantity_received < quantity_ordered LIMIT 1', [purchase.id]);
  await client.query('UPDATE purchases SET status = $2 WHERE id = $1', [purchase.id, left[0] ? 'partially_received' : 'received']);
  return { receipt: await getReceipt(client, receipt.id), duplicate: false };
}

async function getReceipt(client, id) {
  const { rows } = await client.query(
    `SELECT gr.*, pu.purchase_number FROM goods_receipts gr JOIN purchases pu ON pu.id = gr.purchase_id WHERE gr.id = $1`, [id]);
  if (!rows[0]) throw AppError.notFound('Receipt not found.');
  const { rows: items } = await client.query(
    `SELECT gri.*, p.name AS product_name, p.sku FROM goods_receipt_items gri JOIN products p ON p.id = gri.product_id
      WHERE gri.receipt_id = $1 ORDER BY gri.id`, [id]);
  return { ...rows[0], items };
}

// ═════════════════════════════════════════════════════════════════════════════
// SALES HOOKS (called from salesController.recordAccessorySale / voidTransaction)
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Step 1 (before inserting the sale row): lock + validate the unit being sold.
 * Returns { product, unitCostT4, serial|null }.
 */
async function prepareSaleStock(client, { productId, storeId, serialId, serialCode }) {
  const products = await lockProducts(client, [productId]);
  const product = products.get(productId);
  if (!product.is_active) throw AppError.badRequest(`"${product.name}" is inactive and cannot be sold.`, 'PRODUCT_INACTIVE');

  if (product.track_serial) {
    if (!serialId && !serialCode) {
      throw AppError.badRequest(`"${product.name}" is serial-tracked: scan or select the exact device (IMEI / serial number).`, 'SERIAL_REQUIRED');
    }
    const serial = await lockSerial(client, { serialId, serialCode });
    if (serial.product_id !== productId) throw AppError.badRequest('This device belongs to a different product.', 'SERIAL_PRODUCT_MISMATCH');
    if (serial.store_id !== storeId) throw AppError.unprocessable('This device is stocked in another store.', 'SERIAL_OTHER_STORE');
    if (serial.status !== 'in_stock') {
      throw AppError.unprocessable(`This device is not available for sale (status: ${serial.status}).`, 'SERIAL_NOT_AVAILABLE');
    }
    return { product, unitCostT4: M.strToT4(serial.unit_cost), serial };
  }
  await assertAvailable(client, product, storeId, 1);
  return { product, unitCostT4: M.strToT4(product.avg_cost), serial: null };
}

/** Step 2 (after the sale row exists): flip device status + post the ledger movement. */
async function commitSaleStock(client, { saleId, product, serial, storeId, unitCostT4, userId }) {
  if (serial) {
    const months = Number(product.warranty_duration_months) || 0;
    await setSerialStatus(client, serial, ['in_stock'], 'sold',
      `, sale_item_id = $4, warranty_start_date = CURRENT_DATE,
         warranty_end_date = CASE WHEN $5::int > 0 THEN (CURRENT_DATE + make_interval(months => $5::int))::date END`,
      [saleId, months]);
  }
  return postMovement(client, {
    productId: product.id, storeId, serialId: serial ? serial.id : null, type: 'sale', qty: 1,
    unitCostT4, refType: 'accessory_sale', refId: saleId, userId, reason: 'Sale', key: `sale:accessory:${saleId}`,
  });
}

/** Voiding a sale posts a REVERSAL movement (history is never edited). Legacy sales (no movement) are left alone. */
async function reverseSaleStock(client, { saleId, userId, reason }) {
  const { rows } = await client.query(`SELECT * FROM stock_movements WHERE idempotency_key = $1`, [`sale:accessory:${saleId}`]);
  const original = rows[0];
  if (!original) return { reversed: false, legacy: true };

  const { rows: ret } = await client.query(
    "SELECT 1 FROM customer_returns WHERE accessory_sale_id = $1 AND COALESCE(disposition, '') <> 'rejected'",
    [saleId]
  );
  if (ret[0]) throw AppError.conflict('A customer return exists for this sale; its stock was already handled by the return process.', 'SALE_ALREADY_RETURNED');

  const prods = await lockProducts(client, [original.product_id]);           // product first, then device (same order as a sale)
  if (original.serial_id) {
    const serial = (await client.query('SELECT * FROM product_serials WHERE id = $1 FOR UPDATE', [original.serial_id])).rows[0];
    await setSerialStatus(client, serial, ['sold'], 'in_stock', `, sale_item_id = NULL, warranty_start_date = NULL, warranty_end_date = NULL`);
  } else {
    await applyInboundCost(client, prods.get(original.product_id), 1, M.strToT4(original.unit_cost));
  }
  return postMovement(client, {
    productId: original.product_id, storeId: original.store_id, serialId: original.serial_id, type: 'sale_reversal', qty: 1,
    unitCostT4: M.strToT4(original.unit_cost), refType: 'accessory_sale', refId: saleId, userId,
    reason: `Void: ${reason || ''}`.slice(0, 500), key: `sale-reversal:accessory:${saleId}`, reversesId: original.id,
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// CUSTOMER RETURNS (explicit inspection; a return never becomes sellable by itself)
// ═════════════════════════════════════════════════════════════════════════════
async function createCustomerReturn(client, userId, body, opts = {}) {
  const key = requireKey(body);
  const reason = str(body.reason, 'reason', 500, { optional: false, min: 3 });
  const { rows: dup } = await client.query('SELECT id FROM customer_returns WHERE idempotency_key = $1', [key]);
  if (dup[0]) return { customerReturn: await getCustomerReturn(client, dup[0].id), duplicate: true };

  let callerRole = opts.userRole || null;
  if (!callerRole && userId) {
    const { rows: uRows } = await client.query('SELECT role FROM users WHERE id = $1', [userId]);
    callerRole = uRows[0]?.role || 'cashier';
  }

  let sale = null;
  let serial = null;
  if (body.accessory_sale_id) {
    const { rows } = await client.query(
      `SELECT sa.*, cs.store_id FROM session_accessory_sales sa JOIN cashier_sessions cs ON cs.id = sa.session_id
        WHERE sa.id = $1 FOR UPDATE OF sa`, [int(body.accessory_sale_id, 'accessory_sale_id')]);
    sale = rows[0];
    if (!sale) throw AppError.notFound('Sale not found.');
  } else if (body.serial_id || body.serial_code) {
    serial = await lockSerial(client, { serialId: body.serial_id, serialCode: body.serial_code });
    if (serial.status !== 'sold' || !serial.sale_item_id) throw AppError.conflict(`This device is "${serial.status}", not sold; it cannot be returned by a customer.`, 'SERIAL_STATE_CONFLICT');
    const { rows } = await client.query(
      `SELECT sa.*, cs.store_id FROM session_accessory_sales sa JOIN cashier_sessions cs ON cs.id = sa.session_id
        WHERE sa.id = $1 FOR UPDATE OF sa`, [serial.sale_item_id]);
    sale = rows[0];
  }
  if (sale) {
    if (sale.is_voided) throw AppError.conflict('This sale is voided; there is nothing to return.', 'SALE_VOIDED');
    if (sale.returned_at) throw AppError.conflict('A return was already registered for this sale.', 'ALREADY_RETURNED');
    if (!sale.product_id) throw AppError.unprocessable('The sold product no longer exists.', 'PRODUCT_MISSING');
  }

  const productId = sale ? sale.product_id : int(body.product_id, 'product_id');
  const products = await lockProducts(client, [productId]);
  const product = products.get(productId);
  const storeId = sale ? sale.store_id : await resolveStoreId(client, body.store_id);
  let quantity = 1;

  if (product.track_serial) {
    if (!serial) {
      const sid = sale && sale.serial_id ? sale.serial_id : null;
      if (!sid) throw AppError.badRequest('Identify the returned device (IMEI / serial number).', 'SERIAL_REQUIRED');
      serial = await lockSerial(client, { serialId: sid });
    }
    if (serial.product_id !== productId) throw AppError.badRequest('Device/product mismatch.', 'SERIAL_PRODUCT_MISMATCH');
    await setSerialStatus(client, serial, ['sold'], 'returned');
  } else {
    // Without a sale reference a return is only accepted for quantity-based products (and is flagged as unreferenced).
    quantity = sale ? 1 : int(body.quantity, 'quantity', { max: 100_000 });
  }

  let refundSessionId = body.refund_session_id ? int(body.refund_session_id, 'refund_session_id') : null;
  let refundAmount = 0;
  let ptVal = 1;
  if (sale) {
    const { rows: ptRows } = await client.query(
      "SELECT COALESCE((SELECT value::numeric FROM loyalty_settings WHERE key = 'point_to_dzd_value'), 1) AS v"
    );
    const rawPtVal = Number(ptRows[0]?.v);
    ptVal = Number.isFinite(rawPtVal) && rawPtVal > 0 && rawPtVal <= 10_000 ? rawPtVal : 1;
    const salePrice = parseFloat(sale.price_snapshot) || 0;
    const saleLoyaltyPts = parseFloat(sale.loyalty_redeemed_snapshot) || 0;
    const saleLoyaltyDisc = Math.round(saleLoyaltyPts * ptVal * 100) / 100;
    refundAmount = Math.max(0, Math.round((salePrice - saleLoyaltyDisc) * 100) / 100);
  }

  // CT-06: Lock and verify refundSessionId ownership, store match, and session state
  let refundSess = null;
  if (refundSessionId) {
    const { rows: rsRows } = await client.query(
      'SELECT id, cashier_id, store_id, status FROM cashier_sessions WHERE id = $1 FOR UPDATE',
      [refundSessionId]
    );
    refundSess = rsRows[0];
    if (!refundSess) {
      throw AppError.notFound('Refund session not found.', 'SESSION_NOT_FOUND');
    }
    if (refundSess.store_id !== storeId) {
      throw AppError.badRequest('Refund session belongs to a different store.', 'STORE_MISMATCH');
    }
    if (callerRole !== 'admin' && (refundSess.cashier_id !== userId || refundSess.status !== 'open')) {
      throw AppError.forbidden('Cashiers may only issue refunds from their own active open session.', 'INVALID_REFUND_SESSION');
    }
  } else if (callerRole !== 'admin' && refundAmount > 0) {
    throw AppError.conflict('You must have an open cashier session in your store to issue a cash refund.', 'NO_OPEN_SESSION');
  }

  // If the return is for a sale in the SAME session, setting returned_at already removes it from
  // that session's sales_cash; only record a separate cross-session drawer refund when refundSessionId !== sale.session_id.
  const isCrossSessionRefund = Boolean(sale && refundSessionId && Number(refundSessionId) !== Number(sale.session_id));

  const { rows } = await client.query(
    `INSERT INTO customer_returns
       (accessory_sale_id, product_id, serial_id, store_id, quantity, reason, created_by, idempotency_key, refund_session_id, refund_amount)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [
      sale ? sale.id : null,
      productId,
      serial ? serial.id : null,
      storeId,
      quantity,
      sale ? reason : `${reason} (no sale reference)`,
      userId,
      key,
      isCrossSessionRefund ? refundSessionId : null,
      isCrossSessionRefund ? refundAmount : 0,
    ]
  );

  if (sale) {
    await client.query('UPDATE session_accessory_sales SET returned_at = NOW() WHERE id = $1', [sale.id]);
    if (sale.session_id) {
      if (!isCrossSessionRefund) {
        await rebuildSessionCollection(client, sale.session_id, { allowOverdraw: true });
      } else if (refundSess && refundSess.status === 'closed') {
        await rebuildSessionCollection(client, refundSessionId, { allowOverdraw: true });
      }
      const { rows: sessRows } = await client.query(
        'SELECT session_date, store_id FROM cashier_sessions WHERE id = $1',
        [sale.session_id]
      );
      if (sessRows[0]) {
        const salePrice = parseFloat(sale.price_snapshot) || 0;
        // HI-17: Compute profit delta using COALESCE(unit_cost_snapshot, real_price_snapshot)
        const saleCost = parseFloat(sale.unit_cost_snapshot ?? sale.real_price_snapshot) || 0;
        const saleComm = parseFloat(sale.commission_snapshot) || 0;
        const saleLoyaltyPts = parseFloat(sale.loyalty_redeemed_snapshot) || 0;
        const saleLoyaltyDisc = Math.round(saleLoyaltyPts * ptVal * 100) / 100;
        const saleProfitNet = Math.round((salePrice - saleCost - saleLoyaltyDisc) * 100) / 100;
        const saleLoyaltyRev = sale.customer_id ? salePrice : 0;
        await client.query(
          `UPDATE daily_reports
              SET total_accessories       = GREATEST(0, total_accessories - $1),
                  total_commissions       = GREATEST(0, total_commissions - $2),
                  gross_profit            = gross_profit - $3,
                  loyalty_points_redeemed = GREATEST(0, COALESCE(loyalty_points_redeemed, 0) - $4),
                  loyalty_driven_revenue  = GREATEST(0, COALESCE(loyalty_driven_revenue, 0) - $5)
            WHERE report_date = $6 AND store_id = $7`,
          [salePrice, saleComm, saleProfitNet, saleLoyaltyPts, saleLoyaltyRev, sessRows[0].session_date, sessRows[0].store_id]
        );
      }
    }

    // HI-16: Reverse earned & redeemed loyalty points on customer return
    if (sale.customer_id) {
      const { rows: custRows } = await client.query(
        'SELECT id, available_points, lifetime_points FROM customers WHERE id = $1 FOR UPDATE',
        [sale.customer_id]
      );
      if (custRows[0]) {
        const earnedPts = parseFloat(sale.loyalty_earned_snapshot) || 0;
        const redeemedPts = parseFloat(sale.loyalty_redeemed_snapshot) || 0;
        if (earnedPts > 0 || redeemedPts > 0) {
          await client.query(
            `UPDATE customers
                SET available_points = GREATEST(0, available_points - $1 + $2),
                    lifetime_points  = GREATEST(0, lifetime_points - $1)
              WHERE id = $3`,
            [earnedPts, redeemedPts, sale.customer_id]
          );
          const netDelta = Math.round((redeemedPts - earnedPts) * 100) / 100;
          await client.query(
            `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description)
             VALUES ($1, $2, 'return_reversal', $3)`,
            [
              sale.customer_id,
              netDelta,
              `Customer return reversal for sale #${sale.id} (earned -${earnedPts}, redeemed +${redeemedPts})`,
            ]
          );
        }
      }
    }
  }
  return { customerReturn: await getCustomerReturn(client, rows[0].id), duplicate: false };
}

/** Admin inspection: restock | repair | damaged | rejected. Only 'restock' makes stock sellable. */
async function inspectCustomerReturn(client, userId, id, body) {
  const disposition = body && body.disposition;
  if (!['restock', 'repair', 'damaged', 'rejected'].includes(disposition)) {
    throw AppError.badRequest('disposition must be restock, repair, damaged or rejected.', 'VALIDATION_ERROR');
  }
  const notes = str(body.notes, 'notes', 1000);
  const { rows } = await client.query('SELECT * FROM customer_returns WHERE id = $1 FOR UPDATE', [id]);
  const ret = rows[0];
  if (!ret) throw AppError.notFound('Customer return not found.');
  if (ret.status === 'inspected') {
    if (ret.disposition === disposition) return { customerReturn: await getCustomerReturn(client, id), duplicate: true };
    throw AppError.conflict(`This return was already inspected (${ret.disposition}).`, 'ALREADY_INSPECTED');
  }
  const products = await lockProducts(client, [ret.product_id]);
  const product = products.get(ret.product_id);

  // CT-06: Rejected return disposition — reverses financial, session collection, serial, and loyalty effects
  if (disposition === 'rejected') {
    if (ret.serial_id) {
      const serial = (await client.query('SELECT * FROM product_serials WHERE id = $1 FOR UPDATE', [ret.serial_id])).rows[0];
      if (serial) {
        await setSerialStatus(client, serial, ['returned'], 'sold');
      }
    }

    await client.query(
      `UPDATE customer_returns
          SET status = 'inspected',
              disposition = 'rejected',
              refund_amount = 0,
              inspection_notes = $2,
              inspected_by = $3,
              inspected_at = NOW()
        WHERE id = $1`,
      [id, notes, userId]
    );

    if (ret.accessory_sale_id) {
      const { rows: saleRows } = await client.query(
        'SELECT * FROM session_accessory_sales WHERE id = $1 FOR UPDATE',
        [ret.accessory_sale_id]
      );
      const sale = saleRows[0];
      if (sale) {
        await client.query('UPDATE session_accessory_sales SET returned_at = NULL WHERE id = $1', [sale.id]);

        if (sale.session_id) {
          const { rows: ptRows } = await client.query(
            "SELECT COALESCE((SELECT value::numeric FROM loyalty_settings WHERE key = 'point_to_dzd_value'), 1) AS v"
          );
          const rawPtVal = Number(ptRows[0]?.v);
          const ptVal = Number.isFinite(rawPtVal) && rawPtVal > 0 && rawPtVal <= 10_000 ? rawPtVal : 1;
          const { rows: sessRows } = await client.query(
            'SELECT session_date, store_id FROM cashier_sessions WHERE id = $1',
            [sale.session_id]
          );
          if (sessRows[0]) {
            const salePrice = parseFloat(sale.price_snapshot) || 0;
            const saleCost = parseFloat(sale.unit_cost_snapshot ?? sale.real_price_snapshot) || 0;
            const saleComm = parseFloat(sale.commission_snapshot) || 0;
            const saleLoyaltyPts = parseFloat(sale.loyalty_redeemed_snapshot) || 0;
            const saleLoyaltyDisc = Math.round(saleLoyaltyPts * ptVal * 100) / 100;
            const saleProfitNet = Math.round((salePrice - saleCost - saleLoyaltyDisc) * 100) / 100;
            const saleLoyaltyRev = sale.customer_id ? salePrice : 0;
            await client.query(
              `UPDATE daily_reports
                  SET total_accessories       = total_accessories + $1,
                      total_commissions       = total_commissions + $2,
                      gross_profit            = gross_profit + $3,
                      loyalty_points_redeemed = COALESCE(loyalty_points_redeemed, 0) + $4,
                      loyalty_driven_revenue  = COALESCE(loyalty_driven_revenue, 0) + $5
                WHERE report_date = $6 AND store_id = $7`,
              [salePrice, saleComm, saleProfitNet, saleLoyaltyPts, saleLoyaltyRev, sessRows[0].session_date, sessRows[0].store_id]
            );
          }

          if (ret.refund_session_id) {
            await rebuildSessionCollection(client, ret.refund_session_id, { allowOverdraw: true });
          } else {
            await rebuildSessionCollection(client, sale.session_id, { allowOverdraw: true });
          }
        } else if (ret.refund_session_id) {
          await rebuildSessionCollection(client, ret.refund_session_id, { allowOverdraw: true });
        }

        if (sale.customer_id) {
          const { rows: custRows } = await client.query(
            'SELECT id, available_points, lifetime_points FROM customers WHERE id = $1 FOR UPDATE',
            [sale.customer_id]
          );
          if (custRows[0]) {
            const earnedPts = parseFloat(sale.loyalty_earned_snapshot) || 0;
            const redeemedPts = parseFloat(sale.loyalty_redeemed_snapshot) || 0;
            if (earnedPts > 0 || redeemedPts > 0) {
              await client.query(
                `UPDATE customers
                    SET available_points = GREATEST(0, available_points + $1 - $2),
                        lifetime_points  = lifetime_points + $1
                  WHERE id = $3`,
                [earnedPts, redeemedPts, sale.customer_id]
              );
              const netDelta = Math.round((earnedPts - redeemedPts) * 100) / 100;
              await client.query(
                `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description)
                 VALUES ($1, $2, 'return_reversal', $3)`,
                [
                  sale.customer_id,
                  netDelta,
                  `Customer return #${ret.return_number || ret.id} rejected — sale #${sale.id} restored`,
                ]
              );
            }
          }
        }
      }
    } else if (ret.refund_session_id) {
      await rebuildSessionCollection(client, ret.refund_session_id, { allowOverdraw: true });
    }

    return { customerReturn: await getCustomerReturn(client, id), duplicate: false };
  }

  if (ret.serial_id) {
    const serial = (await client.query('SELECT * FROM product_serials WHERE id = $1 FOR UPDATE', [ret.serial_id])).rows[0];
    if (disposition === 'restock') {
      await setSerialStatus(client, serial, ['returned'], 'in_stock',
        `, store_id = $4, sale_item_id = NULL, warranty_start_date = NULL, warranty_end_date = NULL`, [ret.store_id]);
      await postMovement(client, {
        productId: ret.product_id, storeId: ret.store_id, serialId: serial.id, type: 'customer_return', qty: 1,
        unitCostT4: M.strToT4(serial.unit_cost), refType: 'customer_return', refId: ret.id, userId,
        reason: `Customer return ${ret.return_number} restocked after inspection`, key: `customer-return:${ret.id}`,
      });
    } else {
      await setSerialStatus(client, serial, ['returned'], disposition === 'repair' ? 'repair' : 'damaged');
    }
  } else if (disposition === 'repair') {
    throw AppError.badRequest('Quantity-based goods can only be restocked, written off as damaged, or rejected.', 'VALIDATION_ERROR');
  } else if (disposition === 'restock') {
    let costT4 = M.strToT4(product.avg_cost);
    if (ret.accessory_sale_id) {
      const { rows: s } = await client.query('SELECT unit_cost_snapshot FROM session_accessory_sales WHERE id = $1', [ret.accessory_sale_id]);
      if (s[0] && s[0].unit_cost_snapshot !== null) costT4 = M.strToT4(s[0].unit_cost_snapshot);
    }
    await applyInboundCost(client, product, ret.quantity, costT4);
    await postMovement(client, {
      productId: ret.product_id, storeId: ret.store_id, type: 'customer_return', qty: ret.quantity, unitCostT4: costT4,
      refType: 'customer_return', refId: ret.id, userId,
      reason: `Customer return ${ret.return_number} restocked after inspection`, key: `customer-return:${ret.id}`,
    });
  }
  await client.query(
    `UPDATE customer_returns SET status='inspected', disposition=$2, inspection_notes=$3, inspected_by=$4, inspected_at=NOW() WHERE id=$1`,
    [id, disposition, notes, userId]);
  return { customerReturn: await getCustomerReturn(client, id), duplicate: false };
}

async function getCustomerReturn(client, id) {
  const { rows } = await client.query(
    `SELECT cr.*, p.name AS product_name, p.sku, ps.imei_1, ps.imei_2, ps.serial_number, ps.status AS serial_status
       FROM customer_returns cr JOIN products p ON p.id = cr.product_id LEFT JOIN product_serials ps ON ps.id = cr.serial_id
      WHERE cr.id = $1`, [id]);
  if (!rows[0]) throw AppError.notFound('Customer return not found.');
  return rows[0];
}

// ═════════════════════════════════════════════════════════════════════════════
// DEVICE STATUS TRANSITIONS (explicit, whitelisted)
// ═════════════════════════════════════════════════════════════════════════════
const SERIAL_TRANSITIONS = {
  'in_stock>reserved':  { movement: null },
  'reserved>in_stock':  { movement: null },
  'in_stock>damaged':   { movement: 'damage' },
  'repair>in_stock':    { movement: 'adjustment_in' },   // repaired and put back on sale
  'repair>damaged':     { movement: null },
  'damaged>repair':     { movement: null },
};

async function changeSerialStatus(client, userId, serialId, body) {
  const key = requireKey(body);
  const to = String(body.to || '');
  const reason = str(body.reason, 'reason', 500, { optional: false, min: 3 });
  const peek = await peekSerial(client, { serialId });
  await lockProducts(client, [peek.product_id]);
  const serial = await lockSerial(client, { serialId });
  const rule = SERIAL_TRANSITIONS[`${serial.status}>${to}`];
  if (!rule) throw AppError.unprocessable(`Transition ${serial.status} → ${to} is not allowed.`, 'INVALID_TRANSITION');
  const updated = await setSerialStatus(client, serial, [serial.status], to);
  if (rule.movement) {
    await postMovement(client, {
      productId: serial.product_id, storeId: serial.store_id, serialId: serial.id, type: rule.movement, qty: 1,
      unitCostT4: M.strToT4(serial.unit_cost), refType: 'serial_status', refId: serial.id, userId, reason,
      key: `serial-status:${serial.id}:${key}`,
    });
  }
  return updated;
}

// ═════════════════════════════════════════════════════════════════════════════
// SUPPLIER RETURNS
// ═════════════════════════════════════════════════════════════════════════════
async function createSupplierReturn(client, userId, body) {
  const key = requireKey(body);
  const supplierId = int(body.supplier_id, 'supplier_id');
  const reason = str(body.reason, 'reason', 500, { optional: false, min: 3 });
  const { rows: dup } = await client.query('SELECT id FROM supplier_returns WHERE idempotency_key = $1', [key]);
  if (dup[0]) return { supplierReturn: await getSupplierReturn(client, dup[0].id), duplicate: true };
  const { rows: sup } = await client.query('SELECT id FROM suppliers WHERE id = $1', [supplierId]);
  if (!sup[0]) throw AppError.notFound('Supplier not found.');

  const headerStore = await resolveStoreId(client, body.store_id);
  const purchaseId = body.purchase_id ? int(body.purchase_id, 'purchase_id') : null;
  if (purchaseId) {
    const { rows } = await client.query('SELECT supplier_id FROM purchases WHERE id = $1', [purchaseId]);
    if (!rows[0]) throw AppError.notFound('Purchase not found.');
    if (rows[0].supplier_id !== supplierId) throw AppError.badRequest('This purchase belongs to another supplier.', 'SUPPLIER_MISMATCH');
  }
  const rawItems = asArray(body.items, 'items', { max: 200 });
  const prelim = rawItems.map((it, i) => ({
    it, i,
    productId: it.product_id ? int(it.product_id, `items[${i}].product_id`) : null,
    piId: it.purchase_item_id ? int(it.purchase_item_id, `items[${i}].purchase_item_id`) : null,
  }));

  // resolve serials first so we know their products
  for (const p of prelim) {
    if (p.it.serial_id || p.it.serial_code) {
      p.serialRef = await peekSerial(client, { serialId: p.it.serial_id, serialCode: p.it.serial_code });
      p.productId = p.serialRef.product_id;
    }
    if (!p.productId) throw AppError.badRequest(`items[${p.i}]: product_id (or a device) is required.`, 'VALIDATION_ERROR');
  }
  const products = await lockProducts(client, prelim.map((p) => p.productId));      // products first...
  const seenSerials = new Set();
  for (const p of prelim) {                                                          // ...then devices
    if (!p.serialRef) continue;
    if (seenSerials.has(p.serialRef.id)) throw AppError.badRequest(`items[${p.i}]: device listed twice.`, 'VALIDATION_ERROR');
    seenSerials.add(p.serialRef.id);
    p.serial = await lockSerial(client, { serialId: p.serialRef.id });
    p.piId = p.piId || p.serial.purchase_item_id;
  }

  const { rows: sr } = await client.query(
    `INSERT INTO supplier_returns (supplier_id, purchase_id, store_id, return_date, reason, notes, created_by, idempotency_key)
     VALUES ($1,$2,$3,COALESCE($4::date, CURRENT_DATE),$5,$6,$7,$8) RETURNING *`,
    [supplierId, purchaseId, headerStore, dateStr(body.return_date, 'return_date'), reason, str(body.notes, 'notes', 1000), userId, key]);
  const ret = sr[0];
  let creditC = 0;

  for (const p of prelim) {
    const product = products.get(p.productId);
    let pi = null;
    if (p.piId) {
      pi = (await client.query(
        `SELECT pi.*, pu.supplier_id FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id WHERE pi.id = $1 FOR UPDATE OF pi`, [p.piId])).rows[0];
      if (!pi) throw AppError.notFound(`items[${p.i}]: purchase line not found.`);
      if (pi.supplier_id !== supplierId) throw AppError.badRequest(`items[${p.i}]: purchase line belongs to another supplier.`, 'SUPPLIER_MISMATCH');
      if (pi.product_id !== p.productId) throw AppError.badRequest(`items[${p.i}]: purchase line is for a different product.`, 'VALIDATION_ERROR');
      if (purchaseId && pi.purchase_id !== purchaseId) throw AppError.badRequest(`items[${p.i}]: purchase line is not part of purchase ${purchaseId}.`, 'VALIDATION_ERROR');
    }
    const qty = p.serial ? 1 : int(p.it.quantity, `items[${p.i}].quantity`, { max: 1_000_000 });
    if (p.serial && product.track_serial === false) throw AppError.badRequest(`items[${p.i}]: product is not serial-tracked.`, 'VALIDATION_ERROR');
    if (!p.serial && product.track_serial) throw AppError.badRequest(`items[${p.i}]: "${product.name}" is serial-tracked; identify the device.`, 'SERIAL_REQUIRED');

    if (pi) {
      const { rows: done } = await client.query(
        'SELECT COALESCE(SUM(quantity),0)::int AS q FROM supplier_return_items WHERE purchase_item_id = $1', [pi.id]);
      if (qty + done[0].q > pi.quantity_received) {
        throw AppError.unprocessable(`items[${p.i}]: only ${pi.quantity_received - done[0].q} unit(s) of this purchase line can still be returned.`, 'OVER_RETURN');
      }
    }

    let storeId = headerStore;
    let costT4;
    if (p.serial) {
      const s = p.serial;
      if (!['in_stock', 'damaged', 'repair'].includes(s.status)) {
        throw AppError.conflict(`items[${p.i}]: device is "${s.status}" and cannot be returned to a supplier.`, 'SERIAL_STATE_CONFLICT');
      }
      costT4 = M.strToT4(s.unit_cost);
      storeId = s.store_id;
      await setSerialStatus(client, s, [s.status], 'supplier_returned');
      if (s.status === 'in_stock') {
        await postMovement(client, {
          productId: s.product_id, storeId, serialId: s.id, type: 'supplier_return', qty: 1, unitCostT4: costT4,
          refType: 'supplier_return', refId: ret.id, userId, reason: `Supplier return ${ret.return_number}`,
          key: `supplier-return:${ret.id}:serial:${s.id}`,
        });
      }
    } else {
      await assertAvailable(client, product, storeId, qty);
      costT4 = M.strToT4(product.avg_cost);                      // leaves at the current weighted average
      await postMovement(client, {
        productId: product.id, storeId, type: 'supplier_return', qty, unitCostT4: costT4,
        refType: 'supplier_return', refId: ret.id, userId, reason: `Supplier return ${ret.return_number}`,
        key: `supplier-return:${ret.id}:line:${p.i}`,
      });
    }

    let creditLineC;
    if (pi) creditLineC = Math.round((qty * M.toCents(pi.line_total)) / pi.quantity_ordered);   // proportional to the invoiced line (net + tax)
    else if (p.it.credit_amount !== undefined) creditLineC = M.toCents(p.it.credit_amount, `items[${p.i}].credit_amount`);
    else throw AppError.badRequest(`items[${p.i}]: credit_amount is required when no purchase line is referenced.`, 'VALIDATION_ERROR');
    creditC += creditLineC;

    await client.query(
      `INSERT INTO supplier_return_items (supplier_return_id, purchase_item_id, product_id, serial_id, quantity, unit_cost, credit_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [ret.id, pi ? pi.id : null, product.id, p.serial ? p.serial.id : null, qty, M.t4ToStr(costT4), M.centsToStr(creditLineC)]);
  }
  await client.query('UPDATE supplier_returns SET credit_total = $2 WHERE id = $1', [ret.id, M.centsToStr(creditC)]);
  return { supplierReturn: await getSupplierReturn(client, ret.id), duplicate: false };
}

async function getSupplierReturn(client, id) {
  const { rows } = await client.query(
    `SELECT sr.*, s.name AS supplier_name FROM supplier_returns sr JOIN suppliers s ON s.id = sr.supplier_id WHERE sr.id = $1`, [id]);
  if (!rows[0]) throw AppError.notFound('Supplier return not found.');
  const { rows: items } = await client.query(
    `SELECT i.*, p.name AS product_name, p.sku, ps.imei_1, ps.imei_2, ps.serial_number
       FROM supplier_return_items i JOIN products p ON p.id = i.product_id LEFT JOIN product_serials ps ON ps.id = i.serial_id
      WHERE i.supplier_return_id = $1 ORDER BY i.id`, [id]);
  return { ...rows[0], items };
}

// ═════════════════════════════════════════════════════════════════════════════
// ADJUSTMENTS / STOCK COUNTS  (admin only; authorised + posted in one step — the app has no approval workflow)
// ═════════════════════════════════════════════════════════════════════════════
/**
 * body: { idempotency_key, store_id?, adjustment_type: count|correction|damage|found|loss, reason, notes?,
 *         items: [{ product_id, counted_quantity | quantity_delta, unit_cost?  }  |  { serial_id|serial_code }] }
 * Quantity items with a zero difference are skipped (a count sheet normally contains matching lines).
 */
async function createAdjustment(client, userId, body) {
  const key = requireKey(body);
  const type = body.adjustment_type;
  if (!['count', 'correction', 'damage', 'found', 'loss'].includes(type)) {
    throw AppError.badRequest('adjustment_type must be count, correction, damage, found or loss.', 'VALIDATION_ERROR');
  }
  const reason = str(body.reason, 'reason', 500, { optional: false, min: 3 });
  const { rows: dup } = await client.query('SELECT id FROM inventory_adjustments WHERE idempotency_key = $1', [key]);
  if (dup[0]) return { adjustment: await getAdjustment(client, dup[0].id), duplicate: true };

  const storeId = await resolveStoreId(client, body.store_id);
  const rawItems = asArray(body.items, 'items', { max: 500 });

  // resolve devices & products first, lock products in id order
  const work = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const it = rawItems[i] || {};
    const w = { i, it };
    if (it.serial_id || it.serial_code) {
      w.serialRef = await peekSerial(client, { serialId: it.serial_id, serialCode: it.serial_code });
      w.productId = w.serialRef.product_id;
    } else w.productId = int(it.product_id, `items[${i}].product_id`);
    work.push(w);
  }
  const products = await lockProducts(client, work.map((w) => w.productId));      // products first...
  for (const w of work) if (w.serialRef) w.serial = await lockSerial(client, { serialId: w.serialRef.id }); // ...then devices
  const seen = new Set();

  const planned = [];
  for (const w of work) {
    const product = products.get(w.productId);
    if (w.serial) {
      if (seen.has(`s${w.serial.id}`)) throw AppError.badRequest(`items[${w.i}]: device listed twice.`, 'VALIDATION_ERROR');
      seen.add(`s${w.serial.id}`);
      if (!product.track_serial) throw AppError.badRequest(`items[${w.i}]: product is not serial-tracked.`, 'VALIDATION_ERROR');
      if (w.serial.store_id !== storeId) throw AppError.badRequest(`items[${w.i}]: device is in another store.`, 'SERIAL_OTHER_STORE');
      const cost = M.strToT4(w.serial.unit_cost);
      if (type === 'damage') planned.push({ ...w, product, delta: -1, serial: w.serial, to: 'damaged', from: ['in_stock'], mv: 'damage', cost });
      else if (type === 'loss') planned.push({ ...w, product, delta: -1, serial: w.serial, to: 'written_off', from: ['in_stock'], mv: 'adjustment_out', cost });
      else if (type === 'found') planned.push({ ...w, product, delta: 1, serial: w.serial, to: 'in_stock', from: ['written_off'], mv: 'adjustment_in', cost });
      else throw AppError.badRequest(`items[${w.i}]: for serialized devices use adjustment_type damage, loss or found.`, 'VALIDATION_ERROR');
    } else {
      if (product.track_serial) throw AppError.badRequest(`items[${w.i}]: "${product.name}" is serial-tracked; identify each device.`, 'SERIAL_REQUIRED');
      if (seen.has(`p${product.id}`)) throw AppError.badRequest(`items[${w.i}]: product listed twice.`, 'VALIDATION_ERROR');
      seen.add(`p${product.id}`);
      const before = await balanceAt(client, product.id, storeId, { lock: true });
      let after;
      if (w.it.counted_quantity !== undefined && w.it.counted_quantity !== null && w.it.counted_quantity !== '') {
        after = int(w.it.counted_quantity, `items[${w.i}].counted_quantity`, { min: 0, max: 10_000_000 });
      } else {
        after = before + int(w.it.quantity_delta, `items[${w.i}].quantity_delta`, { min: -10_000_000, max: 10_000_000 });
      }
      const delta = after - before;
      if (delta === 0) continue;
      if (after < 0) throw AppError.unprocessable(`items[${w.i}]: "${product.name}" would go below zero (available ${before}).`, 'INSUFFICIENT_STOCK');
      if (type === 'found' && delta < 0) throw AppError.badRequest(`items[${w.i}]: "found" adjustments must increase stock.`, 'VALIDATION_ERROR');
      if ((type === 'loss' || type === 'damage') && delta > 0) throw AppError.badRequest(`items[${w.i}]: "${type}" adjustments must decrease stock.`, 'VALIDATION_ERROR');
      let cost = M.strToT4(product.avg_cost);
      if (delta > 0 && w.it.unit_cost !== undefined && w.it.unit_cost !== '') cost = M.centsToT4(M.toCents(w.it.unit_cost, `items[${w.i}].unit_cost`));
      planned.push({ ...w, product, before, after, delta, cost, mv: delta > 0 ? 'adjustment_in' : (type === 'damage' ? 'damage' : 'adjustment_out') });
    }
  }
  if (!planned.length) throw AppError.badRequest('Nothing to adjust: every counted quantity matches the system quantity.', 'NO_CHANGES');

  const { rows: adj } = await client.query(
    `INSERT INTO inventory_adjustments (store_id, adjustment_type, reason, notes, created_by, approved_by, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$5,$6) RETURNING *`,
    [storeId, type, reason, str(body.notes, 'notes', 1000), userId, key]);
  const a = adj[0];

  for (const pl of planned) {
    if (pl.serial) {
      await setSerialStatus(client, pl.serial, pl.from, pl.to);
      pl.before = pl.delta > 0 ? 0 : 1;
      pl.after = pl.delta > 0 ? 1 : 0;
    } else if (pl.delta > 0) {
      await applyInboundCost(client, pl.product, pl.delta, pl.cost);
    }
    const { rows: it } = await client.query(
      `INSERT INTO inventory_adjustment_items (adjustment_id, product_id, serial_id, quantity_before, quantity_after, quantity_delta, unit_cost)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [a.id, pl.product.id, pl.serial ? pl.serial.id : null, pl.before, pl.after, pl.delta, M.t4ToStr(pl.cost)]);
    await postMovement(client, {
      productId: pl.product.id, storeId, serialId: pl.serial ? pl.serial.id : null, type: pl.mv, qty: Math.abs(pl.delta),
      unitCostT4: pl.cost, refType: 'inventory_adjustment', refId: a.id, userId, reason: `${a.adjustment_number}: ${reason}`,
      key: `adjustment:${a.id}:item:${it[0].id}`,
    });
  }
  return { adjustment: await getAdjustment(client, a.id), duplicate: false };
}

async function getAdjustment(client, id) {
  const { rows } = await client.query(`SELECT * FROM inventory_adjustments WHERE id = $1`, [id]);
  if (!rows[0]) throw AppError.notFound('Adjustment not found.');
  const { rows: items } = await client.query(
    `SELECT i.*, p.name AS product_name, p.sku, ps.imei_1, ps.imei_2, ps.serial_number
       FROM inventory_adjustment_items i JOIN products p ON p.id = i.product_id LEFT JOIN product_serials ps ON ps.id = i.serial_id
      WHERE i.adjustment_id = $1 ORDER BY i.id`, [id]);
  return { ...rows[0], items };
}

/**
 * Used by the product form / Excel import: "set the TOTAL stock of this product to N".
 * Never writes products.stock_quantity directly — it goes through a documented adjustment.
 */
async function setProductTotalStock(client, userId, { productId, newTotal, reason, key }) {
  const products = await lockProducts(client, [productId]);
  const product = products.get(productId);
  const cached = Number(product.stock_quantity) || 0;
  if (newTotal === cached) return null;                       // the product form always sends the quantity: unchanged = no-op
  if (product.track_serial) throw AppError.badRequest('Serial-tracked stock is changed by receiving purchases or per-device adjustments, not by a quantity.', 'VALIDATION_ERROR');
  const storeId = await getDefaultStoreId(client);
  const here = await balanceAt(client, productId, storeId);
  const desired = here + (newTotal - cached);
  if (desired < 0) {
    throw AppError.unprocessable(`Cannot lower stock by ${cached - newTotal}: the default store only holds ${here}. Use an inventory adjustment in the store that holds the goods.`, 'INSUFFICIENT_STOCK');
  }
  return createAdjustment(client, userId, {
    idempotency_key: key, store_id: storeId, adjustment_type: 'correction', reason,
    items: [{ product_id: productId, counted_quantity: desired }],
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// TRANSFERS between stores (cost-neutral: avg cost is company-wide, device cost travels with the device)
// ═════════════════════════════════════════════════════════════════════════════
async function createTransfer(client, userId, body) {
  const key = requireKey(body);
  const { rows: dup } = await client.query('SELECT id FROM stock_transfers WHERE idempotency_key = $1', [key]);
  if (dup[0]) return { transfer: await getTransfer(client, dup[0].id), duplicate: true };

  const fromId = await resolveStoreId(client, body.from_store_id, 'from_store_id');
  const toId = await resolveStoreId(client, body.to_store_id, 'to_store_id');
  if (fromId === toId) throw AppError.badRequest('Source and destination stores must differ.', 'VALIDATION_ERROR');
  const rawItems = asArray(body.items, 'items', { max: 200 });

  const work = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const it = rawItems[i] || {};
    const w = { i, it };
    if (it.serial_id || it.serial_code) {
      w.serialRef = await peekSerial(client, { serialId: it.serial_id, serialCode: it.serial_code });
      w.productId = w.serialRef.product_id;
    } else w.productId = int(it.product_id, `items[${i}].product_id`);
    work.push(w);
  }
  const products = await lockProducts(client, work.map((w) => w.productId));      // products first...
  for (const w of work) if (w.serialRef) w.serial = await lockSerial(client, { serialId: w.serialRef.id }); // ...then devices

  const { rows: tr } = await client.query(
    `INSERT INTO stock_transfers (from_store_id, to_store_id, notes, created_by, idempotency_key) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [fromId, toId, str(body.notes, 'notes', 1000), userId, key]);
  const t = tr[0];
  const seen = new Set();

  for (const w of work) {
    const product = products.get(w.productId);
    let qty = 1;
    let costT4 = M.strToT4(product.avg_cost);
    if (w.serial) {
      if (seen.has(`s${w.serial.id}`)) throw AppError.badRequest(`items[${w.i}]: device listed twice.`, 'VALIDATION_ERROR');
      seen.add(`s${w.serial.id}`);
      if (w.serial.store_id !== fromId) throw AppError.unprocessable(`items[${w.i}]: device is not in the source store.`, 'SERIAL_OTHER_STORE');
      costT4 = M.strToT4(w.serial.unit_cost);
      await setSerialStatus(client, w.serial, ['in_stock'], 'in_stock', ', store_id = $4', [toId]);
    } else {
      if (product.track_serial) throw AppError.badRequest(`items[${w.i}]: "${product.name}" is serial-tracked; identify each device.`, 'SERIAL_REQUIRED');
      if (seen.has(`p${product.id}`)) throw AppError.badRequest(`items[${w.i}]: product listed twice.`, 'VALIDATION_ERROR');
      seen.add(`p${product.id}`);
      qty = int(w.it.quantity, `items[${w.i}].quantity`, { max: 1_000_000 });
      await assertAvailable(client, product, fromId, qty);
    }
    const { rows: it } = await client.query(
      `INSERT INTO stock_transfer_items (transfer_id, product_id, serial_id, quantity) VALUES ($1,$2,$3,$4) RETURNING id`,
      [t.id, product.id, w.serial ? w.serial.id : null, qty]);
    const base = { productId: product.id, serialId: w.serial ? w.serial.id : null, qty, unitCostT4: costT4, refType: 'stock_transfer', refId: t.id, userId, reason: t.transfer_number };
    await postMovement(client, { ...base, storeId: fromId, type: 'transfer_out', key: `transfer:${t.id}:out:${it[0].id}` });
    await postMovement(client, { ...base, storeId: toId, type: 'transfer_in', key: `transfer:${t.id}:in:${it[0].id}` });
  }
  return { transfer: await getTransfer(client, t.id), duplicate: false };
}

async function getTransfer(client, id) {
  const { rows } = await client.query(
    `SELECT t.*, f.name AS from_store_name, d.name AS to_store_name FROM stock_transfers t
       JOIN stores f ON f.id = t.from_store_id JOIN stores d ON d.id = t.to_store_id WHERE t.id = $1`, [id]);
  if (!rows[0]) throw AppError.notFound('Transfer not found.');
  const { rows: items } = await client.query(
    `SELECT i.*, p.name AS product_name, p.sku, ps.imei_1, ps.imei_2, ps.serial_number
       FROM stock_transfer_items i JOIN products p ON p.id = i.product_id LEFT JOIN product_serials ps ON ps.id = i.serial_id
      WHERE i.transfer_id = $1 ORDER BY i.id`, [id]);
  return { ...rows[0], items };
}

// ═════════════════════════════════════════════════════════════════════════════
// PRODUCT CREATION HELPER (opening stock goes through the ledger too)
// ═════════════════════════════════════════════════════════════════════════════
async function postOpeningStock(client, userId, { productId, qty, costT4 }) {
  if (!qty || qty <= 0) return null;
  const storeId = await getDefaultStoreId(client);
  return postMovement(client, {
    productId, storeId, type: 'opening_balance', qty, unitCostT4: costT4, refType: 'product', refId: productId, userId,
    reason: 'Initial stock entered at product creation', key: `opening:product:${productId}`,
  });
}

module.exports = {
  tx, mapPgError, int, str, dateStr, asArray, requireKey,
  getSettings, getDefaultStoreId, resolveStoreId, lockProducts, balanceAt, postMovement,
  findSerialByCode, lockSerial,
  createPurchase, updateDraftPurchase, confirmPurchase, cancelPurchase, getPurchase, receivePurchase, getReceipt,
  prepareSaleStock, commitSaleStock, reverseSaleStock,
  createCustomerReturn, inspectCustomerReturn, getCustomerReturn, changeSerialStatus,
  createSupplierReturn, getSupplierReturn,
  createAdjustment, getAdjustment, setProductTotalStock,
  createTransfer, getTransfer, postOpeningStock,
};