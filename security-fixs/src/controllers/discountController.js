'use strict';

const crypto   = require('crypto');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const { requireFields, parseString, validateAmount, sanitizeFormulaText } = require('../utils/validators');

// Bounded in-memory store with automatic background TTL eviction & UUID keys (MD-03)
const EXPIRATION_MS        = 30 * 60 * 1000;
const MAX_PENDING_REQUESTS = 500;
const requestsStore        = new Map();

const stripHtml = (s) => String(s || '').replace(/[<>]/g, '').trim();

const evictExpired = () => {
  const cutoff = Date.now() - EXPIRATION_MS;
  for (const [id, data] of requestsStore.entries()) {
    if (data.created_at < cutoff) {
      requestsStore.delete(id);
    }
  }
};

const sweepTimer = setInterval(evictExpired, 5 * 60 * 1000);
sweepTimer.unref();

const requestDiscount = asyncHandler(async (req, res) => {
  evictExpired();
  if (requestsStore.size >= MAX_PENDING_REQUESTS) {
    throw AppError.tooManyRequests('Too many pending discount requests. Please wait for admin review.', 'DISCOUNT_QUEUE_FULL');
  }

  requireFields(req.body, ['product_name', 'price']);
  const productName = sanitizeFormulaText(stripHtml(parseString(req.body.product_name, 'product_name', 150)));
  const price       = validateAmount(req.body.price, { min: 0, max: 9_999_999_999.99, decimals_allowed: 2, fieldName: 'price' });
  const requestedDiscount = req.body.requested_discount !== undefined && req.body.requested_discount !== null && req.body.requested_discount !== ''
    ? validateAmount(req.body.requested_discount, { min: 0.01, max: price, decimals_allowed: 2, fieldName: 'requested_discount' })
    : null;

  const id = crypto.randomUUID();
  const requestData = {
    id,
    cashier_id:         req.user.id,
    store_id:           req.user.storeId ?? null,
    cashier_name:       req.user.full_name || req.user.fullName || req.user.username || 'Cashier',
    product_name:       productName,
    price,
    requested_discount: requestedDiscount,
    approved_discount:  null,
    status:             'pending',
    consumed:           false,
    created_at:         Date.now(),
  };
  requestsStore.set(id, requestData);
  sendCreated(res, requestData, 'Discount requested');
});

const getPendingRequests = asyncHandler(async (_req, res) => {
  evictExpired();
  const pending = [];
  for (const data of requestsStore.values()) {
    if (data.status === 'pending' && !data.consumed) {
      pending.push(data);
    }
  }
  sendSuccess(res, pending);
});

const getRequestStatus = asyncHandler(async (req, res) => {
  evictExpired();
  const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
  const data = requestsStore.get(id);
  if (!data) throw AppError.notFound('Request expired or not found.');

  // Prevent horizontal IDOR across cashiers (MD-03)
  if (req.user.role !== 'admin' && data.cashier_id !== req.user.id) {
    throw AppError.forbidden('You do not own this discount request.', 'INSUFFICIENT_OWNERSHIP');
  }
  sendSuccess(res, data);
});

const resolveRequest = asyncHandler(async (req, res) => {
  evictExpired();
  requireFields(req.body, ['status']);
  const { status } = req.body;
  if (!['approved', 'rejected'].includes(status)) {
    throw AppError.badRequest('status must be "approved" or "rejected".', 'VALIDATION_ERROR');
  }

  const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
  const data = requestsStore.get(id);
  if (!data) throw AppError.notFound('Request expired or not found.');
  if (data.consumed) throw AppError.conflict('Discount request was already used.', 'ALREADY_CONSUMED');

  const approvedDiscount = status === 'approved' && req.body.approved_discount !== undefined
    ? validateAmount(req.body.approved_discount, { min: 0.01, max: data.price, decimals_allowed: 2, fieldName: 'approved_discount' })
    : data.requested_discount;

  data.status            = status;
  data.approved_discount = status === 'approved' ? approvedDiscount : null;
  data.resolved_by       = req.user.id;
  data.resolved_at       = Date.now();
  requestsStore.set(id, data);

  audit({
    userId:      req.user.id,
    action:      'UPDATE',
    table:       'discount_requests',
    recordId:    null,
    newValues:   { request_id: id, cashier_id: data.cashier_id, product_name: data.product_name, status, approved_discount: data.approved_discount },
    description: `Admin ${status} discount request ${id}`,
    ip:          req.clientIp,
  });

  sendSuccess(res, data);
});

/**
 * Verify and atomically consume a one-time admin-approved discount override during POS checkout (MD-03).
 */
const consumeApprovedDiscount = (requestId, { cashierId, discountAmount }) => {
  evictExpired();
  if (!requestId || typeof requestId !== 'string') return false;
  const data = requestsStore.get(requestId.trim());
  if (!data || data.status !== 'approved' || data.consumed) return false;
  if (data.cashier_id !== cashierId) return false;
  if (data.approved_discount !== null && discountAmount > data.approved_discount + 0.001) return false;
  data.consumed = true;
  data.consumed_at = Date.now();
  return true;
};

module.exports = {
  requestDiscount,
  getPendingRequests,
  getRequestStatus,
  resolveRequest,
  consumeApprovedDiscount,
};
