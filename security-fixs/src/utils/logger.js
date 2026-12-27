'use strict';

const pino = require('pino');
const env  = require('../config/env');

// Redact sensitive HTTP headers, cookies, tokens, passwords, MFA codes, and PINs (CT-03)
const logger = pino({
  level: env.IS_PROD ? 'info' : 'debug',
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      'headers.authorization',
      'headers.cookie',
      'headers["set-cookie"]',
      '*.password',
      '*.currentPassword',
      '*.newPassword',
      '*.password_hash',
      '*.new_password_hash',
      '*.pin',
      '*.code_pin',
      '*.code',
      '*.sms_code',
      '*.accessToken',
      '*.refreshToken',
      '*.challengeToken',
      '*.totp_secret',
      '*.totp_secret_enc',
      '*.secret',
    ],
    censor: '[REDACTED]',
  },
});

module.exports = logger;
