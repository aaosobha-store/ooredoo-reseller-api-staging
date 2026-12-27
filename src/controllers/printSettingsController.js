'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const barcodeSettings = require('../utils/barcodePrintSettings');
const receiptSettings = require('../utils/receiptPrintSettings');

const BARCODE_KEY = 'barcode_print';
const RECEIPT_KEY = 'receipt_print';

const loadSettings = async (key, helper) => {
  const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = $1`, [key]);
  return { ...helper.DEFAULTS, ...helper.pickKnown(rows[0]?.value || {}) };
};

// GET /api/settings/barcode-print — any logged-in user (cashiers may print labels too)
const getBarcodePrintSettings = asyncHandler(async (req, res) => {
  sendSuccess(res, await loadSettings(BARCODE_KEY, barcodeSettings));
});

// PUT /api/settings/barcode-print — admin only
const updateBarcodePrintSettings = asyncHandler(async (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw AppError.badRequest('Request body must be an object of settings.', 'VALIDATION_ERROR');
  }
  const current = await loadSettings(BARCODE_KEY, barcodeSettings);
  const { settings, errors } = barcodeSettings.validateSettings(req.body, current);
  if (errors.length) throw AppError.badRequest(errors.join(' '), 'VALIDATION_ERROR');

  await db.query(
    `INSERT INTO app_settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
    [BARCODE_KEY, JSON.stringify(settings), req.user.id]
  );

  audit({
    userId: req.user.id, action: 'UPDATE', table: 'app_settings', recordId: 0,
    newValues: settings, description: 'barcode_print settings', ip: req.clientIp,
  });

  sendSuccess(res, settings, 200, 'Barcode print settings saved.');
});

// GET /api/settings/receipt-print — any logged-in user (cashiers load this in ReceiptModal)
const getReceiptPrintSettings = asyncHandler(async (req, res) => {
  sendSuccess(res, await loadSettings(RECEIPT_KEY, receiptSettings));
});

// PUT /api/settings/receipt-print — admin only
const updateReceiptPrintSettings = asyncHandler(async (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw AppError.badRequest('Request body must be an object of settings.', 'VALIDATION_ERROR');
  }
  const current = await loadSettings(RECEIPT_KEY, receiptSettings);
  const { settings, errors } = receiptSettings.validateSettings(req.body, current);
  if (errors.length) throw AppError.badRequest(errors.join(' '), 'VALIDATION_ERROR');

  await db.query(
    `INSERT INTO app_settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
    [RECEIPT_KEY, JSON.stringify(settings), req.user.id]
  );

  audit({
    userId: req.user.id, action: 'UPDATE', table: 'app_settings', recordId: 0,
    newValues: settings, description: 'receipt_print settings', ip: req.clientIp,
  });

  sendSuccess(res, settings, 200, 'Receipt print settings saved.');
});

module.exports = {
  getBarcodePrintSettings,
  updateBarcodePrintSettings,
  getReceiptPrintSettings,
  updateReceiptPrintSettings,
};
