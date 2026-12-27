'use strict';

const router = require('express').Router();
const customers = require('../controllers/storeCustomersController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5*1024*1024, files: 1 } });

router.use(authenticate);
router.get('/lookup', customers.lookup);
router.get('/pop-reminders', customers.popReminders);
router.get('/', customers.list);
router.post('/', customers.create);
router.post('/bulk-upload', authorize('admin'), upload.single('file'), customers.bulkUpload);
router.get('/:id/loyalty-ledger', customers.ledger);
router.post('/:id/adjust-points', authorize('admin'), customers.adjust);
router.get('/:id/visits', customers.visits);
router.get('/:id/purchases', customers.purchases);
router.post('/:id/check-in', customers.checkIn);
router.get('/:id', customers.get);
router.patch('/:id', customers.update);
module.exports = router;
