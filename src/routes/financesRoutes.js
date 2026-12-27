'use strict';

const express = require('express');
const financesController = require('../controllers/financesController');
const balances = require('../controllers/storeAhlaBalancesController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');

const router = express.Router();

// All finance routes require an authenticated admin.
router.use(authenticate, authorize('admin'));

// ─── Global Pool & Ooredoo Integrations ──────────────────────────────────────
router.get('/pool', financesController.getPool);
router.post('/pool/sync', balances.sync);
router.get('/pool/store', balances.latest);
router.put('/pool', financesController.updatePool); // Manual Recharges/Rewards

// ─── Daily Reconciliation ───────────────────────────────────────────────────
router.get('/reconciliation/today', balances.reconcile);
router.get('/manual-ledger', financesController.getManualLedger);

// ─── Store Registers ────────────────────────────────────────────────────────
router.get('/registers', financesController.getRegisters);
router.put('/registers/:id', financesController.updateRegister);

module.exports = router;
