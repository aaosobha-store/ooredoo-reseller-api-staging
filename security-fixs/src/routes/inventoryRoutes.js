'use strict';

const express = require('express');
const c = require('../controllers/inventoryController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');

const router = express.Router();
router.use(authenticate);

// ─── Cashier-safe (any logged-in user; controllers restrict to the caller's own store) ───
router.get('/serials/available', c.availableSerials);   // sellable devices, no cost/supplier data
router.get('/serials/resolve', c.resolveSerial);        // scan IMEI -> device id/product
router.get('/returnable-sales', c.searchReturnableSales);
router.post('/customer-returns', c.createCustomerReturn);

// ─── Admin only ──────────────────────────────────────────────────────────────
router.use(authorize('admin'));
router.get('/brands', c.listBrands);
router.post('/brands', c.createBrand);
router.patch('/brands/:id', c.updateBrand);

router.get('/stock', c.stock);
router.get('/valuation', c.valuation);
router.get('/alerts', c.alerts);
router.get('/movements', c.movements);
router.get('/products/:id/history', c.productHistory);

router.get('/serials', c.serials);
router.get('/serials/lookup', c.serialLookup);
router.get('/serials/:id', c.serialDetail);
router.post('/serials/:id/status', c.changeSerialStatus);

router.get('/adjustments', c.listAdjustments);
router.get('/adjustments/:id', c.getAdjustment);
router.post('/adjustments', c.createAdjustment);

router.get('/customer-returns', c.listCustomerReturns);
router.post('/customer-returns/:id/inspect', c.inspectCustomerReturn);

router.get('/supplier-returns', c.listSupplierReturns);
router.post('/supplier-returns', c.createSupplierReturn);

router.get('/transfers', c.listTransfers);
router.post('/transfers', c.createTransfer);

router.get('/reconcile', c.reconcile);
router.post('/reconcile/rebuild', c.rebuild);

module.exports = router;