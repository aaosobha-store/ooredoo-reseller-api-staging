'use strict';

const path = require('path');
const express = require('express');
const multer = require('multer');
const AppError = require('../utils/AppError');
const productsController = require('../controllers/productsController');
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

router.use(authenticate);

// ─── Category Routes ─────────────────────────────────────────────────────────
router.get('/categories', productsController.listCategories);
router.post('/categories', authorize('admin'), productsController.createCategory);
router.put('/categories/:id', authorize('admin'), productsController.updateCategory);
router.delete('/categories/:id', authorize('admin'), productsController.deleteCategory);

// ─── Product Routes ──────────────────────────────────────────────────────────
router.get('/', productsController.listProducts);
router.get('/sku-lookup', authorize('admin'), productsController.lookupMasterProduct);
router.get('/:id', productsController.getProduct);
router.put('/:id/store-listing', authorize('admin'), productsController.setStoreListing);

router.post('/', authorize('admin'), productsController.createProduct);
router.patch('/:id', authorize('admin'), productsController.updateProduct);
router.delete('/:id', authorize('admin'), productsController.deleteProduct);

// Admin only: this changes stock and prices.
router.post('/bulk-upload', authorize('admin'), upload.single('file'), productsController.bulkUpload);

module.exports = router;
