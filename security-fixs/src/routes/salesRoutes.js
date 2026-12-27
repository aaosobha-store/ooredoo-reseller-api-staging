'use strict';

const express = require('express');
const salesController = require('../controllers/salesController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');

const router = express.Router();

router.use(authenticate);

// ─── Shared Cashier + Admin Routes (strictly ownership-verified in controller — CT-01, HI-06) ───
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

// ─── Allowlisted & Audited Ooredoo USSD Endpoint (CT-02) ─────────────────────
router.post('/proxy/nbservice', salesController.proxyNbservice);

module.exports = router;
