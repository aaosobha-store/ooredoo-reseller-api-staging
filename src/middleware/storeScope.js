'use strict';

const AppError = require('../utils/AppError');

// Every newly enabled route needs an ownership or store-boundary review.
const storeRoutes = {
  GET: [
    /^\/api\/sales\/pending-recharges$/,
    /^\/api\/customers(?:\/(?:lookup|pop-reminders|[1-9]\d*(?:\/(?:visits|purchases|loyalty-ledger))?))?$/,
    /^\/api\/(?:offers|products)(?:\/(?:categories|[1-9]\d*))?$/,
    /^\/api\/products\/sku-lookup$/,
    /^\/api\/inventory\/serials\/(?:available|resolve)$/,
    /^\/api\/inventory\/(?:stock|valuation|alerts|movements)$/,
    /^\/api\/inventory\/(?:returnable-sales|customer-returns|supplier-returns|transfers)$/,
    /^\/api\/purchases(?:\/(?:options|[1-9]\d*))?$/,
    /^\/api\/sessions(?:\/[1-9]\d*(?:\/(?:totals|stock|history))?)?$/,
    /^\/api\/sales\/(?:history\/[1-9]\d*|operations\/[0-9a-f-]+)$/,
    /^\/api\/settings\/(?:loyalty|receipt-print|barcode-print)$/,
    /^\/api\/finances\/(?:pool\/store|reconciliation\/today)$/,
  ],
  POST: [
    /^\/api\/customers(?:\/bulk-upload|\/[1-9]\d*\/(?:adjust-points|check-in))?$/,
    /^\/api\/sessions(?:\/[1-9]\d*\/close)?$/,
    /^\/api\/sales\/batch$/,
    /^\/api\/sales\/proxy\/nbservice$/,
    /^\/api\/finances\/pool\/sync$/,
    /^\/api\/purchases(?:\/[1-9]\d*\/(?:confirm|cancel|receive))?$/,
    /^\/api\/inventory\/(?:customer-returns(?:\/[1-9]\d*\/inspect)?|supplier-returns|transfers)$/,
  ],
  PUT: [/^\/api\/products\/[1-9]\d*\/store-listing$/],
  PATCH: [/^\/api\/purchases\/[1-9]\d*$/, /^\/api\/customers\/[1-9]\d*$/, /^\/api\/settings\/loyalty$/],
};

function checkStoreRoute(req) {
  const path = (req.baseUrl + req.path).replace(/\/+$/, '');
  if ((req.user.isSuperuser && !req.user.storeId) || /^\/api\/(?:auth|stores)(?:\/|$)/.test(path)) return;
  if (!req.user.storeId) {
    throw AppError.forbidden('An active store membership is required.', 'STORE_REQUIRED');
  }
  if (!(storeRoutes[req.method] || []).some(pattern => pattern.test(path))) {
    throw AppError.forbidden('This operation is unavailable for a store-scoped account.', 'STORE_SCOPE_REQUIRED');
  }
}

module.exports = { checkStoreRoute };
