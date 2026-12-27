'use strict';

const crypto = require('crypto');
const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit, auditWithin } = require('../utils/audit');
const {
  requireFields,
  parseId,
  parseString,
  parsePositiveNumber,
  parsePositiveInt,
  sanitizeFormulaText,
} = require('../utils/validators');
const { parseUploadedSpreadsheet } = require('../utils/spreadsheetParser');
const inventory = require('../services/inventoryService');
const M = require('../utils/inventoryMath');

const parseSafeText = (value, fieldName, maxLength = 200) => {
  const raw = parseString(value, fieldName, maxLength);
  const cleaned = sanitizeFormulaText(raw);
  if (!cleaned) {
    throw AppError.badRequest(
      `"${fieldName}" must contain valid non-formula characters.`,
      'VALIDATION_ERROR'
    );
  }
  return cleaned;
};

const parseOptionalSafeString = (value, fieldName, maxLength = 200) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw AppError.badRequest(`"${fieldName}" must be a string.`, 'VALIDATION_ERROR');
  }
  const cleaned = sanitizeFormulaText(value);
  if (!cleaned) return null;
  if (cleaned.length > maxLength) {
    throw AppError.badRequest(`"${fieldName}" must be at most ${maxLength} characters.`, 'VALIDATION_ERROR');
  }
  return cleaned;
};

const listCategories = asyncHandler(async (_req, res) => {
  const { rows } = await db.query('SELECT * FROM product_categories ORDER BY sort_order, name');
  sendSuccess(res, rows);
});

const createCategory = asyncHandler(async (req, res) => {
  requireFields(req.body, ['name']);
  const name = parseSafeText(req.body.name, 'name', 50);
  const sortOrder =
    req.body.sort_order !== undefined && req.body.sort_order !== null && req.body.sort_order !== ''
      ? parsePositiveInt(req.body.sort_order, 'sort_order', true, 100_000)
      : 0;
  const parentId =
    req.body.parent_id !== undefined && req.body.parent_id !== null && req.body.parent_id !== ''
      ? parseId(req.body.parent_id, 'parent_id')
      : null;

  const created = await db.withTransaction(async (client) => {
    if (parentId !== null) {
      const { rows: parentRows } = await client.query(
        'SELECT id FROM product_categories WHERE id = $1',
        [parentId]
      );
      if (!parentRows[0]) throw AppError.notFound('Parent category not found.');
    }

    let rows;
    try {
      ({ rows } = await client.query(
        'INSERT INTO product_categories (name, sort_order, parent_id) VALUES ($1, $2, $3) RETURNING *',
        [name, sortOrder, parentId]
      ));
    } catch (err) {
      if (err.code === '23505') {
        throw AppError.conflict('A category with this name already exists.', 'DUPLICATE_CATEGORY');
      }
      throw err;
    }

    await auditWithin(client, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'product_categories',
      recordId: rows[0].id,
      newValues: rows[0],
      description: `Created category "${name}"`,
      ip: req.clientIp,
    });

    return rows[0];
  });

  sendCreated(res, created, 'Category created.');
});

const updateCategory = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

  const name = body.name !== undefined ? parseSafeText(body.name, 'name', 50) : null;
  const sortOrder =
    body.sort_order !== undefined
      ? parsePositiveInt(body.sort_order, 'sort_order', true, 100_000)
      : null;

  let isActive = null;
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== 'boolean') {
      throw AppError.badRequest('"is_active" must be a boolean.', 'VALIDATION_ERROR');
    }
    isActive = body.is_active;
  }

  let parentId;
  if (body.parent_id !== undefined) {
    parentId =
      body.parent_id === null || body.parent_id === ''
        ? null
        : parseId(body.parent_id, 'parent_id');
    if (parentId === id) {
      throw AppError.badRequest('A category cannot be its own parent.', 'VALIDATION_ERROR');
    }
  }

  const updated = await db.withTransaction(async (client) => {
    const { rows: oldRows } = await client.query(
      'SELECT * FROM product_categories WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (!oldRows[0]) throw AppError.notFound('Category not found.');

    if (parentId !== undefined && parentId !== null) {
      const { rows: ancestors } = await client.query(
        `WITH RECURSIVE ancestors AS (
           SELECT id, parent_id, 1 AS depth
             FROM product_categories
            WHERE id = $1
           UNION ALL
           SELECT pc.id, pc.parent_id, a.depth + 1
             FROM product_categories pc
             JOIN ancestors a ON pc.id = a.parent_id
            WHERE a.depth < 100
         )
         SELECT id FROM ancestors`,
        [parentId]
      );
      if (!ancestors.length) {
        throw AppError.notFound('Parent category not found.');
      }
      if (ancestors.some((a) => a.id === id)) {
        throw AppError.badRequest('Circular category parent hierarchy is not allowed.', 'CATEGORY_CYCLE');
      }
    }

    let rows;
    try {
      ({ rows } = await client.query(
        `UPDATE product_categories
            SET name       = COALESCE($1, name),
                parent_id  = CASE WHEN $4::boolean THEN $2 ELSE parent_id END,
                is_active  = COALESCE($5, is_active),
                sort_order = COALESCE($6, sort_order)
          WHERE id = $3
          RETURNING *`,
        [
          name,
          parentId === undefined ? null : parentId,
          id,
          parentId !== undefined,
          isActive,
          sortOrder,
        ]
      ));
    } catch (err) {
      if (err.code === '23505') {
        throw AppError.conflict('A category with this name already exists.', 'DUPLICATE_CATEGORY');
      }
      throw err;
    }
    if (!rows[0]) throw AppError.notFound('Category not found.');

    await auditWithin(client, {
      userId: req.user.id,
      action: 'UPDATE',
      table: 'product_categories',
      recordId: id,
      oldValues: oldRows[0],
      newValues: rows[0],
      description: `Updated category #${id}`,
      ip: req.clientIp,
    });

    return rows[0];
  });

  sendSuccess(res, updated, 200, 'Category updated.');
});

const deleteCategory = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  try {
    const deleted = await db.withTransaction(async (client) => {
      const { rows } = await client.query(
        'DELETE FROM product_categories WHERE id = $1 RETURNING *',
        [id]
      );
      if (!rows[0]) throw AppError.notFound('Category not found.');

      await auditWithin(client, {
        userId: req.user.id,
        action: 'DELETE',
        table: 'product_categories',
        recordId: id,
        oldValues: rows[0],
        description: `Deleted category "${rows[0].name}"`,
        ip: req.clientIp,
      });

      return rows[0];
    });
    if (deleted) sendSuccess(res, null, 200, 'Category deleted.');
  } catch (err) {
    if (err.code === '23503') {
      throw AppError.badRequest('Cannot delete category used by products or subcategories.', 'CATEGORY_IN_USE');
    }
    throw err;
  }
});

// HI-09: Cost data (real_price, avg_cost, last_purchase_price) is strictly admin-only.
const PUBLIC_COLS = `p.id, p.sku, p.name, p.price, p.commission_amount, p.loyalty_points, p.low_stock_threshold,
  p.stock_quantity, p.is_active, p.category_id, p.barcode, p.brand_id, p.model, p.unit, p.tax_rate, p.track_serial,
  p.reorder_level, p.warranty_duration_months, p.parent_product_id, p.variant_attributes, p.description`;
const ADMIN_COLS = `${PUBLIC_COLS}, p.real_price, p.avg_cost, p.last_purchase_price`;

const listProducts = asyncHandler(async (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const where = isAdmin ? '' : 'WHERE p.is_active = TRUE';
  const { rows } = await db.query(
    `SELECT ${isAdmin ? ADMIN_COLS : PUBLIC_COLS}, pc.name AS category_name, br.name AS brand_name
       FROM products p
       LEFT JOIN product_categories pc ON pc.id = p.category_id
       LEFT JOIN brands br ON br.id = p.brand_id
       ${where}
      ORDER BY pc.sort_order, p.name`
  );
  sendSuccess(res, rows);
});

const getProduct = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const isAdmin = req.user.role === 'admin';
  const { rows } = await db.query(
    `SELECT * FROM products WHERE id = $1 ${isAdmin ? '' : 'AND is_active = TRUE'}`,
    [id]
  );
  if (!rows[0]) throw AppError.notFound('Product not found.');
  const product = { ...rows[0] };
  if (!isAdmin) {
    delete product.real_price;
    delete product.avg_cost;
    delete product.last_purchase_price;
  }
  sendSuccess(res, product);
});

// ── catalog field parsing (new inventory columns) ────────────────────────────
const parseCatalogFields = (b) => {
  const out = {};
  const has = (k) => Object.hasOwn(b, k) && b[k] !== undefined;

  if (has('sku')) {
    out.sku =
      b.sku === null || String(b.sku).trim() === ''
        ? null
        : sanitizeFormulaText(inventory.str(b.sku, 'sku', 64, { optional: false }));
    if (out.sku === '') out.sku = null;
  }
  if (has('description')) {
    out.description = parseOptionalSafeString(b.description, 'description', 2000);
  }
  if (has('brand_id')) {
    out.brand_id = b.brand_id === null || b.brand_id === '' ? null : inventory.int(b.brand_id, 'brand_id');
  }
  if (has('model')) {
    out.model = parseOptionalSafeString(b.model, 'model', 100);
  }
  if (has('unit')) {
    const rawUnit = inventory.str(b.unit, 'unit', 20, { optional: false });
    const cleanUnit = sanitizeFormulaText(rawUnit);
    if (!cleanUnit) throw AppError.badRequest('"unit" must contain valid characters.', 'VALIDATION_ERROR');
    out.unit = cleanUnit;
  }
  if (has('tax_rate')) {
    out.tax_rate = (M.ratePctToBp(b.tax_rate === '' ? 0 : b.tax_rate) / 100).toFixed(2);
  }
  if (has('track_serial')) {
    if (typeof b.track_serial !== 'boolean') {
      throw AppError.badRequest('"track_serial" must be a boolean.', 'VALIDATION_ERROR');
    }
    out.track_serial = b.track_serial;
  }
  if (has('reorder_level')) {
    out.reorder_level =
      b.reorder_level === null || b.reorder_level === ''
        ? null
        : parsePositiveInt(b.reorder_level, 'reorder_level', true, 1_000_000);
  }
  if (has('warranty_duration_months')) {
    out.warranty_duration_months = parsePositiveInt(
      b.warranty_duration_months === '' ? 0 : b.warranty_duration_months,
      'warranty_duration_months',
      true,
      120
    );
  }
  if (has('parent_product_id')) {
    out.parent_product_id =
      b.parent_product_id === null || b.parent_product_id === ''
        ? null
        : parseId(b.parent_product_id, 'parent_product_id');
  }
  if (has('variant_attributes')) {
    if (
      b.variant_attributes === null ||
      typeof b.variant_attributes !== 'object' ||
      Array.isArray(b.variant_attributes)
    ) {
      throw AppError.badRequest(
        'variant_attributes must be an object (e.g. {"storage":"256GB","color":"Black"}).',
        'VALIDATION_ERROR'
      );
    }
    out.variant_attributes = JSON.stringify(b.variant_attributes);
  }
  return out;
};

const createProduct = asyncHandler(async (req, res) => {
  requireFields(req.body, ['name', 'price', 'real_price', 'category_id']);

  const { rows: ls } = await db.query("SELECT value FROM loyalty_settings WHERE key = 'product_earn_points'");
  const defaultPts = ls[0] && Number.isFinite(Number(ls[0].value)) && Number(ls[0].value) >= 0
    ? Math.round(Number(ls[0].value))
    : 25;

  const name = parseSafeText(req.body.name, 'name', 200);
  const category_id = parseId(req.body.category_id, 'category_id');
  const price = parsePositiveNumber(req.body.price, 'price', true, { decimals: 2 });
  const real_price = parsePositiveNumber(req.body.real_price, 'real_price', true, { decimals: 4 });
  const commission_amount = parsePositiveNumber(req.body.commission_amount ?? 0, 'commission_amount', true, { decimals: 2 });
  const loyalty_points =
    req.body.loyalty_points !== undefined && req.body.loyalty_points !== null && req.body.loyalty_points !== ''
      ? parsePositiveInt(req.body.loyalty_points, 'loyalty_points', true, 1_000_000)
      : defaultPts;
  const low_stock_threshold = parsePositiveInt(req.body.low_stock_threshold ?? 5, 'low_stock_threshold', true, 1_000_000);
  const stock_quantity = parsePositiveInt(req.body.stock_quantity ?? 0, 'stock_quantity', true, 10_000_000);
  const barcode = parseOptionalSafeString(req.body.barcode, 'barcode', 100);

  let isActive = true;
  if (req.body.is_active !== undefined) {
    if (typeof req.body.is_active !== 'boolean') {
      throw AppError.badRequest('"is_active" must be a boolean.', 'VALIDATION_ERROR');
    }
    isActive = req.body.is_active;
  }

  const extra = parseCatalogFields(req.body);
  if (extra.track_serial && stock_quantity > 0) {
    throw AppError.badRequest(
      'Serial-tracked products start at 0: receive devices through a purchase so each IMEI/serial is recorded.',
      'VALIDATION_ERROR'
    );
  }

  const product = await inventory.tx(async (client) => {
    const { rows: catRows } = await client.query('SELECT id FROM product_categories WHERE id = $1', [category_id]);
    if (!catRows[0]) throw AppError.badRequest('Selected category does not exist.', 'CATEGORY_NOT_FOUND');

    // stock_quantity is NOT written directly: opening stock is posted as a ledger movement.
    const cols = [
      'name',
      'category_id',
      'price',
      'real_price',
      'commission_amount',
      'loyalty_points',
      'low_stock_threshold',
      'barcode',
      'is_active',
      'avg_cost',
    ];
    const vals = [
      name,
      category_id,
      price,
      real_price,
      commission_amount,
      loyalty_points,
      low_stock_threshold,
      barcode,
      isActive,
      real_price,
    ];
    for (const [k, v] of Object.entries(extra)) {
      if (v === null && k === 'sku') continue;
      cols.push(k);
      vals.push(v);
    }
    const { rows } = await client.query(
      `INSERT INTO products (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      vals
    );
    await inventory.postOpeningStock(client, req.user.id, {
      productId: rows[0].id,
      qty: stock_quantity,
      costT4: M.strToT4(real_price, 'real_price'),
    });
    const finalProd = (await client.query('SELECT * FROM products WHERE id = $1', [rows[0].id])).rows[0];
    await auditWithin(client, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'products',
      recordId: finalProd.id,
      newValues: finalProd,
      ip: req.clientIp,
    });
    return finalProd;
  });

  sendCreated(res, product, 'Product created.');
});

const updateProduct = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const updates = {};

  if (body.name !== undefined) updates.name = parseSafeText(body.name, 'name', 200);
  if (body.category_id !== undefined) updates.category_id = parseId(body.category_id, 'category_id');
  if (body.price !== undefined) updates.price = parsePositiveNumber(body.price, 'price', true, { decimals: 2 });
  if (body.real_price !== undefined) updates.real_price = parsePositiveNumber(body.real_price, 'real_price', true, { decimals: 4 });
  if (body.commission_amount !== undefined) {
    updates.commission_amount = parsePositiveNumber(body.commission_amount, 'commission_amount', true, { decimals: 2 });
  }
  if (body.loyalty_points !== undefined) {
    updates.loyalty_points = parsePositiveInt(body.loyalty_points, 'loyalty_points', true, 1_000_000);
  }
  if (body.low_stock_threshold !== undefined) {
    updates.low_stock_threshold = parsePositiveInt(body.low_stock_threshold, 'low_stock_threshold', true, 1_000_000);
  }
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== 'boolean') {
      throw AppError.badRequest('"is_active" must be a boolean.', 'VALIDATION_ERROR');
    }
    updates.is_active = body.is_active;
  }
  if (body.barcode !== undefined) {
    updates.barcode = body.barcode === '' || body.barcode === null
      ? null
      : parseOptionalSafeString(body.barcode, 'barcode', 100);
  }

  Object.assign(updates, parseCatalogFields(body));
  if (updates.sku === null) delete updates.sku; // SKU can be changed but never blanked
  if (updates.parent_product_id === id) {
    throw AppError.badRequest('A product cannot be its own parent.', 'VALIDATION_ERROR');
  }

  let newTotal;
  if (body.stock_quantity !== undefined) {
    newTotal = parsePositiveInt(body.stock_quantity, 'stock_quantity', true, 10_000_000);
  }

  if (Object.keys(updates).length === 0 && newTotal === undefined) {
    throw AppError.badRequest('No updateable fields provided.', 'VALIDATION_ERROR');
  }

  const result = await inventory.tx(async (client) => {
    const { rows: cur } = await client.query(
      'SELECT * FROM products WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (!cur[0]) throw AppError.notFound('Product not found.');

    if (updates.category_id !== undefined) {
      const { rows: catRows } = await client.query('SELECT id FROM product_categories WHERE id = $1', [updates.category_id]);
      if (!catRows[0]) throw AppError.badRequest('Selected category does not exist.', 'CATEGORY_NOT_FOUND');
    }

    if (updates.track_serial !== undefined && updates.track_serial !== cur[0].track_serial) {
      const { rows: s } = await client.query('SELECT 1 FROM product_serials WHERE product_id = $1 LIMIT 1', [id]);
      if (s[0] || Number(cur[0].stock_quantity) > 0) {
        throw AppError.unprocessable(
          'Serial tracking cannot be switched while the product has stock or device records.',
          'TRACKING_LOCKED'
        );
      }
    }

    const keys = Object.keys(updates);
    if (keys.length) {
      const setClauses = keys.map((k, i) => `${k} = $${i + 2}`);
      await client.query(
        `UPDATE products SET ${setClauses.join(', ')}, updated_at = NOW() WHERE id = $1`,
        [id, ...keys.map((k) => updates[k])]
      );
    }

    // A manual stock edit becomes a DOCUMENTED adjustment (never a silent overwrite).
    if (newTotal !== undefined) {
      await inventory.setProductTotalStock(client, req.user.id, {
        productId: id,
        newTotal,
        reason: 'Manual stock edit from product form',
        key: `product-edit:${id}:${crypto.randomUUID()}`,
      });
    }

    const updatedProd = (await client.query('SELECT * FROM products WHERE id = $1', [id])).rows[0];
    await auditWithin(client, {
      userId: req.user.id,
      action: 'UPDATE',
      table: 'products',
      recordId: id,
      oldValues: cur[0],
      newValues: { ...updates, ...(newTotal !== undefined ? { stock_quantity: newTotal } : {}) },
      ip: req.clientIp,
    });
    return updatedProd;
  });

  sendSuccess(res, result, 200, 'Product updated.');
});

const deleteProduct = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const { rows } = await db.query(
    `UPDATE products SET is_active = FALSE, updated_at = NOW() WHERE id = $1 RETURNING id, name`,
    [id]
  );
  if (!rows[0]) throw AppError.notFound('Product not found.');

  audit({
    userId: req.user.id,
    action: 'DELETE',
    table: 'products',
    recordId: rows[0].id,
    oldValues: rows[0],
    description: `Deactivated product "${rows[0].name}"`,
    ip: req.clientIp,
  });

  sendSuccess(res, null, 200, 'Product deactivated.');
});

const bulkUpload = asyncHandler(async (req, res) => {
  const rows = await parseUploadedSpreadsheet(req.file);
  if (rows.length === 0) {
    throw AppError.badRequest('Spreadsheet file is empty.', 'EMPTY_FILE');
  }

  let createdCount = 0;
  let updatedCount = 0;

  await inventory.tx(async (client) => {
    const { rows: existingCats } = await client.query('SELECT id, name FROM product_categories');
    const categoryMap = new Map();
    existingCats.forEach((c) => categoryMap.set(c.name.toLowerCase().trim(), c.id));

    const { rows: existingProds } = await client.query('SELECT * FROM products ORDER BY id FOR UPDATE');
    const productMap = new Map();
    existingProds.forEach((p) => productMap.set(p.name.toLowerCase().trim(), p));

    // Stock from the sheet is ADDITIVE and is posted as ONE documented adjustment at the end.
    const stockDeltas = new Map();

    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const rowNum = idx + 2;
      const rawName = row['Name'] ?? row['name'];
      if (rawName === undefined || rawName === null || String(rawName).trim() === '') continue;

      const name = sanitizeFormulaText(String(rawName));
      if (!name || name.length > 200) {
        throw AppError.badRequest(`Row ${rowNum}: product name must be 1–200 valid characters.`, 'VALIDATION_ERROR');
      }

      const prodKey = name.toLowerCase();
      const existingProduct = productMap.get(prodKey);

      let categoryId = existingProduct ? existingProduct.category_id : null;
      const rawCatName = row['CategoryName'] ?? row['category_name'] ?? row['Category'] ?? row['category'];

      if (rawCatName !== undefined && rawCatName !== null && String(rawCatName).trim() !== '') {
        const cleanCatName = sanitizeFormulaText(String(rawCatName));
        if (!cleanCatName || cleanCatName.length > 50) {
          throw AppError.badRequest(`Row ${rowNum}: category name must be 1–50 valid characters.`, 'VALIDATION_ERROR');
        }
        const catKey = cleanCatName.toLowerCase();
        if (categoryMap.has(catKey)) {
          categoryId = categoryMap.get(catKey);
        } else {
          const { rows: newCat } = await client.query(
            'INSERT INTO product_categories (name, sort_order) VALUES ($1, 0) RETURNING id',
            [cleanCatName]
          );
          categoryId = newCat[0].id;
          categoryMap.set(catKey, categoryId);
        }
      } else if (!existingProduct) {
        const catKey = 'uncategorized';
        if (categoryMap.has(catKey)) {
          categoryId = categoryMap.get(catKey);
        } else {
          const { rows: newCat } = await client.query(
            'INSERT INTO product_categories (name, sort_order) VALUES ($1, 0) RETURNING id',
            ['Uncategorized']
          );
          categoryId = newCat[0].id;
          categoryMap.set(catKey, categoryId);
        }
      }

      const rawStock = row['Stock'] ?? row['stock_quantity'] ?? row['stock'];
      const incomingStock =
        rawStock !== undefined && rawStock !== null && String(rawStock).trim() !== ''
          ? parsePositiveInt(rawStock, `Row ${rowNum} Stock`, true, 1_000_000)
          : 0;

      if (existingProduct && existingProduct.track_serial && incomingStock > 0) {
        throw AppError.badRequest(
          `Row "${name}": serial-tracked products cannot be stocked from Excel; receive them through a purchase with IMEI/serials.`,
          'VALIDATION_ERROR'
        );
      }

      const rawRealPrice = row['RealPrice'] ?? row['real_price'];
      const hasRealPrice = rawRealPrice !== undefined && rawRealPrice !== null && String(rawRealPrice).trim() !== '';

      const rawPrice = row['SellingPrice'] ?? row['selling_price'] ?? row['Price'] ?? row['price'];
      const hasPrice = rawPrice !== undefined && rawPrice !== null && String(rawPrice).trim() !== '';

      const rawBarcode = row['Barcode'] ?? row['barcode'];
      const hasBarcode = rawBarcode !== undefined;

      const rawLoyalty = row['LoyaltyPoints'] ?? row['loyalty_points'];
      const hasLoyalty = rawLoyalty !== undefined && rawLoyalty !== null && String(rawLoyalty).trim() !== '';

      const rawCommission = row['Commission'] ?? row['commission_amount'] ?? row['commission'];
      const hasCommission = rawCommission !== undefined && rawCommission !== null && String(rawCommission).trim() !== '';

      if (existingProduct) {
        const realPrice = hasRealPrice
          ? parsePositiveNumber(rawRealPrice, `Row ${rowNum} RealPrice`, true, { decimals: 4 })
          : Number(existingProduct.real_price) || 0;
        const price = hasPrice
          ? parsePositiveNumber(rawPrice, `Row ${rowNum} SellingPrice`, true, { decimals: 2 })
          : Number(existingProduct.price) || 0;
        let barcode = existingProduct.barcode;
        if (hasBarcode) {
          const bc = sanitizeFormulaText(String(rawBarcode ?? ''));
          if (bc.length > 100) {
            throw AppError.badRequest(`Row ${rowNum}: Barcode must be at most 100 characters.`, 'VALIDATION_ERROR');
          }
          barcode = bc || null;
        }
        const loyaltyPoints = hasLoyalty
          ? parsePositiveInt(rawLoyalty, `Row ${rowNum} LoyaltyPoints`, true, 1_000_000)
          : Number(existingProduct.loyalty_points) || 0;
        const commission = hasCommission
          ? parsePositiveNumber(rawCommission, `Row ${rowNum} Commission`, true, { decimals: 2 })
          : Number(existingProduct.commission_amount) || 0;

        await client.query(
          `UPDATE products
              SET category_id = $1,
                  real_price = $2,
                  price = $3,
                  barcode = $4,
                  loyalty_points = $5,
                  commission_amount = $6,
                  avg_cost = CASE WHEN COALESCE(avg_cost, 0) = 0 THEN $2 ELSE avg_cost END,
                  updated_at = NOW()
            WHERE id = $7`,
          [categoryId, realPrice, price, barcode, loyaltyPoints, commission, existingProduct.id]
        );
        if (incomingStock > 0) {
          stockDeltas.set(existingProduct.id, (stockDeltas.get(existingProduct.id) || 0) + incomingStock);
        }
        existingProduct.real_price = realPrice;
        existingProduct.price = price;
        updatedCount++;
      } else {
        const realPrice = hasRealPrice
          ? parsePositiveNumber(rawRealPrice, `Row ${rowNum} RealPrice`, true, { decimals: 4 })
          : 0;
        const price = hasPrice
          ? parsePositiveNumber(rawPrice, `Row ${rowNum} SellingPrice`, true, { decimals: 2 })
          : 0;
        let barcode = null;
        if (hasBarcode && rawBarcode !== null) {
          const bc = sanitizeFormulaText(String(rawBarcode));
          if (bc.length > 100) {
            throw AppError.badRequest(`Row ${rowNum}: Barcode must be at most 100 characters.`, 'VALIDATION_ERROR');
          }
          barcode = bc || null;
        }
        const loyaltyPoints = hasLoyalty
          ? parsePositiveInt(rawLoyalty, `Row ${rowNum} LoyaltyPoints`, true, 1_000_000)
          : 0;
        const commission = hasCommission
          ? parsePositiveNumber(rawCommission, `Row ${rowNum} Commission`, true, { decimals: 2 })
          : 0;

        const { rows: newProd } = await client.query(
          `INSERT INTO products (name, category_id, real_price, price, barcode, loyalty_points, commission_amount, is_active, avg_cost)
           VALUES ($1, $2, $3, $4, $5, $6, $7, true, $3) RETURNING *`,
          [name, categoryId, realPrice, price, barcode, loyaltyPoints, commission]
        );
        productMap.set(prodKey, newProd[0]);
        if (incomingStock > 0) stockDeltas.set(newProd[0].id, incomingStock);
        createdCount++;
      }
    }

    if (stockDeltas.size > 0) {
      await inventory.createAdjustment(client, req.user.id, {
        idempotency_key: `bulk-upload:${crypto.randomUUID()}`,
        adjustment_type: 'correction',
        reason: `Spreadsheet bulk upload: ${ sanitizeFormulaText(String(req.file.originalname || 'file')).slice(0, 120) }`,
        items: [...stockDeltas].map(([product_id, quantity_delta]) => ({ product_id, quantity_delta })),
      });
    }

    await auditWithin(client, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'products',
      recordId: null,
      newValues: {
        created: createdCount,
        updated: updatedCount,
        filename: req.file.originalname || null,
      },
      description: `Bulk product upload (${createdCount} created, ${updatedCount} updated)`,
      ip: req.clientIp,
    });
  });

  sendSuccess(
    res,
    { created: createdCount, updated: updatedCount },
    200,
    'Products successfully imported and smartly updated!'
  );
});

module.exports = {
  listCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  listProducts,
  getProduct,
  createProduct,
  updateProduct,
  deleteProduct,
  bulkUpload,
};
