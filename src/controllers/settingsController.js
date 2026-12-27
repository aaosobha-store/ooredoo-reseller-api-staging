// src/controllers/settingsController.js
'use strict';

const db = require('../config/db');
const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const AppError = require('../utils/AppError');
const loyaltyKeys = new Set(['sim_earn_points','product_earn_points','storm_earn_percent','point_to_dzd_value',
  'min_points_to_redeem','visit_bonus_points','visit_bonus_min_spend','referral_bonus_points',
  'tier_bronze','tier_silver','tier_gold','tier_vip','tier_vvip']);

const getLoyaltySettings = asyncHandler(async (req, res) => {
  const { rows } = req.user.storeId
    ? await db.query('SELECT key,value FROM store_loyalty_settings WHERE store_id=$1', [req.user.storeId])
    : await db.query('SELECT key,value FROM loyalty_settings');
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
  for (const [key, raw] of Object.entries(updates)) {
    if (!loyaltyKeys.has(key) || typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 ||
        (key === 'point_to_dzd_value' && raw <= 0)) throw AppError.badRequest('Invalid loyalty setting.');
  }
  if (req.user.storeId) {
    await db.withTransaction(async client => {
      for (const [key, value] of Object.entries(updates)) {
        await client.query(`INSERT INTO store_loyalty_settings(store_id,key,value) VALUES($1,$2,$3)
          ON CONFLICT(store_id,key) DO UPDATE SET value=EXCLUDED.value`, [req.user.storeId,key,value]);
      }
    });
    audit({ userId: req.user.id, action: 'UPDATE', table: 'store_loyalty_settings',
      recordId: req.user.storeId, newValues: updates, ip: req.clientIp });
    return sendSuccess(res, updates, 200, 'Store loyalty rules updated.');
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
