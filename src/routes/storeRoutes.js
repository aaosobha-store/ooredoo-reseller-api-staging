'use strict';

const express = require('express');
const router = express.Router();
const storeController = require('../controllers/storeController');
const { authenticate } = require('../middleware/authenticate');

// Require a valid access token on all store endpoints
router.use(authenticate);

// GET /api/stores
router.get('/', storeController.getStores);
router.put('/:storeId/memberships/:userId', storeController.setMembership);
router.delete('/:storeId/memberships/:userId', storeController.setMembership);

module.exports = router;
