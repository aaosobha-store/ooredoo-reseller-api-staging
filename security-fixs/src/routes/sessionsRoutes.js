'use strict';

const express = require('express');
const sessionsController = require('../controllers/sessionsController');
const { authenticate } = require('../middleware/authenticate');
const { authorize } = require('../middleware/authorize');
const salesController = require('../controllers/salesController');

const router = express.Router();

router.use(authenticate);

// Open a new session (cashiers open their own; admins can open on behalf)
router.post('/', sessionsController.openSession);

// List sessions (cashiers see own; admins see all, filterable)
router.get('/', sessionsController.listSessions);

// Admin-Only Dashboards
router.get('/live', authorize('admin'), sessionsController.getLiveSessions);

// Session-Specific Routes
router.get('/:id', sessionsController.getSession);
router.post('/:id/close', sessionsController.closeSession);
router.post('/:id/approve-swap', authorize('admin'), sessionsController.approveShiftSwap);
router.get('/:id/totals', sessionsController.getSessionTotals);
router.get('/:id/stock', sessionsController.getSessionStock);
router.post('/:id/stock-assign', authorize('admin'), sessionsController.assignStock);
router.get('/:sessionId/history', salesController.getSessionHistory);

module.exports = router;
