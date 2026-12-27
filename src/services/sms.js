'use strict';

const logger   = require('../utils/logger');
const env      = require('../config/env');
const AppError = require('../utils/AppError');

/**
 * SMS sender with automatic fallback between free Android-phone gateways.
 *
 * Providers are tried in the order of SMS_PROVIDERS (default "httpsms,textbee,smsgate").
 * When one fails (monthly free quota used up, phone offline, network error...) the next one is
 * tried immediately, and the failed provider is skipped for SMS_PROVIDER_COOLDOWN_MIN minutes
 * so later logins don't each wait for a timeout. After the cooldown it is tried first again,
 * so a monthly quota that resets is picked up automatically.
 *
 * All of them accept the message into a queue and the phone sends it: a 2xx answer means
 * "accepted", not "delivered".
 */

const TIMEOUT_MS = 8000;
const OTP_TTL_SEC = 300; // a code older than this is useless: tell the gateway not to send it late

// ─── Providers ───────────────────────────────────────────────────────────────

const providers = {
  // 200 messages / month (free plan)
  httpsms: {
    isConfigured: () => Boolean(env.HTTPSMS_API_KEY && env.HTTPSMS_FROM),
    send: (phone, text) =>
      post(
        'https://api.httpsms.com/v1/messages/send',
        { 'x-api-key': env.HTTPSMS_API_KEY },
        { content: text, from: env.HTTPSMS_FROM, to: phone }
      ),
  },

  // 300 messages / month, max 50 per day (free plan)
  textbee: {
    isConfigured: () => Boolean(env.TEXTBEE_API_KEY && env.TEXTBEE_DEVICE_ID),
    send: (phone, text) =>
      post(
        `https://api.textbee.dev/api/v1/gateway/devices/${encodeURIComponent(env.TEXTBEE_DEVICE_ID)}/send-sms`,
        { 'x-api-key': env.TEXTBEE_API_KEY },
        { recipients: [phone], message: text }
      ),
  },

  // SMS Gateway for Android (sms-gate.app): open source, no message cap of its own
  // (only your SIM plan). Cloud server by default; set SMSGATE_URL for a private/local server.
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
          priority: 100,      // >= 100 skips the app's anti-spam delay between messages
          ttl: OTP_TTL_SEC,   // drop the message if the phone was offline for too long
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

// ─── Fallback logic ──────────────────────────────────────────────────────────

const failedAt = new Map(); // provider name -> timestamp of last failure

const orderedProviders = () => {
  const cooldownMs = env.SMS_PROVIDER_COOLDOWN_MIN * 60_000;
  const names = env.SMS_PROVIDERS
    .split(',').map((n) => n.trim().toLowerCase())
    .filter((n) => providers[n] && providers[n].isConfigured());

  const healthy = names.filter((n) => !failedAt.has(n) || Date.now() - failedAt.get(n) >= cooldownMs);
  const resting = names.filter((n) => !healthy.includes(n));
  // Healthy ones first; resting ones are still a last resort if everything else fails.
  return [...healthy, ...resting];
};

/**
 * @param {string} phone  E.164, e.g. +213555123456
 * @param {string} text
 */
const sendSms = async (phone, text) => {
  const queue = orderedProviders();

  if (!env.IS_PROD && !env.SMS_SEND_IN_DEV) {
    // Development: print the message instead of spending free quota.
    logger.info({ phone, text, providers: queue }, '[SMS:dev] message not sent');
    return;
  }

  if (queue.length === 0) {
    logger.error('[SMS] No SMS provider is configured (check HTTPSMS_* / TEXTBEE_* / SMSGATE_* in .env).');
    throw new AppError('SMS could not be sent. Contact admin.', 503, 'SMS_UNAVAILABLE');
  }

  for (const name of queue) {
    try {
      await providers[name].send(phone, text);
      failedAt.delete(name);
      logger.info({ provider: name }, '[SMS] sent');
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