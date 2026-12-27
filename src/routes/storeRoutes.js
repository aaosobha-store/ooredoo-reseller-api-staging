'use strict';

const express = require('express');
const router = express.Router();
const storeController = require('../controllers/storeController');
const staff = require('../controllers/storeStaffController');
const { authenticate } = require('../middleware/authenticate');

// Require a valid access token on all store endpoints
router.use(authenticate);

// GET /api/stores
router.get('/', storeController.getStores);
router.get('/overview', staff.overview);
router.get('/staff', staff.list);
router.get('/audit', staff.audit);
router.post('/onboard', staff.onboard);
router.post('/staff', staff.create);
router.patch('/staff/:userId', staff.update);
router.put('/:storeId/ahla', staff.replaceAhla);
router.put('/:storeId/memberships/:userId', storeController.setMembership);
router.delete('/:storeId/memberships/:userId', storeController.setMembership);

module.exports = router;
