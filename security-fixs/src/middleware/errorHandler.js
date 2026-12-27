'use strict';

const env      = require('../config/env');
const logger   = require('../utils/logger');

// Only expose raw SQL details and stack traces in local development (LO-01)
const EXPOSE_DEBUG = env.IS_DEV === true;

const errorHandler = (err, req, res, _next) => {
  if (err.isOperational) {
    const body = {
      success: false,
      status:  err.status,
      code:    err.code,
      message: err.message,
    };
    if (err.details && typeof err.details === 'object') {
      Object.assign(body, err.details);
    }
    return res.status(err.statusCode).json(body);
  }

  // ── PostgreSQL constraint violations → map to 4xx without leaking schema names (LO-01)
  if (err.code === '23505') {
    return res.status(409).json({
      success: false,
      status:  'fail',
      code:    'DUPLICATE_ENTRY',
      message: 'A record with that value already exists.',
      detail:  EXPOSE_DEBUG ? err.detail : undefined,
    });
  }

  if (err.code === '23503') {
    return res.status(422).json({
      success: false,
      status:  'fail',
      code:    'INVALID_REFERENCE',
      message: 'Referenced record does not exist or is still in use.',
      detail:  EXPOSE_DEBUG ? err.detail : undefined,
    });
  }

  if (err.code === '23514') {
    return res.status(422).json({
      success: false,
      status:  'fail',
      code:    'CONSTRAINT_VIOLATION',
      message: EXPOSE_DEBUG ? err.message : 'Input violates data validation constraints.',
    });
  }

  if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
    return res.status(401).json({
      success: false,
      status:  'fail',
      code:    'TOKEN_INVALID',
      message: 'Invalid or expired token.',
    });
  }

  if (err.type === 'entity.too.large' || err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      success: false,
      status:  'fail',
      code:    'PAYLOAD_TOO_LARGE',
      message: 'Request payload exceeds the maximum allowed size.',
    });
  }

  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({
      success: false,
      status:  'fail',
      code:    'INVALID_JSON',
      message: 'Request body is not valid JSON.',
    });
  }

  logger.error({
    message: err.message,
    stack:   err.stack,
    url:     req.originalUrl,
    method:  req.method,
    userId:  req.user?.id,
  }, 'Unhandled error');

  try {
    const Sentry = require('@sentry/node');
    Sentry.captureException(err, {
      user: req.user ? { id: req.user.id, username: req.user.username } : undefined,
      extra: { url: req.originalUrl, method: req.method },
    });
  } catch { /* Sentry not configured — skip */ }

  return res.status(500).json({
    success: false,
    status:  'error',
    code:    'INTERNAL_SERVER_ERROR',
    message: EXPOSE_DEBUG ? err.message : 'Something went wrong. Please try again.',
    stack:   EXPOSE_DEBUG ? err.stack : undefined,
  });
};

const notFoundHandler = (req, res) => {
  res.status(404).json({
    success: false,
    status:  'fail',
    code:    'ROUTE_NOT_FOUND',
    message: `Cannot ${req.method} ${req.originalUrl}`,
  });
};

module.exports = { errorHandler, notFoundHandler };
