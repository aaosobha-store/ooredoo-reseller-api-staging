'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const inv = require('../services/inventoryService');
const q = require('../services/inventoryQueries');
const { boundStore } = require('../utils/storeDocuments');

const created = (res, { duplicate, ...doc }, label) => {
  const [key, value] = Object.entries(doc)[0];
  return duplicate ? sendSuccess(res, value, 200, `${label} already recorded (retry ignored).`) : sendCreated(res, value, `${label} recorded.`);
};
const auditDoc = (req, table, doc, description) =>
  audit({ userId: req.user.id, action: 'INSERT', table, recordId: doc.id, description, newValues: doc, ip: req.clientIp });

// ── brands ───────────────────────────────────────────────────────────────────
const listBrands = asyncHandler(async (req, res) => sendSuccess(res, (await db.query('SELECT * FROM brands ORDER BY name')).rows));
const createBrand = asyncHandler(async (req, res) => {
  const name = inv.str(req.body && req.body.name, 'name', 100, { optional: false });
  const row = await inv.tx(async (c) => (await c.query('INSERT INTO brands (name) VALUES ($1) RETURNING *', [name])).rows[0]);
  auditDoc(req, 'brands', row, 'brand created');
  sendCreated(res, row, 'Brand created.');
});
const updateBrand = asyncHandler(async (req, res) => {
  const b = req.body || {};
  const row = await inv.tx(async (c) => (await c.query(
    'UPDATE brands SET name = COALESCE($2, name), is_active = COALESCE($3, is_active) WHERE id = $1 RETURNING *',
    [inv.int(req.params.id, 'id'), inv.str(b.name, 'name', 100), typeof b.is_active === 'boolean' ? b.is_active : null])).rows[0]);
  if (!row) throw AppError.notFound('Brand not found.');
  sendSuccess(res, row, 200, 'Brand updated.');
});

// ── read models (admin) ──────────────────────────────────────────────────────
const storeInventoryQuery = req => boundStore(req, req.query);

const stock = asyncHandler(async (req, res) => sendSuccess(res, await q.stockOverview(storeInventoryQuery(req))));
const valuation = asyncHandler(async (req, res) => sendSuccess(res, await q.valuation(storeInventoryQuery(req))));
const alerts = asyncHandler(async (req, res) => sendSuccess(res, await q.alerts(storeInventoryQuery(req))));
const movements = asyncHandler(async (req, res) => sendSuccess(res, await q.movements(storeInventoryQuery(req))));
const productHistory = asyncHandler(async (req, res) => sendSuccess(res, await q.productHistory(inv.int(req.params.id, 'id'))));
const serials = asyncHandler(async (req, res) => sendSuccess(res, await q.listSerials(req.query)));
const serialDetail = asyncHandler(async (req, res) => sendSuccess(res, await q.serialDetail(inv.int(req.params.id, 'id'))));
const serialLookup = asyncHandler(async (req, res) => sendSuccess(res, await q.serialLookup(req.query.code)));

// ── cashier-safe device endpoints (own store, sellable devices only, no cost/supplier data) ──
const availableSerials = asyncHandler(async (req, res) => {
  const productId = inv.int(req.query.product_id, 'product_id');
  const query = storeInventoryQuery(req);
  const storeId = query.store_id ? inv.int(query.store_id, 'store_id') : null;
  if (!storeId) throw AppError.badRequest('No store is assigned to this account.', 'NO_STORE');
  sendSuccess(res, await q.availableSerials(productId, storeId));
});
const resolveSerial = asyncHandler(async (req, res) => {
  const code = String(req.query.code || '');
  const id = await inv.findSerialByCode(db, code);
  if (!id) throw AppError.notFound('No device with this IMEI / serial number.', 'SERIAL_NOT_FOUND');
  const { rows } = await db.query(
    `SELECT ps.id, ps.product_id, ps.status, ps.store_id, ps.imei_1, ps.imei_2, ps.serial_number
       FROM product_serials ps JOIN products p ON p.id=ps.product_id AND p.is_active
       JOIN store_products sp ON sp.product_id=ps.product_id AND sp.store_id=ps.store_id AND sp.is_active
      WHERE ps.id=$1 AND ps.status='in_stock' AND ($2::int IS NULL OR ps.store_id=$2)`, [id, req.user.storeId]);
  if (!rows[0]) throw AppError.notFound('No sellable device with this IMEI / serial number in your store.', 'SERIAL_NOT_FOUND');
  sendSuccess(res, rows[0]);
});

// ── status / adjustments / returns / transfers ───────────────────────────────
const changeSerialStatus = asyncHandler(async (req, res) => {
  const s = await inv.tx((c) => inv.changeSerialStatus(c, req.user.id, inv.int(req.params.id, 'id'), req.body));
  audit({ userId: req.user.id, action: 'UPDATE', table: 'product_serials', recordId: s.id, description: `status -> ${s.status}`, ip: req.clientIp });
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
  const query = storeInventoryQuery(req);
  const storeId = query.store_id ? inv.int(query.store_id, 'store_id') : null;
  const showCustomer = !req.user.storeId;

  const rawQ = String(req.query.q || '').trim();
  const days = Math.min(Math.max(parseInt(req.query.days || '30', 10) || 30, 1), 365);

  // Extract numeric sale ID if user typed "#123", "123", or multi-item ticket "123-2"
  const ticketMatch = /^#?(\d+)(?:-\d+)?$/.exec(rawQ);
  const ticketId = ticketMatch ? parseInt(ticketMatch[1], 10) : null;
  const cleanSerial = rawQ.replace(/[\s\-]/g, '');

  const params = [];
  const where = ['sa.is_voided = FALSE', 'sa.returned_at IS NULL'];
  if (req.user.role === 'cashier') {
    params.push(req.user.id);
    where.push(`cs.cashier_id = ${params.length}`);
  }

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
    params.push(`%${rawQ}%`);
    const likeIdx = params.length;
    orClauses.push(
      `sa.product_name_snapshot ILIKE $${likeIdx}`,
      `sa.category_name_snapshot ILIKE ${likeIdx}`
    );
    if (showCustomer) orClauses.push(
      `COALESCE(c.first_name || ' ' || c.last_name, '') ILIKE ${likeIdx}`,
      `COALESCE(c.phone_number, '') ILIKE ${likeIdx}`
    );
    if (cleanSerial.length >= 4) {
      params.push(`%${cleanSerial}%`);
      const serIdx = params.length;
      orClauses.push(
        `COALESCE(ps.imei_1, '') ILIKE $${serIdx}`,
        `COALESCE(ps.imei_2, '') ILIKE $${serIdx}`,
        `COALESCE(ps.serial_number, '') ILIKE $${serIdx}`
      );
    }
    where.push(`(${orClauses.join(' OR ')})`);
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
            ${showCustomer ? "c.id AS customer_id, concat_ws(' ',c.first_name,c.last_name) AS customer_name, c.phone_number AS customer_phone," : ''}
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
  const body = boundStore(req, req.body);
  const r = await inv.tx(c => inv.createCustomerReturn(c, req.user.id, body, {
    storeId: req.user.storeId, ownDrawer: req.user.role === 'cashier',
  }));
  if (!r.duplicate) auditDoc(req, 'customer_returns', r.customerReturn, 'customer return (pending inspection)');
  created(res, r, 'Customer return');
});
const inspectCustomerReturn = asyncHandler(async (req, res) => {
  const r = await inv.tx((c) => inv.inspectCustomerReturn(c, req.user.id, inv.int(req.params.id, 'id'), req.body || {}));
  audit({ userId: req.user.id, action: 'UPDATE', table: 'customer_returns', recordId: r.customerReturn.id, description: `inspected: ${r.customerReturn.disposition}`, ip: req.clientIp });
  sendSuccess(res, r.customerReturn, 200, 'Inspection recorded.');
});
const listCustomerReturns = asyncHandler(async (req, res) => sendSuccess(res, await q.listCustomerReturns(storeInventoryQuery(req))));

const createSupplierReturn = asyncHandler(async (req, res) => {
  const r = await inv.tx((c) => inv.createSupplierReturn(c, req.user.id, boundStore(req, req.body)));
  if (!r.duplicate) auditDoc(req, 'supplier_returns', r.supplierReturn, r.supplierReturn.reason);
  created(res, r, 'Supplier return');
});
const listSupplierReturns = asyncHandler(async (req, res) => sendSuccess(res, await q.listSupplierReturns(storeInventoryQuery(req))));

const createTransfer = asyncHandler(async (req, res) => {
  const body = boundStore(req, req.body, 'from_store_id');
  const from = inv.int(body.from_store_id, 'from_store_id');
  const to = inv.int(body.to_store_id, 'to_store_id');
  const r = await inv.tx(async client => {
    if (req.user.storeId) {
      if (!req.user.isSuperuser) {
        const access = await client.query(
          `SELECT m.store_id FROM user_store_memberships m JOIN stores s ON s.id=m.store_id
            WHERE m.user_id=$1 AND m.role='admin' AND s.is_active AND m.store_id=ANY($2::int[])
            FOR SHARE OF m`, [req.user.id, [from, to]]
        );
        if (access.rowCount !== 2) throw AppError.forbidden('A transfer requires admin access at both stores.', 'STORE_ACCESS_DENIED');
      }
      await client.query("SELECT set_config('app.transfer_destination',$1,true)", [String(to)]);
    }
    return inv.createTransfer(client, req.user.id, body);
  });
  if (!r.duplicate) auditDoc(req, 'stock_transfers', r.transfer, 'stock transfer');
  created(res, r, 'Transfer');
});
const listTransfers = asyncHandler(async (req, res) => sendSuccess(res, await q.listTransfers(storeInventoryQuery(req))));

// ── reconciliation ───────────────────────────────────────────────────────────
const reconcile = asyncHandler(async (req, res) => sendSuccess(res, await q.reconcile()));
const rebuild = asyncHandler(async (req, res) => {
  if (!req.body || req.body.confirm !== true) throw AppError.badRequest('Send {"confirm": true} to rebuild balances from the ledger.', 'CONFIRM_REQUIRED');
  const result = await inv.tx((c) => q.rebuildBalances(c));
  audit({ userId: req.user.id, action: 'UPDATE', table: 'stock_balances', recordId: 0, description: 'balances rebuilt from ledger', ip: req.clientIp });
  sendSuccess(res, result, 200, 'Balances rebuilt from the ledger.');
});

module.exports = {
  listBrands, createBrand, updateBrand, stock, valuation, alerts, movements, productHistory, serials, serialDetail, serialLookup,
  availableSerials, resolveSerial, changeSerialStatus, createAdjustment, listAdjustments, getAdjustment,
  searchReturnableSales, createCustomerReturn, inspectCustomerReturn, listCustomerReturns, createSupplierReturn, listSupplierReturns,
  createTransfer, listTransfers, reconcile, rebuild,
};
