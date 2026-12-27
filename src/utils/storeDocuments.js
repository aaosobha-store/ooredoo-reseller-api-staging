'use strict';

const AppError = require('./AppError');

function boundStore(req, values = {}, field = 'store_id') {
  const storeId = req.user.storeId;
  if (!storeId) return { ...values };
  if (values[field] !== undefined && String(values[field]) !== String(storeId)) {
    throw AppError.forbidden('Switch to the requested store first.', 'STORE_ACCESS_DENIED');
  }
  return { ...values, [field]: storeId };
}

module.exports = { boundStore };
