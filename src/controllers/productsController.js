'use strict';

const crypto = require('crypto');
const db = require('../config/db');
const { applyImport, summary } = require('../utils/spreadsheet');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const { requireFields, parseId, parseString, parsePositiveNumber } = require('../utils/validators');
const inventory = require('../services/inventoryService');
const M = require('../utils/inventoryMath');

const listCategories = asyncHandler(async (req, res) => {
  const { rows } = await db.query('SELECT * FROM product_categories ORDER BY sort_order, name');
  sendSuccess(res, rows);
});

const createCategory = asyncHandler(async (req, res) => {
  requireFields(req.body, ['name']);
  const parentId = req.body.parent_id ? parseId(req.body.parent_id, 'parent_id') : null;
  const { rows } = await db.query('INSERT INTO product_categories (name, sort_order, parent_id) VALUES ($1, $2, $3) RETURNING *', [req.body.name, parseInt(req.body.sort_order ?? 0, 10), parentId]);
  sendCreated(res, rows[0], 'Category created.');
});

const updateCategory = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const parentId = req.body.parent_id === undefined ? undefined : (req.body.parent_id ? parseId(req.body.parent_id, 'parent_id') : null);
  if (parentId === id) throw AppError.badRequest('A category cannot be its own parent.', 'VALIDATION_ERROR');
  const { rows } = await db.query(
    `UPDATE product_categories SET name = COALESCE($1, name),
            parent_id = CASE WHEN $4::boolean THEN $2 ELSE parent_id END,
            is_active = COALESCE($5, is_active)
      WHERE id = $3 RETURNING *`,
    [req.body.name || null, parentId === undefined ? null : parentId, id, parentId !== undefined,
      typeof req.body.is_active === 'boolean' ? req.body.is_active : null]);
  if (!rows[0]) throw AppError.notFound('Category not found.');
  sendSuccess(res, rows[0], 200, 'Category updated.');
});

const deleteCategory = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  try {
    const { rows } = await db.query('DELETE FROM product_categories WHERE id = $1 RETURNING *', [id]);
    if (!rows[0]) throw AppError.notFound('Category not found.');
    sendSuccess(res, null, 200, 'Category deleted.');
  } catch (err) { throw AppError.badRequest('Cannot delete category used by products.'); }
});

// Columns every role may see. Cost data (avg_cost, last_purchase_price) is admin-only.
const PUBLIC_COLS = `p.id, p.sku, p.name, p.price, p.real_price, p.commission_amount, p.loyalty_points, p.low_stock_threshold,
  p.is_active, p.category_id, p.barcode, p.brand_id, p.model, p.unit, p.tax_rate, p.track_serial,
  p.reorder_level, p.warranty_duration_months, p.parent_product_id, p.variant_attributes, p.description`;
const ADMIN_COLS = `${PUBLIC_COLS}, p.avg_cost, p.last_purchase_price`;

const listProducts = asyncHandler(async (req, res) => {
  const isCashier = req.user.role === 'cashier';
  const stock = 'CASE WHEN $1::int IS NULL THEN p.stock_quantity ELSE COALESCE(sb.quantity, 0) END AS stock_quantity';
  const where = isCashier ? `WHERE p.is_active = TRUE` : '';
  const { rows } = await db.query(
    `SELECT ${req.user.isSuperuser ? ADMIN_COLS : PUBLIC_COLS}, ${stock}, pc.name AS category_name, br.name AS brand_name
       FROM products p LEFT JOIN product_categories pc ON pc.id = p.category_id LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN stock_balances sb ON sb.product_id=p.id AND sb.store_id=$1
       ${where} ORDER BY pc.sort_order, p.name`, [req.user.storeId]);
  sendSuccess(res, rows);
});

const getProduct = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT p.*, CASE WHEN $2::int IS NULL THEN p.stock_quantity ELSE COALESCE(sb.quantity, 0) END AS stock_quantity
     FROM products p LEFT JOIN stock_balances sb ON sb.product_id=p.id AND sb.store_id=$2
     WHERE p.id=$1 AND ($3 OR p.is_active)`, [parseId(req.params.id), req.user.storeId, req.user.role === 'admin']
  );
  if (!rows[0]) throw AppError.notFound('Product not found.');
  if (!req.user.isSuperuser) { delete rows[0].avg_cost; delete rows[0].last_purchase_price; }
  sendSuccess(res, rows[0]);
});

// ── catalog field parsing (new inventory columns) ────────────────────────────
const parseCatalogFields = (b, { partial }) => {
  const out = {};
  const has = (k) => b[k] !== undefined;
  if (has('sku')) out.sku = b.sku === null || String(b.sku).trim() === '' ? null : inventory.str(b.sku, 'sku', 64);
  if (has('description')) out.description = inventory.str(b.description, 'description', 2000);
  if (has('brand_id')) out.brand_id = b.brand_id === null || b.brand_id === '' ? null : inventory.int(b.brand_id, 'brand_id');
  if (has('model')) out.model = inventory.str(b.model, 'model', 100);
  if (has('unit')) out.unit = inventory.str(b.unit, 'unit', 20, { optional: false });
  if (has('tax_rate')) out.tax_rate = (M.ratePctToBp(b.tax_rate === '' ? 0 : b.tax_rate) / 100).toFixed(2);
  if (has('track_serial')) out.track_serial = b.track_serial === true;
  if (has('reorder_level')) out.reorder_level = b.reorder_level === null || b.reorder_level === '' ? null : inventory.int(b.reorder_level, 'reorder_level', { min: 0 });
  if (has('warranty_duration_months')) out.warranty_duration_months = inventory.int(b.warranty_duration_months === '' ? 0 : b.warranty_duration_months, 'warranty_duration_months', { min: 0, max: 120 });
  if (has('parent_product_id')) out.parent_product_id = b.parent_product_id === null || b.parent_product_id === '' ? null : inventory.int(b.parent_product_id, 'parent_product_id');
  if (has('variant_attributes')) {
    if (b.variant_attributes === null || typeof b.variant_attributes !== 'object' || Array.isArray(b.variant_attributes)) throw AppError.badRequest('variant_attributes must be an object (e.g. {"storage":"256GB","color":"Black"}).', 'VALIDATION_ERROR');
    out.variant_attributes = JSON.stringify(b.variant_attributes);
  }
  return out;
};

const createProduct = asyncHandler(async (req, res) => {
  const { rows: ls } = await db.query("SELECT value FROM loyalty_settings WHERE key = 'product_earn_points'");

  requireFields(req.body, ['name', 'price', 'real_price', 'category_id']);
  const name = parseString(req.body.name, 'name', 100);
  const category_id = parseId(req.body.category_id, 'category_id');
  const price = parsePositiveNumber(req.body.price, 'price', true);
  const real_price = parsePositiveNumber(req.body.real_price, 'real_price', true);
  const commission_amount = parsePositiveNumber(req.body.commission_amount ?? 0, 'commission_amount', true);
  const loyalty_points = ls[0] ? parseFloat(ls[0].value) : 25;
  const low_stock_threshold = parseInt(req.body.low_stock_threshold ?? 5, 10);
  const stock_quantity = parseInt(req.body.stock_quantity ?? 0, 10);
  const barcode = req.body.barcode && req.body.barcode.trim() !== '' ? parseString(req.body.barcode, 'barcode', 100) : null;
  if (!Number.isInteger(stock_quantity) || stock_quantity < 0) throw AppError.badRequest('stock_quantity must be a whole number ≥ 0.', 'VALIDATION_ERROR');
  const extra = parseCatalogFields(req.body, { partial: false });
  if (extra.track_serial && stock_quantity > 0) {
    throw AppError.badRequest('Serial-tracked products start at 0: receive devices through a purchase so each IMEI/serial is recorded.', 'VALIDATION_ERROR');
  }

  const product = await inventory.tx(async (client) => {
    // stock_quantity is NOT written here: opening stock is a ledger movement (the cache follows by trigger).
    const cols = ['name', 'category_id', 'price', 'real_price', 'commission_amount', 'loyalty_points', 'low_stock_threshold', 'barcode', 'avg_cost'];
    const vals = [name, category_id, price, real_price, commission_amount, loyalty_points, low_stock_threshold, barcode, real_price];
    for (const [k, v] of Object.entries(extra)) { if (v === null && k === 'sku') continue; cols.push(k); vals.push(v); }
    const { rows } = await client.query(
      `INSERT INTO products (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, vals);
    await inventory.postOpeningStock(client, req.user.id, { productId: rows[0].id, qty: stock_quantity, costT4: M.centsToT4(M.toCents(real_price)) });
    return (await client.query('SELECT * FROM products WHERE id = $1', [rows[0].id])).rows[0];
  });
  audit({ userId: req.user.id, action: 'INSERT', table: 'products', recordId: product.id, newValues: product, ip: req.clientIp });
  sendCreated(res, product, 'Product created.');
});

const updateProduct = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const allowed = ['name', 'category_id', 'price', 'real_price', 'commission_amount', 'loyalty_points', 'low_stock_threshold', 'is_active', 'barcode'];
  const updates = {};
  for (const key of allowed) if (req.body[key] !== undefined) updates[key] = req.body[key];
  if (updates.barcode === '') updates.barcode = null;
  Object.assign(updates, parseCatalogFields(req.body, { partial: true }));
  if (updates.sku === null) delete updates.sku;               // SKU can be changed but never blanked
  let newTotal;
  if (req.body.stock_quantity !== undefined) {
    newTotal = Number(req.body.stock_quantity);
    if (!Number.isInteger(newTotal) || newTotal < 0) throw AppError.badRequest('stock_quantity must be a whole number ≥ 0.', 'VALIDATION_ERROR');
  }

  const result = await inventory.tx(async (client) => {
    const { rows: cur } = await client.query('SELECT id, track_serial, stock_quantity FROM products WHERE id = $1 FOR UPDATE', [id]);
    if (!cur[0]) throw AppError.notFound('Product not found.');

    if (updates.track_serial !== undefined && updates.track_serial !== cur[0].track_serial) {
      const { rows: s } = await client.query('SELECT 1 FROM product_serials WHERE product_id = $1 LIMIT 1', [id]);
      if (s[0] || Number(cur[0].stock_quantity) > 0) {
        throw AppError.unprocessable('Serial tracking cannot be switched while the product has stock or device records.', 'TRACKING_LOCKED');
      }
    }
    const keys = Object.keys(updates);
    if (keys.length) {
      const setClauses = keys.map((k, i) => `${k} = $${i + 2}`);
      await client.query(`UPDATE products SET ${setClauses.join(', ')}, updated_at = NOW() WHERE id = $1`, [id, ...keys.map((k) => updates[k])]);
    }
    // A manual stock edit becomes a DOCUMENTED adjustment (never a silent overwrite).
    if (newTotal !== undefined) {
      await inventory.setProductTotalStock(client, req.user.id, {
        productId: id, newTotal, reason: 'Manual stock edit from product form', key: `product-edit:${id}:${crypto.randomUUID()}`,
      });
    }
    return (await client.query('SELECT * FROM products WHERE id = $1', [id])).rows[0];
  });
  audit({ userId: req.user.id, action: 'UPDATE', table: 'products', recordId: id, newValues: { ...updates, ...(newTotal !== undefined ? { stock_quantity: newTotal } : {}) }, ip: req.clientIp });
  sendSuccess(res, result, 200, 'Product updated.');
});

const deleteProduct = asyncHandler(async (req, res) => {
  const { rows } = await db.query(`UPDATE products SET is_active = FALSE, updated_at = NOW() WHERE id = $1 RETURNING id, name`, [parseId(req.params.id)]);
  if (!rows[0]) throw AppError.notFound('Product not found.');
  sendSuccess(res, null, 200, `Product deactivated.`);
});

const bulkUpload = asyncHandler(async (req, res) => {
  const reference = String(req.body?.delivery_reference ?? '').trim();
  if (reference && !/^[\p{L}\p{N}._/-]{1,80}$/u.test(reference)) {
    throw AppError.badRequest('Use a delivery reference of up to 80 letters, digits or . _ / -');
  }
  const result = await applyImport(req.file, 'products', inventory.tx, async (client, rows, counts) => {
    // Claim in the same transaction as every product write and stock movement.
    // Canonicalize row order and ignore positions, formatting and file name.
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const normalized = rows.map(row => {
      const copy = { ...row };
      delete copy.line;
      return JSON.stringify(copy, Object.keys(copy).sort());
    });
    const fingerprint = hash(JSON.stringify(normalized.sort()));
    const batch = reference ? hash('ref:' + reference.toLowerCase()) : fingerprint;
    const claim = await client.query(
      'INSERT INTO product_imports(batch_key, fingerprint, created_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [batch, fingerprint, req.user.id]);
    if (!claim.rowCount) {
      const { rows: [prior] } = await client.query(
        'SELECT fingerprint FROM product_imports WHERE batch_key=$1', [batch]);
      if (prior.fingerprint !== fingerprint) {
        throw AppError.conflict('This delivery reference belongs to different rows.', 'DELIVERY_MISMATCH');
      }
      return { accepted: 0, skipped: counts.accepted + counts.skipped, rejected: 0, replayed: true };
    }
    const { rows: existingCats } = await client.query('SELECT id, name FROM product_categories');
    const categoryMap = new Map();
    existingCats.forEach(c => categoryMap.set(c.name.toLowerCase().trim(), c.id));

    const { rows: existingProds } = await client.query('SELECT * FROM products');
    const productMap = new Map();
    existingProds.forEach(p => productMap.set(p.name.toLowerCase().trim(), p));

    // Stock from the sheet is ADDITIVE and is posted as ONE documented adjustment at the end.
    const stockDeltas = new Map();

    for (const row of rows) {
      const name = row.Name;
      const prodKey = name.toLowerCase();
      const existingProduct = productMap.get(prodKey);

      let categoryId = existingProduct ? existingProduct.category_id : null;
      const categoryName = row.CategoryName;

      if (categoryName && categoryName.toString().trim() !== '') {
        const cleanCatName = categoryName.toString().trim();
        const catKey = cleanCatName.toLowerCase();
        if (categoryMap.has(catKey)) {
          categoryId = categoryMap.get(catKey);
        } else {
          const { rows: newCat } = await client.query('INSERT INTO product_categories (name, sort_order) VALUES ($1, 0) RETURNING id', [cleanCatName]);
          categoryId = newCat[0].id;
          categoryMap.set(catKey, categoryId);
        }
      } else if (!existingProduct) {
        const catKey = 'uncategorized';
        if (categoryMap.has(catKey)) {
          categoryId = categoryMap.get(catKey);
        } else {
          const { rows: newCat } = await client.query('INSERT INTO product_categories (name, sort_order) VALUES ($1, 0) RETURNING id', ['Uncategorized']);
          categoryId = newCat[0].id;
          categoryMap.set(catKey, categoryId);
        }
      }

      const incomingStock = row.Stock ?? 0;
      if (existingProduct && existingProduct.track_serial && incomingStock > 0) {
        throw AppError.badRequest(`Row ${row.line}: serial-tracked products cannot be stocked from Excel; receive them through a purchase with IMEI/serials.`, 'VALIDATION_ERROR');
      }

      const realPrice = row.RealPrice ?? existingProduct?.real_price ?? 0;
      const price = row.SellingPrice ?? existingProduct?.price ?? 0;
      const barcode = row.Barcode ?? existingProduct?.barcode ?? null;
      const loyaltyPoints = row.LoyaltyPoints ?? existingProduct?.loyalty_points ?? 0;
      const commission = row.Commission ?? existingProduct?.commission_amount ?? 0;

      if (existingProduct) {
        // stock_quantity is deliberately NOT updated here (ledger + trigger own it).
        await client.query(
          `UPDATE products SET category_id = $1, real_price = $2, price = $3, barcode = $4, loyalty_points = $5, commission_amount = $6 WHERE id = $7`,
          [categoryId, realPrice, price, barcode, loyaltyPoints, commission, existingProduct.id]);
        if (incomingStock > 0) stockDeltas.set(existingProduct.id, (stockDeltas.get(existingProduct.id) || 0) + incomingStock);
      } else {
        const { rows: newProd } = await client.query(
          `INSERT INTO products (name, category_id, real_price, price, barcode, loyalty_points, commission_amount, is_active, avg_cost)
           VALUES ($1, $2, $3, $4, $5, $6, $7, true, $3) RETURNING *`,
          [name, categoryId, realPrice, price, barcode, loyaltyPoints, commission]);
        if (incomingStock > 0) stockDeltas.set(newProd[0].id, incomingStock);
      }
    }

    if (stockDeltas.size > 0) {
      await inventory.createAdjustment(client, req.user.id, {
        idempotency_key: `bulk-upload:${batch}`, adjustment_type: 'correction',
        reason: `Spreadsheet import ${batch.slice(0, 12)}`,
        items: [...stockDeltas].map(([product_id, quantity_delta]) => ({ product_id, quantity_delta })),
      });
    }
  });

  sendSuccess(res, result, 200, summary(result));
});

module.exports = { listCategories, createCategory, updateCategory, deleteCategory, listProducts, getProduct, createProduct, updateProduct, deleteProduct, bulkUpload };
