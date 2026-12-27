'use strict';

const logger        = require('../utils/logger');
const env           = require('../config/env');
const AppError      = require('../utils/AppError');
const { maskPhone } = require('../utils/mfa');

const TIMEOUT_MS  = 8000;
const OTP_TTL_SEC = 300;

const providers = {
  httpsms: {
    isConfigured: () => Boolean(env.HTTPSMS_API_KEY && env.HTTPSMS_FROM),
    send: (phone, text) =>
      post(
        'https://api.httpsms.com/v1/messages/send',
        { 'x-api-key': env.HTTPSMS_API_KEY },
        { content: text, from: env.HTTPSMS_FROM, to: phone }
      ),
  },

  textbee: {
    isConfigured: () => Boolean(env.TEXTBEE_API_KEY && env.TEXTBEE_DEVICE_ID),
    send: (phone, text) =>
      post(
        `https://api.textbee.dev/api/v1/gateway/devices/${encodeURIComponent(env.TEXTBEE_DEVICE_ID)}/send-sms`,
        { 'x-api-key': env.TEXTBEE_API_KEY },
        { recipients: [phone], message: text }
      ),
  },

  smsgate: {
    isConfigured: () => Boolean(env.SMSGATE_USERNAME && env.SMSGATE_PASSWORD),
    send: (phone, text) => {
      const auth = Buffer.from(`${env.SMSGATE_USERNAME}:${env.SMSGATE_PASSWORD}`).toString('base64');
      return post(
        `${env.SMSGATE_URL.replace(/\/+$/, '')}/messages`,
        { Authorization: `Basic ${auth}` },
        {
          textMessage: { text },
          phoneNumbers: [phone],
          priority: 100,
          ttl: OTP_TTL_SEC,
        }
      );
    },
  },
};

async function post(url, headers, body) {
  if (typeof fetch !== 'function') {
    throw new Error('Global fetch is not available (Node 18+ required).');
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
}

const failedAt = new Map();

const orderedProviders = () => {
  const cooldownMs = env.SMS_PROVIDER_COOLDOWN_MIN * 60_000;
  const names = env.SMS_PROVIDERS
    .split(',').map((n) => n.trim().toLowerCase())
    .filter((n) => Object.hasOwn(providers, n) && providers[n].isConfigured());

  const healthy = names.filter((n) => !failedAt.has(n) || Date.now() - failedAt.get(n) >= cooldownMs);
  const resting = names.filter((n) => !healthy.includes(n));
  return [...healthy, ...resting];
};

const sendSms = async (phone, text) => {
  const queue = orderedProviders();

  if (!env.IS_PROD && !env.SMS_SEND_IN_DEV) {
    // Never log plaintext OTP codes unless explicitly opted into local dev debug (HI-05)
    if (env.SMS_LOG_OTP_IN_DEV) {
      logger.debug({ phone: maskPhone(phone), devMessage: text }, '[SMS:dev-opt-in] message suppressed');
    } else {
      logger.info({ phone: maskPhone(phone), providers: queue }, '[SMS:dev] message suppressed (OTP hidden)');
    }
    return;
  }

  if (queue.length === 0) {
    logger.error('[SMS] No SMS provider is configured.');
    throw new AppError('SMS could not be sent. Contact admin.', 503, 'SMS_UNAVAILABLE');
  }

  for (const name of queue) {
    try {
      await providers[name].send(phone, text);
      failedAt.delete(name);
      logger.info({ provider: name, to: maskPhone(phone) }, '[SMS] sent');
      return;
    } catch (err) {
      failedAt.set(name, Date.now());
      logger.warn(
        { provider: name, status: err.status, reason: err.name === 'TimeoutError' ? 'timeout' : err.message },
        '[SMS] provider failed, trying next'
      );
    }
  }

  logger.error('[SMS] all providers failed.');
  throw new AppError('SMS could not be sent right now. Please try again in a moment.', 503, 'SMS_UNAVAILABLE');
};

module.exports = { sendSms };
