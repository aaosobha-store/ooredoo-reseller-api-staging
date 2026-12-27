'use strict';

const db       = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const {
  requireFields,
  parseId,
  parseString,
  parsePositiveNumber,
  parsePositiveInt,
  sanitizeFormulaText,
} = require('../utils/validators');

const listCategories = asyncHandler(async (_req, res) => {
  const { rows } = await db.query(
    'SELECT id, name, sort_order, is_active FROM offer_categories WHERE is_active = TRUE ORDER BY sort_order, name'
  );
  sendSuccess(res, rows);
});

const listOffers = asyncHandler(async (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const params = [];
  const conditions = [];
  if (!isAdmin) conditions.push('o.is_active = TRUE');
  if (req.query.category_id) {
    params.push(parseId(req.query.category_id, 'category_id'));
    conditions.push(`o.category_id = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  // Never expose wholesale real_price to non-admin callers (HI-09)
  const costCol = isAdmin ? 'o.real_price,' : '';

  const { rows } = await db.query(
    `SELECT o.id, o.name, ${costCol} o.selling_price, o.commission_points, o.loyalty_points,
            CASE WHEN COALESCE(o.commission_amount, 0) > 0
                 THEN o.commission_amount
                 ELSE COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'sim_commission'), 50)
            END AS commission_amount,
            o.low_stock_threshold, o.is_active, o.sort_order,
            o.category_id, oc.name AS category_name
     FROM offers o
     LEFT JOIN offer_categories oc ON oc.id = o.category_id
     ${where}
     ORDER BY oc.sort_order, o.sort_order, o.selling_price, o.name`,
    params
  );
  sendSuccess(res, rows);
});

const getOffer = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const isAdmin = req.user.role === 'admin';
  const { rows } = await db.query(
    `SELECT * FROM offers WHERE id = $1 ${isAdmin ? '' : 'AND is_active = TRUE'}`,
    [id]
  );
  if (!rows[0]) throw AppError.notFound('Offer not found.');
  const offer = { ...rows[0] };
  if (!isAdmin) {
    delete offer.real_price;
  }
  sendSuccess(res, offer);
});

const createOffer = asyncHandler(async (req, res) => {
  const [{ rows: ls }, { rows: ps }] = await Promise.all([
    db.query("SELECT value FROM loyalty_settings WHERE key = 'sim_earn_points'"),
    db.query("SELECT value FROM payroll_settings WHERE key = 'sim_commission'"),
  ]);
  const defaultSimComm = ps[0] ? parseFloat(ps[0].value) || 50 : 50;

  requireFields(req.body, ['name', 'real_price', 'selling_price', 'category_id']);

  const name                = sanitizeFormulaText(parseString(req.body.name, 'name', 100));
  const category_id         = parseId(req.body.category_id, 'category_id');
  const real_price          = parsePositiveNumber(req.body.real_price, 'real_price', true, { decimals: 2 });
  const selling_price       = parsePositiveNumber(req.body.selling_price, 'selling_price', true, { decimals: 2 });
  const commission_points   = parsePositiveNumber(req.body.commission_points ?? 0, 'commission_points', true, { decimals: 2 });
  const defaultLoyalty      = ls[0] && Number.isFinite(parseFloat(ls[0].value)) ? Math.max(0, parseFloat(ls[0].value)) : 25;
  const loyalty_points      = req.body.loyalty_points !== undefined
    ? parsePositiveNumber(req.body.loyalty_points, 'loyalty_points', true, { decimals: 2 })
    : defaultLoyalty;
  const rawComm             = req.body.commission_amount !== undefined && req.body.commission_amount !== '' && Number(req.body.commission_amount) > 0
    ? req.body.commission_amount
    : defaultSimComm;
  const commission_amount   = parsePositiveNumber(rawComm, 'commission_amount', true, { decimals: 2 });
  const low_stock_threshold = parsePositiveInt(req.body.low_stock_threshold ?? 5, 'low_stock_threshold', true, 1_000_000);
  const sort_order          = parsePositiveInt(req.body.sort_order ?? 0, 'sort_order', true, 1_000_000);

  const { rows: catRows } = await db.query('SELECT id FROM offer_categories WHERE id = $1 AND is_active = TRUE', [category_id]);
  if (!catRows[0]) throw AppError.badRequest('Invalid category_id.', 'VALIDATION_ERROR');

  const { rows } = await db.query(
    `INSERT INTO offers (name, category_id, real_price, selling_price, commission_points, loyalty_points, commission_amount, low_stock_threshold, sort_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [name, category_id, real_price, selling_price, commission_points, loyalty_points, commission_amount, low_stock_threshold, sort_order]
  );

  audit({ userId: req.user.id, action: 'INSERT', table: 'offers', recordId: rows[0].id, newValues: rows[0], ip: req.clientIp });
  sendCreated(res, rows[0], 'Offer created.');
});

// ─── PATCH /api/offers/:id (CT-05: strict numeric/type validation blocking NaN poisoning) ───

const updateOffer = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const { rows: existing } = await db.query('SELECT * FROM offers WHERE id = $1', [id]);
  if (!existing[0]) throw AppError.notFound('Offer not found.');

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw AppError.badRequest('Invalid request body.', 'VALIDATION_ERROR');
  }

  const updates = Object.create(null);

  if (req.body.name !== undefined) {
    updates.name = sanitizeFormulaText(parseString(req.body.name, 'name', 100));
  }
  if (req.body.category_id !== undefined) {
    const catId = parseId(req.body.category_id, 'category_id');
    const { rows: catRows } = await db.query('SELECT id FROM offer_categories WHERE id = $1 AND is_active = TRUE', [catId]);
    if (!catRows[0]) throw AppError.badRequest('Invalid category_id.', 'VALIDATION_ERROR');
    updates.category_id = catId;
  }
  if (req.body.real_price !== undefined) {
    updates.real_price = parsePositiveNumber(req.body.real_price, 'real_price', true, { decimals: 2 });
  }
  if (req.body.selling_price !== undefined) {
    updates.selling_price = parsePositiveNumber(req.body.selling_price, 'selling_price', true, { decimals: 2 });
  }
  if (req.body.commission_points !== undefined) {
    updates.commission_points = parsePositiveNumber(req.body.commission_points, 'commission_points', true, { decimals: 2 });
  }
  if (req.body.loyalty_points !== undefined) {
    updates.loyalty_points = parsePositiveNumber(req.body.loyalty_points, 'loyalty_points', true, { decimals: 2 });
  }
  if (req.body.commission_amount !== undefined) {
    updates.commission_amount = parsePositiveNumber(req.body.commission_amount, 'commission_amount', true, { decimals: 2 });
  }
  if (req.body.low_stock_threshold !== undefined) {
    updates.low_stock_threshold = parsePositiveInt(req.body.low_stock_threshold, 'low_stock_threshold', true, 1_000_000);
  }
  if (req.body.sort_order !== undefined) {
    updates.sort_order = parsePositiveInt(req.body.sort_order, 'sort_order', true, 1_000_000);
  }
  if (req.body.is_active !== undefined) {
    if (typeof req.body.is_active !== 'boolean') {
      throw AppError.badRequest('"is_active" must be a boolean.', 'VALIDATION_ERROR');
    }
    updates.is_active = req.body.is_active;
  }

  const keys = Object.keys(updates);
  if (keys.length === 0) throw AppError.badRequest('No updateable fields provided.', 'VALIDATION_ERROR');

  const setClauses = keys.map((k, i) => `${k} = $${i + 2}`);
  const { rows } = await db.query(
    `UPDATE offers SET ${setClauses.join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [id, ...keys.map((k) => updates[k])]
  );

  audit({ userId: req.user.id, action: 'UPDATE', table: 'offers', recordId: id, oldValues: existing[0], newValues: { ...updates }, ip: req.clientIp });
  sendSuccess(res, rows[0], 200, 'Offer updated.');
});

const deleteOffer = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const { rows } = await db.query(
    `UPDATE offers SET is_active = FALSE, updated_at = NOW() WHERE id = $1 AND is_active = TRUE RETURNING id, name`,
    [id]
  );
  if (!rows[0]) throw AppError.notFound('Offer not found or already inactive.');
  audit({ userId: req.user.id, action: 'DELETE', table: 'offers', recordId: id, oldValues: { is_active: true }, newValues: { is_active: false }, ip: req.clientIp });
  sendSuccess(res, null, 200, `Offer "${rows[0].name}" deactivated.`);
});

const restoreOffer = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const { rows } = await db.query(
    `UPDATE offers SET is_active = TRUE, updated_at = NOW() WHERE id = $1 AND is_active = FALSE RETURNING *`,
    [id]
  );
  if (!rows[0]) throw AppError.notFound('Offer not found or already active.');
  audit({ userId: req.user.id, action: 'UPDATE', table: 'offers', recordId: id, oldValues: { is_active: false }, newValues: { is_active: true }, ip: req.clientIp });
  sendSuccess(res, rows[0], 200, `Offer "${rows[0].name}" restored.`);
});

const permanentDeleteOffer = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const { rows: checkRows } = await db.query(`SELECT id, name, is_active FROM offers WHERE id = $1`, [id]);
  if (!checkRows[0]) throw AppError.notFound('Offer not found.');
  if (checkRows[0].is_active) {
    throw AppError.badRequest('Deactivate the offer first, then delete permanently.', 'MUST_DEACTIVATE_FIRST');
  }
  try {
    await db.query(`DELETE FROM offers WHERE id = $1`, [id]);
  } catch (err) {
    // Only translate FK violations; rethrow unexpected DB failures cleanly (LO-04)
    if (err.code === '23503') {
      throw AppError.unprocessable('Cannot delete: this offer has historical sales. It must remain deactivated.', 'REFERENCED_ROW');
    }
    throw err;
  }
  audit({ userId: req.user.id, action: 'DELETE', table: 'offers', recordId: id, oldValues: checkRows[0], description: `Permanently deleted offer "${checkRows[0].name}"`, ip: req.clientIp });
  sendSuccess(res, null, 200, `Offer "${checkRows[0].name}" permanently deleted.`);
});

const createCategory = asyncHandler(async (req, res) => {
  requireFields(req.body, ['name']);
  const name      = sanitizeFormulaText(parseString(req.body.name, 'name', 50));
  const sortOrder = parsePositiveInt(req.body.sort_order ?? 0, 'sort_order', true, 1_000_000);
  const { rows: existing } = await db.query('SELECT id, name, is_active FROM offer_categories WHERE name = $1', [name]);

  let categoryRow;
  if (existing.length > 0) {
    if (existing[0].is_active) throw AppError.badRequest(`The category "${name}" already exists.`, 'ALREADY_EXISTS');
    const { rows: restored } = await db.query(
      `UPDATE offer_categories SET is_active = TRUE, sort_order = $2 WHERE id = $1 RETURNING id, name, sort_order, is_active`,
      [existing[0].id, sortOrder]
    );
    categoryRow = restored[0];
  } else {
    const { rows: inserted } = await db.query(
      `INSERT INTO offer_categories (name, sort_order) VALUES ($1, $2) RETURNING id, name, sort_order, is_active`,
      [name, sortOrder]
    );
    categoryRow = inserted[0];
  }
  audit({ userId: req.user.id, action: 'INSERT', table: 'offer_categories', recordId: categoryRow.id, newValues: categoryRow, ip: req.clientIp });
  sendCreated(res, categoryRow, 'Category created successfully.');
});

const deleteCategory = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const { rows: offerRows } = await db.query('SELECT id FROM offers WHERE category_id = $1 LIMIT 1', [id]);
  if (offerRows.length > 0) throw AppError.badRequest('Cannot delete this category because it is used by offers.');
  const { rows } = await db.query(`UPDATE offer_categories SET is_active = FALSE WHERE id = $1 AND is_active = TRUE RETURNING id, name`, [id]);
  if (!rows[0]) throw AppError.notFound('Category not found.');
  audit({ userId: req.user.id, action: 'DELETE', table: 'offer_categories', recordId: id, oldValues: { is_active: true }, newValues: { is_active: false }, ip: req.clientIp });
  sendSuccess(res, null, 200, `Category "${rows[0].name}" removed.`);
});

module.exports = {
  listOffers,
  listCategories,
  getOffer,
  createOffer,
  updateOffer,
  deleteOffer,
  restoreOffer,
  permanentDeleteOffer,
  createCategory,
  deleteCategory,
};
