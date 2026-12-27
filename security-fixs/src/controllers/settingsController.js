'use strict';

const db       = require('../config/db');
const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
const { auditWithin } = require('../utils/audit');
const AppError = require('../utils/AppError');
const { validateAmount } = require('../utils/validators');

// Closed allowlist of valid loyalty configuration keys and their safe bounds (MD-04)
const LOYALTY_KEY_RULES = Object.assign(Object.create(null), {
  point_to_dzd_value:    { min: 0.01, max: 10_000,    decimals_allowed: 4 }, // Strictly > 0 to prevent division-by-zero!
  min_points_to_redeem:  { min: 0,    max: 1_000_000, decimals_allowed: 2 },
  sim_earn_points:       { min: 0,    max: 100_000,   decimals_allowed: 2 },
  product_earn_points:   { min: 0,    max: 100_000,   decimals_allowed: 2 },
  storm_earn_percent:    { min: 0,    max: 100,       decimals_allowed: 4 },
  visit_bonus_min_spend: { min: 0,    max: 1_000_000, decimals_allowed: 2 },
  visit_bonus_points:    { min: 0,    max: 100_000,   decimals_allowed: 2 },
  referral_bonus_points: { min: 0,    max: 100_000,   decimals_allowed: 2 },
});

const getLoyaltySettings = asyncHandler(async (_req, res) => {
  const { rows } = await db.query('SELECT key, value FROM loyalty_settings');
  const settings = Object.create(null);
  for (const row of rows) {
    if (!Object.hasOwn(LOYALTY_KEY_RULES, row.key)) continue;
    const n = parseFloat(row.value);
    if (Number.isFinite(n)) settings[row.key] = n;
  }
  sendSuccess(res, { ...settings });
});

const updateLoyaltySettings = asyncHandler(async (req, res) => {
  const updates = req.body;
  if (!updates || typeof updates !== 'object' || Array.isArray(updates) || Object.keys(updates).length === 0) {
    throw AppError.badRequest('No settings provided to update.', 'VALIDATION_ERROR');
  }

  const cleanUpdates = Object.create(null);
  for (const [key, rawVal] of Object.entries(updates)) {
    if (!Object.hasOwn(LOYALTY_KEY_RULES, key)) {
      throw AppError.badRequest(`Unknown loyalty setting key: "${key}".`, 'VALIDATION_ERROR');
    }
    const rule = LOYALTY_KEY_RULES[key];
    cleanUpdates[key] = validateAmount(rawVal, {
      min: rule.min,
      max: rule.max,
      decimals_allowed: rule.decimals_allowed,
      fieldName: key,
    });
  }

  const keys = Object.keys(cleanUpdates);
  if (keys.length === 0) {
    throw AppError.badRequest('No valid loyalty settings provided.', 'VALIDATION_ERROR');
  }

  await db.withTransaction(async (client) => {
    for (const key of keys) {
      await client.query(
        `INSERT INTO loyalty_settings (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, cleanUpdates[key]]
      );
    }

    if (Object.hasOwn(cleanUpdates, 'sim_earn_points')) {
      await client.query(
        `UPDATE offers SET loyalty_points = $1 WHERE COALESCE(loyalty_points, 0) = 0`,
        [cleanUpdates.sim_earn_points]
      );
    }
    if (Object.hasOwn(cleanUpdates, 'product_earn_points')) {
      await client.query(
        `UPDATE products SET loyalty_points = $1 WHERE COALESCE(loyalty_points, 0) = 0`,
        [cleanUpdates.product_earn_points]
      );
    }

    await auditWithin(client, {
      userId:    req.user.id,
      action:    'UPDATE',
      table:     'loyalty_settings',
      recordId:  0,
      newValues: { ...cleanUpdates },
      ip:        req.clientIp,
    });
  });

  sendSuccess(res, { ...cleanUpdates }, 200, 'Loyalty rules updated successfully.');
});

module.exports = { getLoyaltySettings, updateLoyaltySettings, LOYALTY_KEY_RULES };
