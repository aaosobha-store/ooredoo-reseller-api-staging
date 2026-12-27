'use strict';

const AppError = require('../utils/AppError');

// Global finance callers have no authenticated store context.
async function callOoredooApi() {
  throw AppError.conflict('Select a store through an approved Ahla workflow.', 'AHLA_STORE_REQUIRED');
}

module.exports = { callOoredooApi };
