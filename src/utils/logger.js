'use strict';

const pino = require('pino');
const env  = require('../config/env');

const logger = pino({
  level: env.IS_PROD ? 'info' : 'debug',
  serializers: {
    err: err => ({ type: err?.name, status: err?.statusCode }),
    req: req => ({ id: req.id, method: req.method }),
    res: res => ({ statusCode: res.statusCode }),
  },
  redact: { paths: ['password', 'secret', 'token', 'accessToken', 'refreshToken', 'phone', 'otp',
    'headers', 'body', 'url', 'stack', 'message', 'authorization', 'cookie'], remove: true },
  timestamp: pino.stdTimeFunctions.isoTime,
});

module.exports = logger;
