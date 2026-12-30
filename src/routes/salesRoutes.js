'use strict';

const express = require('express');
const salesController = require('../controllers/salesController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');

const router = express.Router();

// ─── Protected Routes ────────────────────────────────────────────────────────
router.use(authenticate);
router.get('/pending-recharges', require('../utils/asyncHandler').asyncHandler(require('../services/pendingRecharges').list));
router.get('/operations/:key', require('../utils/asyncHandler').asyncHandler(require('../services/operations').status));

// ─── Shared Cashier + Admin Routes (ownership verified inside controller) ────
router.get('/history/:sessionId', authorize('cashier', 'admin'), salesController.getSessionHistory);
router.get('/debt-balance/:customerId', authorize('cashier', 'admin'), salesController.getCustomerDebtBalance);
router.post('/:type/:id/void', authorize('cashier', 'admin'), salesController.voidTransaction);

// ─── Cashier-Only POS Ring-Up Routes ─────────────────────────────────────────
router.use(authorize('cashier'));

router.post('/sim', salesController.recordSimSale);
router.post('/storm', salesController.recordStormEntry);
router.post('/accessory', salesController.recordAccessorySale);
router.post('/batch', salesController.recordBatchSale);
router.post('/debt', salesController.recordDebt);
router.post('/debt-repayment', salesController.recordDebtRepayment);

// ─── Ooredoo USSD Proxy Route ────────────────────────────────────────────────
router.post('/proxy/nbservice', salesController.proxyNbservice);

module.exports = router;
