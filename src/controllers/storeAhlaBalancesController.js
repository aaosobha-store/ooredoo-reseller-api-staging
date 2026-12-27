'use strict';

const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
const balances = require('../services/storeAhlaBalances');

function store(req,res) {
  res.set('Cache-Control','no-store');
  if (req.user.role !== 'admin' || !req.user.storeId) {
    throw AppError.forbidden('Select a store where you have administrator access.', 'STORE_REQUIRED');
  }
  return req.user.storeId;
}

exports.sync = asyncHandler(async (req,res) => sendSuccess(res,await balances.sync(store(req,res),req.user.id)));
exports.latest = asyncHandler(async (req,res) => sendSuccess(res,await balances.latest(store(req,res))));
exports.reconcile = asyncHandler(async (req,res) => sendSuccess(res,await balances.reconcile(store(req,res))));
