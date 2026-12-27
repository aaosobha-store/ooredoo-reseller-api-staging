'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const { escapeLike, sanitizeFormulaText } = require('../utils/validators');
const inv = require('../services/inventoryService');
const q = require('../services/inventoryQueries');

const created = (res, { duplicate, ...doc }, label) => {
  const [, value] = Object.entries(doc)[0];
  return duplicate
    ? sendSuccess(res, value, 200, `${label} already recorded (retry ignored).`)
    : sendCreated(res, value, `${label} recorded.`);
};
const auditDoc = (req, table, doc, description) =>
  audit({ userId: req.user.id, action: 'INSERT', table, recordId: doc.id, description, newValues: doc, ip: req.clientIp });

// ── brands ───────────────────────────────────────────────────────────────────
const listBrands = asyncHandler(async (_req, res) =>
  sendSuccess(res, (await db.query('SELECT * FROM brands ORDER BY name')).rows)
);

const createBrand = asyncHandler(async (req, res) => {
  const rawName = inv.str(req.body && req.body.name, 'name', 100, { optional: false });
  const name = sanitizeFormulaText(rawName);
  if (!name) throw AppError.badRequest('name must contain valid non-formula characters.', 'VALIDATION_ERROR');
  const row = await inv.tx(async (c) => (await c.query('INSERT INTO brands (name) VALUES ($1) RETURNING *', [name])).rows[0]);
  auditDoc(req, 'brands', row, 'brand created');
  sendCreated(res, row, 'Brand created.');
});

const updateBrand = asyncHandler(async (req, res) => {
  const id = inv.int(req.params.id, 'id');
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  let name = null;
  if (b.name !== undefined && b.name !== null) {
    const rawName = inv.str(b.name, 'name', 100, { optional: false });
    name = sanitizeFormulaText(rawName);
    if (!name) throw AppError.badRequest('name must contain valid non-formula characters.', 'VALIDATION_ERROR');
  }
  let isActive = null;
  if (b.is_active !== undefined) {
    if (typeof b.is_active !== 'boolean') {
      throw AppError.badRequest('is_active must be a boolean.', 'VALIDATION_ERROR');
    }
    isActive = b.is_active;
  }
  const row = await inv.tx(
    async (c) =>
      (
        await c.query(
          'UPDATE brands SET name = COALESCE($2, name), is_active = COALESCE($3, is_active) WHERE id = $1 RETURNING *',
          [id, name, isActive]
        )
      ).rows[0]
  );
  if (!row) throw AppError.notFound('Brand not found.');
  audit({
    userId: req.user.id,
    action: 'UPDATE',
    table: 'brands',
    recordId: row.id,
    newValues: row,
    description: 'brand updated',
    ip: req.clientIp,
  });
  sendSuccess(res, row, 200, 'Brand updated.');
});

// ── read models (admin) ──────────────────────────────────────────────────────
const stock = asyncHandler(async (req, res) => sendSuccess(res, await q.stockOverview(req.query)));
const valuation = asyncHandler(async (req, res) => sendSuccess(res, await q.valuation(req.query)));
const alerts = asyncHandler(async (req, res) => sendSuccess(res, await q.alerts(req.query)));
const movements = asyncHandler(async (req, res) => sendSuccess(res, await q.movements(req.query)));
const productHistory = asyncHandler(async (req, res) => sendSuccess(res, await q.productHistory(inv.int(req.params.id, 'id'))));
const serials = asyncHandler(async (req, res) => sendSuccess(res, await q.listSerials(req.query)));
const serialDetail = asyncHandler(async (req, res) => sendSuccess(res, await q.serialDetail(inv.int(req.params.id, 'id'))));
const serialLookup = asyncHandler(async (req, res) => sendSuccess(res, await q.serialLookup(req.query.code)));

// ── cashier-safe device endpoints (own store, sellable devices only, no cost/supplier data) ──
const cashierStore = async (userId) => (await db.query('SELECT store_id FROM users WHERE id = $1', [userId])).rows[0]?.store_id;

const availableSerials = asyncHandler(async (req, res) => {
  const productId = inv.int(req.query.product_id, 'product_id');
  const storeId =
    req.user.role === 'admin' && req.query.store_id
      ? inv.int(req.query.store_id, 'store_id')
      : await cashierStore(req.user.id);
  if (!storeId) throw AppError.badRequest('No store is assigned to this account.', 'NO_STORE');
  sendSuccess(res, await q.availableSerials(productId, storeId));
});

const resolveSerial = asyncHandler(async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const id = await inv.findSerialByCode(db, code);
  if (!id) throw AppError.notFound('No device with this IMEI / serial number.', 'SERIAL_NOT_FOUND');
  const { rows } = await db.query(
    `SELECT id, product_id, status, store_id, imei_1, imei_2, serial_number FROM product_serials WHERE id = $1`,
    [id]
  );
  const storeId = req.user.role === 'admin' ? null : await cashierStore(req.user.id);
  if (storeId && rows[0].store_id !== storeId) {
    throw AppError.notFound('No device with this IMEI / serial number in your store.', 'SERIAL_NOT_FOUND');
  }
  sendSuccess(res, rows[0]);
});

// ── status / adjustments / returns / transfers ───────────────────────────────
const changeSerialStatus = asyncHandler(async (req, res) => {
  const s = await inv.tx((c) => inv.changeSerialStatus(c, req.user.id, inv.int(req.params.id, 'id'), req.body || {}));
  audit({
    userId: req.user.id,
    action: 'UPDATE',
    table: 'product_serials',
    recordId: s.id,
    description: `status -> ${s.status}`,
    ip: req.clientIp,
  });
  sendSuccess(res, s, 200, 'Device status updated.');
});

const createAdjustment = asyncHandler(async (req, res) => {
  const r = await inv.tx((c) => inv.createAdjustment(c, req.user.id, req.body || {}));
  if (!r.duplicate) auditDoc(req, 'inventory_adjustments', r.adjustment, r.adjustment.reason);
  created(res, r, 'Adjustment');
});
const listAdjustments = asyncHandler(async (req, res) => sendSuccess(res, await q.listAdjustments(req.query)));
const getAdjustment = asyncHandler(async (req, res) => sendSuccess(res, await inv.getAdjustment(db, inv.int(req.params.id, 'id'))));

/**
 * Cashier-safe search of past returnable accessory/product sales in the caller's own store.
 * Supports searching by Ticket/Sale ID (#123 or 123-2), IMEI / Serial number, Product name,
 * or Customer name/phone — including walk-in sales from previous sessions with no customer linked.
 */
const searchReturnableSales = asyncHandler(async (req, res) => {
  const storeId =
    req.user.role === 'admin' && req.query.store_id
      ? inv.int(req.query.store_id, 'store_id')
      : await cashierStore(req.user.id);
  if (req.user.role !== 'admin' && !storeId) {
    throw AppError.badRequest('No store is assigned to this account.', 'NO_STORE');
  }

  if (req.query.q !== undefined && typeof req.query.q !== 'string') {
    throw AppError.badRequest('q must be a string.', 'VALIDATION_ERROR');
  }
  const rawQ = (req.query.q || '').trim().slice(0, 100);
  const days = Math.min(Math.max(parseInt(String(req.query.days || '30'), 10) || 30, 1), 365);

  // Extract numeric sale ID if user typed "#123", "123", or multi-item ticket "123-2"
  const ticketMatch = /^#?(\d{1,10})(?:-\d+)?$/.exec(rawQ);
  const parsedTicket = ticketMatch ? Number(ticketMatch[1]) : null;
  const ticketId =
    parsedTicket !== null && Number.isSafeInteger(parsedTicket) && parsedTicket > 0 && parsedTicket <= 2_147_483_647
      ? parsedTicket
      : null;
  const cleanSerial = rawQ.replace(/[\s\-]/g, '');

  const params = [];
  const where = ['sa.is_voided = FALSE', 'sa.returned_at IS NULL'];

  if (storeId) {
    params.push(storeId);
    where.push(`cs.store_id = $${params.length}`);
  }

  if (rawQ) {
    const orClauses = [];
    if (ticketId) {
      params.push(ticketId);
      orClauses.push(`sa.id = $${params.length}`);
    }
    const escapedQ = escapeLike(rawQ, 100);
    if (escapedQ) {
      params.push(`%${escapedQ}%`);
      const likeIdx = params.length;
      orClauses.push(
        `sa.product_name_snapshot ILIKE $${likeIdx} ESCAPE '\\'`,
        `sa.category_name_snapshot ILIKE $${likeIdx} ESCAPE '\\'`,
        `COALESCE(c.first_name || ' ' || c.last_name, '') ILIKE $${likeIdx} ESCAPE '\\'`,
        `COALESCE(c.phone_number, '') ILIKE $${likeIdx} ESCAPE '\\'`
      );
    }
    if (cleanSerial.length >= 4) {
      const escapedSerial = escapeLike(cleanSerial, 64);
      if (escapedSerial) {
        params.push(`%${escapedSerial}%`);
        const serIdx = params.length;
        orClauses.push(
          `COALESCE(ps.imei_1, '') ILIKE $${serIdx} ESCAPE '\\'`,
          `COALESCE(ps.imei_2, '') ILIKE $${serIdx} ESCAPE '\\'`,
          `COALESCE(ps.serial_number, '') ILIKE $${serIdx} ESCAPE '\\'`
        );
      }
    }
    if (orClauses.length) {
      where.push(`(${orClauses.join(' OR ')})`);
    }
    // Only apply date window when browsing by name/text (exact Ticket # or 8+ char IMEI/S/N searches all time)
    if (!ticketId && cleanSerial.length < 8) {
      params.push(days);
      where.push(`cs.session_date >= (NOW() AT TIME ZONE 'Africa/Algiers')::date - make_interval(days => $${params.length})`);
    }
  } else {
    params.push(days);
    where.push(`cs.session_date >= (NOW() AT TIME ZONE 'Africa/Algiers')::date - make_interval(days => $${params.length})`);
  }

  const { rows } = await db.query(
    `SELECT sa.id,
            sa.session_id,
            to_char(cs.session_date, 'YYYY-MM-DD') AS session_date,
            sa.sold_at,
            sa.product_id,
            sa.product_name_snapshot AS product_name,
            sa.category_name_snapshot AS category_name,
            sa.price_snapshot AS price,
            sa.serial_id,
            ps.imei_1,
            ps.imei_2,
            ps.serial_number,
            c.id AS customer_id,
            CASE WHEN c.id IS NOT NULL THEN TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')) ELSE NULL END AS customer_name,
            c.phone_number AS customer_phone,
            u.full_name AS cashier_name,
            st.name AS store_name
       FROM session_accessory_sales sa
       JOIN cashier_sessions cs ON cs.id = sa.session_id
       JOIN users u ON u.id = cs.cashier_id
       JOIN stores st ON st.id = cs.store_id
       LEFT JOIN product_serials ps ON ps.id = sa.serial_id
       LEFT JOIN customers c ON c.id = sa.customer_id
      WHERE ${where.join(' AND ')}
      ORDER BY sa.sold_at DESC, sa.id DESC
      LIMIT 40`,
    params
  );

  sendSuccess(res, rows);
});

const createCustomerReturn = asyncHandler(async (req, res) => {
  const rawBody = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const body = { ...rawBody };

  if (req.user.role !== 'admin') {
    // CT-06: Completely ignore any client-supplied refund_session_id for non-admins!
    delete body.refund_session_id;

    const mine = req.user.store_id || (await cashierStore(req.user.id));
    if (!mine) {
      throw AppError.badRequest('No store is assigned to this account.', 'NO_STORE');
    }

    const sid = body.accessory_sale_id ? inv.int(body.accessory_sale_id, 'accessory_sale_id') : null;
    const serialId = body.serial_id ? inv.int(body.serial_id, 'serial_id') : null;
    const serialCode = typeof body.serial_code === 'string' ? body.serial_code.trim() : '';

    if (!sid && !serialId && !serialCode) {
      throw AppError.badRequest(
        'Provide a sale (Ticket #) or device IMEI / serial number for cashier returns.',
        'VALIDATION_ERROR'
      );
    }

    if (sid) {
      const { rows } = await db.query(
        'SELECT cs.store_id FROM session_accessory_sales sa JOIN cashier_sessions cs ON cs.id = sa.session_id WHERE sa.id = $1',
        [sid]
      );
      if (!rows[0] || rows[0].store_id !== mine) throw AppError.notFound('Sale not found in your store.');
    } else {
      const resolvedId = serialId || (await inv.findSerialByCode(db, serialCode));
      if (!resolvedId) throw AppError.notFound('Device not found.');
      const { rows } = await db.query(
        `SELECT ps.store_id, cs.store_id AS sale_store_id
           FROM product_serials ps
           LEFT JOIN session_accessory_sales sa ON sa.id = ps.sale_item_id
           LEFT JOIN cashier_sessions cs ON cs.id = sa.session_id
          WHERE ps.id = $1`,
        [resolvedId]
      );
      const effectiveStore = rows[0]?.sale_store_id || rows[0]?.store_id;
      if (!rows[0] || effectiveStore !== mine) throw AppError.notFound('Device sale not found in your store.');
    }

    // Always resolve the cashier's own active 'open' session in their assigned store
    const { rows: openSess } = await db.query(
      `SELECT id FROM cashier_sessions WHERE cashier_id = $1 AND store_id = $2 AND status = 'open' ORDER BY id DESC LIMIT 1`,
      [req.user.id, mine]
    );
    body.refund_session_id = openSess[0] ? openSess[0].id : null;
  }

  const r = await inv.tx((c) =>
    inv.createCustomerReturn(c, req.user.id, body, { userRole: req.user.role })
  );
  if (!r.duplicate) auditDoc(req, 'customer_returns', r.customerReturn, 'customer return (pending inspection)');
  created(res, r, 'Customer return');
});

const inspectCustomerReturn = asyncHandler(async (req, res) => {
  const r = await inv.tx((c) => inv.inspectCustomerReturn(c, req.user.id, inv.int(req.params.id, 'id'), req.body || {}));
  audit({
    userId: req.user.id,
    action: 'UPDATE',
    table: 'customer_returns',
    recordId: r.customerReturn.id,
    description: `inspected: ${r.customerReturn.disposition}`,
    ip: req.clientIp,
  });
  sendSuccess(res, r.customerReturn, 200, 'Inspection recorded.');
});
const listCustomerReturns = asyncHandler(async (req, res) => sendSuccess(res, await q.listCustomerReturns(req.query)));

const createSupplierReturn = asyncHandler(async (req, res) => {
  const r = await inv.tx((c) => inv.createSupplierReturn(c, req.user.id, req.body || {}));
  if (!r.duplicate) auditDoc(req, 'supplier_returns', r.supplierReturn, r.supplierReturn.reason);
  created(res, r, 'Supplier return');
});
const listSupplierReturns = asyncHandler(async (req, res) => sendSuccess(res, await q.listSupplierReturns(req.query)));

const createTransfer = asyncHandler(async (req, res) => {
  const r = await inv.tx((c) => inv.createTransfer(c, req.user.id, req.body || {}));
  if (!r.duplicate) auditDoc(req, 'stock_transfers', r.transfer, 'stock transfer');
  created(res, r, 'Transfer');
});
const listTransfers = asyncHandler(async (req, res) => sendSuccess(res, await q.listTransfers(req.query)));

// ── reconciliation ───────────────────────────────────────────────────────────
const reconcile = asyncHandler(async (_req, res) => sendSuccess(res, await q.reconcile()));
const rebuild = asyncHandler(async (req, res) => {
  if (!req.body || req.body.confirm !== true) {
    throw AppError.badRequest('Send {"confirm": true} to rebuild balances from the ledger.', 'CONFIRM_REQUIRED');
  }
  const result = await inv.tx((c) => q.rebuildBalances(c));
  audit({
    userId: req.user.id,
    action: 'UPDATE',
    table: 'stock_balances',
    recordId: 0,
    description: 'balances rebuilt from ledger',
    ip: req.clientIp,
  });
  sendSuccess(res, result, 200, 'Balances rebuilt from the ledger.');
});

module.exports = {
  listBrands, createBrand, updateBrand, stock, valuation, alerts, movements, productHistory, serials, serialDetail, serialLookup,
  availableSerials, resolveSerial, changeSerialStatus, createAdjustment, listAdjustments, getAdjustment,
  searchReturnableSales, createCustomerReturn, inspectCustomerReturn, listCustomerReturns, createSupplierReturn, listSupplierReturns,
  createTransfer, listTransfers, reconcile, rebuild,
};
