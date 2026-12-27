'use strict';

/**
 * Sentry initialisation. Loaded at the very top of server.js so it can
 * instrument Express and Node internals. If SENTRY_DSN is not set, Sentry
 * is a no-op — perfect for local development.
 */

const Sentry = require('@sentry/node');
const env    = require('./env');

if (env.SENTRY_DSN) {
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV,
    tracesSampleRate: 0,
    sendDefaultPii: false,
    beforeSend: require('../utils/privacy').eventSummary,
  });
}

module.exports = Sentry;
