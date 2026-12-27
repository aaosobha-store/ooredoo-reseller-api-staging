'use strict';

const path = require('path');
const express = require('express');
const multer = require('multer');
const AppError = require('../utils/AppError');
const customersController = require('../controllers/customersController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');

const ALLOWED_EXTS = new Set(['.xlsx', '.xls', '.csv']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 }, // 5 MB max to prevent OOM
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_EXTS.has(ext)) {
      return cb(AppError.badRequest('Only .xlsx, .xls, or .csv files are allowed.', 'INVALID_FILE_TYPE'));
    }
    cb(null, true);
  },
});

const router = express.Router();

// All authenticated users (admin + cashier) need access for the sale flow.
router.use(authenticate);

// 1. STATIC ROUTES (Must come first!)
router.get('/lookup', customersController.lookupByPhone);
if (typeof customersController.getRetentionOverview === 'function') {
  router.get('/retention-overview', customersController.getRetentionOverview);
}
router.get('/', customersController.listCustomers);
router.post('/', customersController.createCustomer);
router.post('/bulk-upload', authorize('admin'), upload.single('file'), customersController.bulkUpload);
router.get('/pop-reminders', customersController.getPopReminders);

// 2. DYNAMIC ID ROUTES (Must come after static routes!)
router.get('/:id', customersController.getCustomer);
router.patch('/:id', customersController.updateCustomer);
router.delete('/:id', authorize('admin'), customersController.deleteCustomer);
if (typeof customersController.getCustomerVisits === 'function') {
  router.get('/:id/visits', customersController.getCustomerVisits);
}
if (typeof customersController.recordCustomerCheckIn === 'function') {
  router.post('/:id/check-in', customersController.recordCustomerCheckIn);
}
router.get('/:id/purchases', customersController.getCustomerPurchases);
router.get('/:id/loyalty-ledger', customersController.getCustomerLoyaltyLedger);
router.post('/:id/adjust-points', authorize('admin'), customersController.adjustCustomerPoints);

module.exports = router;