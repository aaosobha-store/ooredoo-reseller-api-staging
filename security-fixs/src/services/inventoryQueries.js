'use strict';

// Read-side of the inventory module (stock, valuation, alerts, histories, reconciliation).
// Valuation follows the costing policy: quantity-based = on-hand x weighted average cost,
// serialized = SUM of each device's own landed cost.

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { parseDateOnly, escapeLike, algiersTodayStr } = require('../utils/validators');
const { int } = require('./inventoryService');

const page = (query = {}, def = 50, max = 200) => {
  const rawLimit = query.limit !== undefined ? parseInt(String(query.limit), 10) : def;
  const rawOffset = query.offset !== undefined ? parseInt(String(query.offset), 10) : 0;
  const limit = Math.min(max, Math.max(1, Number.isNaN(rawLimit) ? def : rawLimit));
  const offset = Math.min(1_000_000, Math.max(0, Number.isNaN(rawOffset) ? 0 : rawOffset));
  return { limit, offset };
};
const optInt = (v, f) => (v === undefined || v === null || v === '' ? null : int(v, f));

// ── stock overview (per product; optionally one store) ───────────────────────
async function stockOverview(query = {}) {
  const storeId = optInt(query.store_id, 'store_id');
  let search = null;
  if (query.search !== undefined && query.search !== null && String(query.search).trim() !== '') {
    if (typeof query.search !== 'string') {
      throw AppError.badRequest('search must be a string.', 'VALIDATION_ERROR');
    }
    const escaped = escapeLike(query.search.toLowerCase(), 100);
    if (escaped) search = `%${escaped}%`;
  }
  const { limit, offset } = page(query, 100, 500);

  const { rows } = await db.query(
    `SELECT p.id, p.sku, p.name, p.barcode, p.track_serial, p.unit, p.is_active,
            p.low_stock_threshold AS min_stock, p.reorder_level,
            p.avg_cost, p.last_purchase_price, p.price AS sale_price,
            COALESCE(b.qty, 0)::int AS on_hand,
            COALESCE(rs.reserved, 0)::int AS reserved,
            (COALESCE(b.qty, 0) - COALESCE(rs.reserved, 0))::int AS available,
            COALESCE(oo.on_order, 0)::int AS on_order,
            ROUND(CASE WHEN p.track_serial THEN COALESCE(sv.value, 0) ELSE COALESCE(b.qty, 0) * p.avg_cost END, 2) AS stock_value,
            br.name AS brand_name, pc.name AS category_name,
            COUNT(*) OVER() AS total_count
       FROM products p
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN product_categories pc ON pc.id = p.category_id
       LEFT JOIN (SELECT product_id, SUM(quantity) AS qty FROM stock_balances
                   WHERE ($1::int IS NULL OR store_id = $1) GROUP BY product_id) b ON b.product_id = p.id
       LEFT JOIN (SELECT product_id, COUNT(*) AS reserved FROM product_serials
                   WHERE status = 'reserved' AND ($1::int IS NULL OR store_id = $1) GROUP BY product_id) rs ON rs.product_id = p.id
       LEFT JOIN (SELECT product_id, SUM(unit_cost) AS value FROM product_serials
                   WHERE status IN ('in_stock','reserved') AND ($1::int IS NULL OR store_id = $1) GROUP BY product_id) sv ON sv.product_id = p.id
       LEFT JOIN (SELECT pi.product_id, SUM(pi.quantity_ordered - pi.quantity_received) AS on_order
                    FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
                   WHERE pu.status IN ('ordered','partially_received') GROUP BY pi.product_id) oo ON oo.product_id = p.id
      WHERE ($2::int IS NULL OR p.id = $2)
        AND ($3::text IS NULL OR lower(p.name) LIKE $3 ESCAPE '\\' OR lower(p.sku) LIKE $3 ESCAPE '\\' OR lower(COALESCE(p.barcode,'')) LIKE $3 ESCAPE '\\')
      ORDER BY p.name
      LIMIT $4 OFFSET $5`,
    [storeId, optInt(query.product_id, 'product_id'), search, limit, offset]
  );
  const total = rows[0] ? Number(rows[0].total_count) : 0;
  return { total, items: rows.map(({ total_count, ...r }) => r) };
}

async function stockByStore(productId) {
  const { rows } = await db.query(
    `SELECT sb.store_id, s.name AS store_name, sb.quantity FROM stock_balances sb JOIN stores s ON s.id = sb.store_id
      WHERE sb.product_id = $1 ORDER BY s.name`,
    [productId]
  );
  return rows;
}

async function valuation(query = {}) {
  const storeId = optInt(query.store_id, 'store_id');
  const { rows } = await db.query(
    `SELECT COALESCE(pc.name, '—') AS category_name,
            SUM(COALESCE(b.qty,0))::int AS units,
            ROUND(SUM(CASE WHEN p.track_serial THEN COALESCE(sv.value,0) ELSE COALESCE(b.qty,0) * p.avg_cost END), 2) AS value
       FROM products p
       LEFT JOIN product_categories pc ON pc.id = p.category_id
       LEFT JOIN (SELECT product_id, SUM(quantity) AS qty FROM stock_balances WHERE ($1::int IS NULL OR store_id=$1) GROUP BY product_id) b ON b.product_id = p.id
       LEFT JOIN (SELECT product_id, SUM(unit_cost) AS value FROM product_serials WHERE status IN ('in_stock','reserved') AND ($1::int IS NULL OR store_id=$1) GROUP BY product_id) sv ON sv.product_id = p.id
      GROUP BY pc.name ORDER BY value DESC NULLS LAST`,
    [storeId]
  );
  const total = rows.reduce((s, r) => s + Number(r.value || 0), 0);
  return {
    costing: { quantity_based: 'weighted_average', serialized: 'specific_unit_cost' },
    total_value: total.toFixed(2),
    total_units: rows.reduce((s, r) => s + r.units, 0),
    by_category: rows,
  };
}

// ── alerts ───────────────────────────────────────────────────────────────────
async function alerts(query = {}) {
  const storeId = optInt(query.store_id, 'store_id');
  const { rows } = await db.query(
    `SELECT * FROM (
       SELECT p.id, p.sku, p.name, p.track_serial, p.low_stock_threshold AS min_stock, p.reorder_level,
              COALESCE(b.qty,0)::int AS on_hand, COALESCE(oo.on_order,0)::int AS on_order
         FROM products p
         LEFT JOIN (SELECT product_id, SUM(quantity) AS qty FROM stock_balances WHERE ($1::int IS NULL OR store_id=$1) GROUP BY product_id) b ON b.product_id = p.id
         LEFT JOIN (SELECT pi.product_id, SUM(pi.quantity_ordered - pi.quantity_received) AS on_order
                      FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
                     WHERE pu.status IN ('ordered','partially_received') GROUP BY pi.product_id) oo ON oo.product_id = p.id
        WHERE p.is_active) x
      WHERE on_hand = 0 OR on_hand <= COALESCE(min_stock, 0) OR (reorder_level IS NOT NULL AND on_hand <= reorder_level)
      ORDER BY on_hand, name`,
    [storeId]
  );
  return rows.map((r) => ({
    ...r,
    level: r.on_hand === 0 ? 'out_of_stock' : r.on_hand <= (r.min_stock ?? 0) ? 'below_minimum' : 'reorder',
  }));
}

// ── ledger ───────────────────────────────────────────────────────────────────
async function movements(query = {}) {
  const { limit, offset } = page(query);
  const conds = [];
  const params = [];
  const add = (sql, v) => {
    params.push(v);
    conds.push(sql.replaceAll('?', `$${params.length}`));
  };

  if (query.product_id) add('m.product_id = ?', int(query.product_id, 'product_id'));
  if (query.store_id) add('m.store_id = ?', int(query.store_id, 'store_id'));
  if (query.serial_id) add('m.serial_id = ?', int(query.serial_id, 'serial_id'));
  if (query.movement_type) add('m.movement_type = ?', String(query.movement_type).slice(0, 50));
  if (query.reference_type) add('m.reference_type = ?', String(query.reference_type).slice(0, 50));
  if (query.reference_id) add('m.reference_id = ?', int(query.reference_id, 'reference_id'));

  let fromDate = null;
  let toDate = null;
  if (query.from !== undefined && query.from !== '') {
    fromDate = parseDateOnly(query.from, 'from');
    add('m.movement_date >= ?::date', fromDate);
  }
  if (query.to !== undefined && query.to !== '') {
    toDate = parseDateOnly(query.to, 'to');
    add('m.movement_date < (?::date + 1)', toDate);
  }
  if (fromDate && toDate && fromDate > toDate) {
    throw AppError.badRequest('"to" must be on or after "from".', 'INVALID_DATE_RANGE');
  }

  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  params.push(limit, offset);
  const { rows } = await db.query(
    `SELECT m.id, m.movement_date, m.movement_type, m.quantity_in, m.quantity_out, m.unit_cost, m.reference_type, m.reference_id,
            m.reason, m.reverses_movement_id, m.store_id, st.name AS store_name, m.product_id, p.name AS product_name, p.sku,
            m.serial_id, ps.imei_1, ps.serial_number, u.full_name AS created_by_name, COUNT(*) OVER() AS total_count
       FROM stock_movements m
       JOIN products p ON p.id = m.product_id JOIN stores st ON st.id = m.store_id
       LEFT JOIN product_serials ps ON ps.id = m.serial_id LEFT JOIN users u ON u.id = m.created_by
       ${where} ORDER BY m.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return { total: rows[0] ? Number(rows[0].total_count) : 0, items: rows.map(({ total_count, ...r }) => r) };
}

// ── product history: purchases, supplier prices, sales + margin ──────────────
async function productHistory(productId) {
  const { rows: prod } = await db.query(
    `SELECT p.*, br.name AS brand_name, pc.name AS category_name FROM products p
       LEFT JOIN brands br ON br.id = p.brand_id LEFT JOIN product_categories pc ON pc.id = p.category_id WHERE p.id = $1`,
    [productId]
  );
  if (!prod[0]) throw AppError.notFound('Product not found.');

  const { rows: purchases } = await db.query(
    `SELECT pu.id AS purchase_id, pu.purchase_number, pu.purchase_date, pu.status, pu.supplier_invoice_number,
            s.id AS supplier_id, s.name AS supplier_name, pi.quantity_ordered, pi.quantity_received,
            pi.unit_purchase_price, pi.discount_amount, pi.tax_rate, pi.tax_recoverable, pi.allocated_additional_cost, pi.unit_landed_cost
       FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id JOIN suppliers s ON s.id = pu.supplier_id
      WHERE pi.product_id = $1 AND pu.status <> 'cancelled' ORDER BY pu.purchase_date DESC, pi.id DESC LIMIT 200`,
    [productId]
  );

  const { rows: suppliers } = await db.query(
    `SELECT ps.supplier_id, s.name AS supplier_name, ps.supplier_product_code, ps.last_quoted_price, ps.quoted_at,
            ps.last_purchase_price, ps.last_purchase_at, ps.minimum_order_qty, ps.lead_time_days, ps.is_preferred
       FROM product_suppliers ps JOIN suppliers s ON s.id = ps.supplier_id WHERE ps.product_id = $1 ORDER BY ps.is_preferred DESC, s.name`,
    [productId]
  );

  const { rows: sales } = await db.query(
    `SELECT sa.id, sa.sold_at, sa.price_snapshot AS sale_price, sa.unit_cost_snapshot AS unit_cost, sa.real_price_snapshot,
            sa.is_voided, sa.returned_at, sa.serial_id,
            CASE WHEN sa.unit_cost_snapshot IS NULL THEN NULL ELSE ROUND(sa.price_snapshot - sa.unit_cost_snapshot, 2) END AS gross_margin
       FROM session_accessory_sales sa WHERE sa.product_id = $1 ORDER BY sa.sold_at DESC LIMIT 200`,
    [productId]
  );

  const { rows: margin } = await db.query(
    `SELECT COUNT(*)::int AS units_sold, ROUND(SUM(price_snapshot),2) AS revenue,
            ROUND(SUM(unit_cost_snapshot),2) AS cogs, ROUND(SUM(price_snapshot - unit_cost_snapshot),2) AS gross_margin,
            COUNT(*) FILTER (WHERE unit_cost_snapshot IS NULL)::int AS legacy_units_without_cost
       FROM session_accessory_sales WHERE product_id = $1 AND NOT is_voided AND returned_at IS NULL`,
    [productId]
  );

  const { rows: serialCounts } = await db.query(
    `SELECT status, COUNT(*)::int AS count FROM product_serials WHERE product_id = $1 GROUP BY status ORDER BY status`,
    [productId]
  );

  return {
    product: prod[0],
    stock_by_store: await stockByStore(productId),
    purchases,
    suppliers,
    sales,
    sales_summary: margin[0],
    serial_status_counts: serialCounts,
  };
}

// ── devices ──────────────────────────────────────────────────────────────────
async function listSerials(query = {}) {
  const { limit, offset } = page(query);
  const conds = [];
  const params = [];
  const add = (sql, v) => {
    params.push(v);
    conds.push(sql.replaceAll('?', `$${params.length}`));
  };
  if (query.product_id) add('ps.product_id = ?', int(query.product_id, 'product_id'));
  if (query.store_id) add('ps.store_id = ?', int(query.store_id, 'store_id'));
  if (query.status) add('ps.status = ?', String(query.status).slice(0, 40));
  if (query.q !== undefined && query.q !== null && String(query.q).trim() !== '') {
    if (typeof query.q !== 'string') {
      throw AppError.badRequest('q must be a string.', 'VALIDATION_ERROR');
    }
    const cleanQ = escapeLike(query.q.trim().toUpperCase().replace(/\s+/g, ''), 100);
    if (cleanQ) {
      add(`ps.id IN (SELECT serial_id FROM serial_identifiers WHERE identifier LIKE ? ESCAPE '\\')`, `%${cleanQ}%`);
    }
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  params.push(limit, offset);
  const { rows } = await db.query(
    `SELECT ps.id, ps.product_id, p.name AS product_name, p.sku, ps.imei_1, ps.imei_2, ps.serial_number, ps.status, ps.store_id,
            st.name AS store_name, ps.unit_cost, ps.purchase_date, ps.warranty_start_date, ps.warranty_end_date,
            pu.purchase_number, s.name AS supplier_name, COUNT(*) OVER() AS total_count
       FROM product_serials ps JOIN products p ON p.id = ps.product_id JOIN stores st ON st.id = ps.store_id
       LEFT JOIN purchase_items pi ON pi.id = ps.purchase_item_id LEFT JOIN purchases pu ON pu.id = pi.purchase_id
       LEFT JOIN suppliers s ON s.id = pu.supplier_id
       ${where} ORDER BY ps.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return { total: rows[0] ? Number(rows[0].total_count) : 0, items: rows.map(({ total_count, ...r }) => r) };
}

/** Cashier-safe list: only sellable devices in the cashier's own store, no cost / supplier data. */
async function availableSerials(productId, storeId) {
  const { rows } = await db.query(
    `SELECT id, product_id, imei_1, imei_2, serial_number FROM product_serials
      WHERE product_id = $1 AND store_id = $2 AND status = 'in_stock' ORDER BY id LIMIT 500`,
    [productId, storeId]
  );
  return rows;
}

async function serialDetail(id) {
  const { rows } = await db.query(
    `SELECT ps.*, p.name AS product_name, p.sku, st.name AS store_name,
            pi.unit_purchase_price, pi.unit_landed_cost, pu.id AS purchase_id, pu.purchase_number, pu.supplier_invoice_number,
            pu.purchase_date AS purchase_document_date, s.id AS supplier_id, s.name AS supplier_name, gr.receipt_number, gr.received_at
       FROM product_serials ps JOIN products p ON p.id = ps.product_id JOIN stores st ON st.id = ps.store_id
       LEFT JOIN purchase_items pi ON pi.id = ps.purchase_item_id LEFT JOIN purchases pu ON pu.id = pi.purchase_id
       LEFT JOIN suppliers s ON s.id = pu.supplier_id
       LEFT JOIN goods_receipt_items gri ON gri.id = ps.receipt_item_id LEFT JOIN goods_receipts gr ON gr.id = gri.receipt_id
      WHERE ps.id = $1`,
    [id]
  );
  if (!rows[0]) throw AppError.notFound('Device not found.');
  const d = rows[0];
  const today = algiersTodayStr();
  const warranty = !d.warranty_end_date
    ? 'none'
    : String(d.warranty_end_date.toISOString ? d.warranty_end_date.toISOString().slice(0, 10) : d.warranty_end_date) >= today
    ? 'active'
    : 'expired';

  const { rows: sales } = await db.query(
    `SELECT sa.id, sa.sold_at, sa.price_snapshot AS sale_price, sa.unit_cost_snapshot AS unit_cost, sa.is_voided, sa.returned_at, sa.customer_id,
            c.first_name || ' ' || c.last_name AS customer_name, c.phone_number AS customer_phone
       FROM session_accessory_sales sa LEFT JOIN customers c ON c.id = sa.customer_id WHERE sa.serial_id = $1 ORDER BY sa.id`,
    [id]
  );
  const { rows: moves } = await db.query(
    `SELECT id, movement_date, movement_type, quantity_in, quantity_out, unit_cost, reference_type, reference_id, reason, store_id
       FROM stock_movements WHERE serial_id = $1 ORDER BY id`,
    [id]
  );
  const { rows: returns } = await db.query(
    `SELECT id, return_number, status, disposition, reason, created_at, inspected_at FROM customer_returns WHERE serial_id = $1 ORDER BY id`,
    [id]
  );
  const { rows: supplierReturns } = await db.query(
    `SELECT sr.id, sr.return_number, sr.return_date, sr.reason FROM supplier_return_items i JOIN supplier_returns sr ON sr.id = i.supplier_return_id
      WHERE i.serial_id = $1 ORDER BY sr.id`,
    [id]
  );
  return { ...d, warranty_status: warranty, sales, movements: moves, customer_returns: returns, supplier_returns: supplierReturns };
}

/** Looks a device up by scanned IMEI/serial. */
async function serialLookup(code) {
  const { normalizeLookupCode } = require('../utils/inventoryMath');
  const { rows } = await db.query(
    `SELECT ps.id FROM serial_identifiers si JOIN product_serials ps ON ps.id = si.serial_id WHERE si.identifier = $1`,
    [normalizeLookupCode(code)]
  );
  if (!rows[0]) throw AppError.notFound('No device with this IMEI / serial number.', 'SERIAL_NOT_FOUND');
  return serialDetail(rows[0].id);
}

// ── list endpoints for documents ─────────────────────────────────────────────
async function listPurchases(query = {}) {
  const { limit, offset } = page(query);
  const conds = [];
  const params = [];
  const add = (sql, v) => {
    params.push(v);
    conds.push(sql.replaceAll('?', `$${params.length}`));
  };

  if (query.supplier_id) add('pu.supplier_id = ?', int(query.supplier_id, 'supplier_id'));
  if (query.status) add('pu.status = ?', String(query.status).slice(0, 40));
  if (query.q !== undefined && query.q !== null && String(query.q).trim() !== '') {
    if (typeof query.q !== 'string') {
      throw AppError.badRequest('q must be a string.', 'VALIDATION_ERROR');
    }
    const cleanQ = escapeLike(query.q, 100);
    if (cleanQ) {
      add(`(pu.purchase_number ILIKE ? ESCAPE '\\' OR pu.supplier_invoice_number ILIKE ? ESCAPE '\\')`, `%${cleanQ}%`);
    }
  }

  let fromDate = null;
  let toDate = null;
  if (query.from !== undefined && query.from !== '') {
    fromDate = parseDateOnly(query.from, 'from');
    add('pu.purchase_date >= ?::date', fromDate);
  }
  if (query.to !== undefined && query.to !== '') {
    toDate = parseDateOnly(query.to, 'to');
    add('pu.purchase_date <= ?::date', toDate);
  }
  if (fromDate && toDate && fromDate > toDate) {
    throw AppError.badRequest('"to" must be on or after "from".', 'INVALID_DATE_RANGE');
  }

  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  params.push(limit, offset);
  const { rows } = await db.query(
    `SELECT pu.id, pu.purchase_number, pu.supplier_invoice_number, pu.purchase_date, pu.status, pu.grand_total, pu.store_id,
            s.name AS supplier_name,
            COALESCE(pay.paid, 0) AS amount_paid,
            COALESCE((SELECT SUM(credit_total) FROM supplier_returns WHERE purchase_id = pu.id), 0) AS credit_total,
            GREATEST(
              0,
              pu.grand_total
              - COALESCE(pay.paid, 0)
              - COALESCE((SELECT SUM(credit_total) FROM supplier_returns WHERE purchase_id = pu.id), 0)
            ) AS amount_due,
            (SELECT COALESCE(SUM(quantity_ordered),0) FROM purchase_items WHERE purchase_id = pu.id)::int AS qty_ordered,
            (SELECT COALESCE(SUM(quantity_received),0) FROM purchase_items WHERE purchase_id = pu.id)::int AS qty_received,
            COUNT(*) OVER() AS total_count
       FROM purchases pu
       JOIN suppliers s ON s.id = pu.supplier_id
       LEFT JOIN (SELECT purchase_id, SUM(amount) AS paid FROM supplier_payments GROUP BY purchase_id) pay ON pay.purchase_id = pu.id
       ${where}
      ORDER BY pu.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return { total: rows[0] ? Number(rows[0].total_count) : 0, items: rows.map(({ total_count, ...r }) => r) };
}

async function listCustomerReturns(query = {}) {
  const { limit, offset } = page(query);
  const params = [];
  let where = '';
  if (query.status) {
    params.push(String(query.status).slice(0, 40));
    where = `WHERE cr.status = $1`;
  }
  params.push(limit, offset);
  const { rows } = await db.query(
    `SELECT cr.*, p.name AS product_name, p.sku, ps.imei_1, ps.serial_number, ps.status AS serial_status
       FROM customer_returns cr JOIN products p ON p.id = cr.product_id LEFT JOIN product_serials ps ON ps.id = cr.serial_id
       ${where} ORDER BY cr.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return rows;
}

async function listAdjustments(query = {}) {
  const { limit, offset } = page(query);
  const { rows } = await db.query(
    `SELECT a.*, st.name AS store_name, u.full_name AS created_by_name,
            (SELECT COUNT(*) FROM inventory_adjustment_items WHERE adjustment_id = a.id)::int AS item_count
       FROM inventory_adjustments a JOIN stores st ON st.id = a.store_id JOIN users u ON u.id = a.created_by
      ORDER BY a.id DESC LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return rows;
}

async function listSupplierReturns(query = {}) {
  const { limit, offset } = page(query);
  const { rows } = await db.query(
    `SELECT sr.*, s.name AS supplier_name FROM supplier_returns sr JOIN suppliers s ON s.id = sr.supplier_id
      ORDER BY sr.id DESC LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return rows;
}

async function listTransfers(query = {}) {
  const { limit, offset } = page(query);
  const { rows } = await db.query(
    `SELECT t.*, f.name AS from_store_name, d.name AS to_store_name FROM stock_transfers t
       JOIN stores f ON f.id = t.from_store_id JOIN stores d ON d.id = t.to_store_id ORDER BY t.id DESC LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return rows;
}

// ── reconciliation ───────────────────────────────────────────────────────────
async function reconcile(client = db) {
  const { rows: ledger } = await client.query(
    `SELECT COALESCE(l.product_id, b.product_id) AS product_id, COALESCE(l.store_id, b.store_id) AS store_id,
            COALESCE(l.q, 0)::int AS ledger_qty, COALESCE(b.quantity, 0) AS balance_qty
       FROM (SELECT product_id, store_id, SUM(quantity_in - quantity_out) AS q FROM stock_movements GROUP BY 1,2) l
       FULL JOIN stock_balances b ON b.product_id = l.product_id AND b.store_id = l.store_id
      WHERE COALESCE(l.q, 0) <> COALESCE(b.quantity, 0)`
  );
  const { rows: cache } = await client.query(
    `SELECT p.id AS product_id, COALESCE(p.stock_quantity, 0) AS cached_qty, COALESCE(SUM(b.quantity), 0)::int AS balance_qty
       FROM products p LEFT JOIN stock_balances b ON b.product_id = p.id GROUP BY p.id
     HAVING COALESCE(p.stock_quantity, 0) <> COALESCE(SUM(b.quantity), 0)`
  );
  const { rows: serials } = await client.query(
    `SELECT COALESCE(d.product_id, b.product_id) AS product_id, COALESCE(d.store_id, b.store_id) AS store_id,
            COALESCE(d.n, 0)::int AS devices_on_hand, COALESCE(b.quantity, 0) AS balance_qty
       FROM (SELECT product_id, store_id, COUNT(*) AS n FROM product_serials WHERE status IN ('in_stock','reserved') GROUP BY 1,2) d
       FULL JOIN (SELECT sb.* FROM stock_balances sb JOIN products p ON p.id = sb.product_id AND p.track_serial) b
              ON b.product_id = d.product_id AND b.store_id = d.store_id
      WHERE COALESCE(d.n, 0) <> COALESCE(b.quantity, 0)`
  );
  const problems = [
    ...ledger.map((r) => ({ check: 'ledger_vs_balance', ...r })),
    ...cache.map((r) => ({ check: 'product_cache_vs_balances', ...r })),
    ...serials.map((r) => ({ check: 'devices_vs_balance', ...r })),
  ];
  return { ok: problems.length === 0, problems };
}

/** Rebuilds balances + the products cache FROM THE LEDGER. Locks writers out while it runs. */
async function rebuildBalances(client) {
  await client.query('LOCK TABLE stock_movements, stock_balances IN SHARE ROW EXCLUSIVE MODE');
  await client.query(
    `INSERT INTO stock_balances (product_id, store_id, quantity)
     SELECT product_id, store_id, SUM(quantity_in - quantity_out)::int FROM stock_movements GROUP BY product_id, store_id
     ON CONFLICT (product_id, store_id) DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = now()`
  );
  await client.query(
    `UPDATE stock_balances sb SET quantity = 0, updated_at = now()
      WHERE quantity <> 0 AND NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.product_id = sb.product_id AND m.store_id = sb.store_id)`
  );
  await client.query(
    `UPDATE products p SET stock_quantity = COALESCE((SELECT SUM(quantity) FROM stock_balances b WHERE b.product_id = p.id), 0)
      WHERE stock_quantity IS DISTINCT FROM COALESCE((SELECT SUM(quantity) FROM stock_balances b WHERE b.product_id = p.id), 0)`
  );
  return reconcile(client);
}

module.exports = {
  stockOverview, stockByStore, valuation, alerts, movements, productHistory,
  listSerials, availableSerials, serialDetail, serialLookup,
  listPurchases, listCustomerReturns, listAdjustments, listSupplierReturns, listTransfers,
  reconcile, rebuildBalances,
};
