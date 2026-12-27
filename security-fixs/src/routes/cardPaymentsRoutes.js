'use strict';

const express = require('express');
const controller = require('../controllers/cardPaymentsController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');

const router = express.Router();

router.use(authenticate);

// Cashiers record and view card payments of their own open session.
router.post('/', authorize('cashier'), controller.createCardPayment);
router.get('/me', authorize('cashier'), controller.listMyCardPayments);

// Both cashiers (own open session) and admins (any session, with automatic register_ledger rebuild) can void.
router.post('/:id/void', authorize('cashier', 'admin'), controller.voidCardPayment);

module.exports = router;