// src/controllers/settingsController.js
'use strict';

const db = require('../config/db');
const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const AppError = require('../utils/AppError');

const getLoyaltySettings = asyncHandler(async (req, res) => {
  const { rows } = await db.query('SELECT key, value FROM loyalty_settings');
  const settings = {};
  rows.forEach((row) => {
    settings[row.key] = parseFloat(row.value);
  });
  sendSuccess(res, settings);
});

const updateLoyaltySettings = asyncHandler(async (req, res) => {
  const updates = req.body;
  if (!updates || typeof updates !== 'object' || Object.keys(updates).length === 0) {
    throw AppError.badRequest('No settings provided to update.');
  }

  await db.withTransaction(async (client) => {
    for (const [key, rawVal] of Object.entries(updates)) {
      const value = Number(rawVal);
      if (!Number.isFinite(value) || value < 0) continue;

      await client.query(
        `INSERT INTO loyalty_settings (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, value]
      );
    }

    // Propagate global default SIM & Product loyalty points if updated
    if (Number.isFinite(Number(updates.sim_earn_points))) {
      await client.query(
        `UPDATE offers SET loyalty_points = $1 WHERE COALESCE(loyalty_points, 0) = 0`,
        [Number(updates.sim_earn_points)]
      );
    }
    if (Number.isFinite(Number(updates.product_earn_points))) {
      await client.query(
        `UPDATE products SET loyalty_points = $1 WHERE COALESCE(loyalty_points, 0) = 0`,
        [Number(updates.product_earn_points)]
      );
    }
  });

  audit({
    userId: req.user.id,
    action: 'UPDATE',
    table: 'loyalty_settings',
    recordId: 0,
    newValues: updates,
    ip: req.clientIp,
  });

  sendSuccess(res, updates, 200, 'Loyalty rules updated successfully.');
});

module.exports = { getLoyaltySettings, updateLoyaltySettings };