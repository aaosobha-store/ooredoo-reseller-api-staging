'use strict';

const express = require('express');
const advancesController = require('../controllers/advancesController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');

const router = express.Router();

// ─── Protected Routes ────────────────────────────────────────────────────────
router.use(authenticate);

// ─── Admin-only endpoints ────────────────────────────────────────────────────
router.post('/repayment', authorize('admin'), advancesController.createRepayment);
router.get('/', authorize('admin'), advancesController.getAllAdvances);
router.get('/cashier-360', authorize('admin'), advancesController.getCashier360);
router.get('/cashier/:id', authorize('admin'), advancesController.getCashierAdvances);
router.get('/salary', authorize('admin'), advancesController.getPayroll);
router.post('/salary/payments', authorize('admin'), advancesController.createSalaryPayment);
router.post('/salary/payments/:id/void', authorize('admin'), advancesController.voidSalaryPayment);
router.post('/salary/adjustments', authorize('admin'), advancesController.createSalaryAdjustment);
router.post('/salary/adjustments/:id/void', authorize('admin'), advancesController.voidSalaryAdjustment);
router.put('/salary/base', authorize('admin'), advancesController.setBaseSalary);
router.put('/salary/schedule', authorize('admin'), advancesController.setWorkSchedule);
router.patch('/salary/app-commission', authorize('admin'), advancesController.setAppCommissionEnabled);
router.patch('/salary/bonus', authorize('admin'), advancesController.setBonusFlag);

// Non-session staff (paid, no login)
router.get('/staff', authorize('admin'), advancesController.listStaff);
router.post('/staff', authorize('admin'), advancesController.createStaff);
router.post('/staff/advance', authorize('admin'), advancesController.createStaffAdvance);
router.patch('/staff/:id', authorize('admin'), advancesController.updateStaff);
router.get('/staff/:id/advances', authorize('admin'), advancesController.getStaffAdvances);
router.get('/settings', authorize('admin'), advancesController.getPayrollSettings);
router.put('/settings', authorize('admin'), advancesController.updatePayrollSettings);

// ─── Product Requests (Cashier + Admin) ──────────────────────────────────────
router.get('/product-requests', authorize('cashier', 'admin'), advancesController.listProductRequests);
router.post('/product-requests', authorize('cashier', 'admin'), advancesController.createProductRequest);
router.put('/product-requests/:id/resolve', authorize('admin'), advancesController.resolveProductRequest);

// ─── Cashier + admin endpoints ───────────────────────────────────────────────
router.post('/', authorize('cashier', 'admin'), advancesController.createAdvance);
router.get('/me', authorize('cashier', 'admin'), advancesController.getMyAdvances);
router.get('/salary/me', authorize('cashier'), advancesController.getMyPayroll);
router.post('/:id/void', authorize('cashier', 'admin'), advancesController.voidAdvance);

module.exports = router;