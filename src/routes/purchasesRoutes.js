'use strict';

const express = require('express');
const c = require('../controllers/purchasesController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');

const router = express.Router();
router.use(authenticate, authorize('admin'));

router.get('/', c.list);
router.get('/options', c.options);
router.post('/', c.create);
router.get('/:id', c.get);
router.patch('/:id', c.update);                 // drafts only
router.post('/:id/confirm', c.confirm);         // draft -> ordered (no stock yet)
router.post('/:id/cancel', c.cancel);
router.post('/:id/receive', c.receive);         // complete or partial; requires idempotency_key

module.exports = router;
