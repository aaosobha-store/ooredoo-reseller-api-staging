'use strict';

const express = require('express');
const c = require('../controllers/suppliersController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');

const router = express.Router();
router.use(authenticate, authorize('admin'));   // supplier data & costs are admin-only

router.get('/', c.list);
router.post('/', c.create);
router.get('/:id', c.get);
router.patch('/:id', c.update);
router.get('/:id/products', c.listProducts);
router.put('/:id/products/:productId', c.upsertProductLink);
router.delete('/:id/products/:productId', c.removeProductLink);
router.get('/:id/payments', c.listPayments);
router.post('/:id/payments', c.addPayment);

module.exports = router;
