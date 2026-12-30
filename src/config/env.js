'use strict';

// Load .env in non-production environments
if (process.env.NODE_ENV !== 'production') {
  try {
    require('fs').readFileSync('.env', 'utf8')
      .split('\n')
      .filter(line => line && !line.startsWith('#'))
      .forEach(line => {
        const [key, ...rest] = line.split('=');
        if (key && rest.length && !process.env[key.trim()]) {
          process.env[key.trim()] = rest.join('=').trim();
        }
      });
  } catch { /* .env optional */ }
}

const required = (key) => {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required environment variable: ${key}`);
  return value;
};

const optionalInt = (key, fallback) =>
  parseInt(process.env[key] || String(fallback), 10);

// Required value that must be exactly `bytes` random bytes written as hex
const requiredHex = (key, bytes) => {
  const value = required(key);
  if (!new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`).test(value)) {
    throw new Error(`${key} must be ${bytes * 2} hex characters (${bytes} bytes).`);
  }
  return value;
};

const refreshCookieSameSite = process.env.REFRESH_COOKIE_SAME_SITE || 'none';
if (!['none', 'lax', 'strict'].includes(refreshCookieSameSite)) throw new Error('Invalid REFRESH_COOKIE_SAME_SITE');

module.exports = {
  REFRESH_COOKIE_SAME_SITE: refreshCookieSameSite,
  NODE_ENV:               process.env.NODE_ENV || 'development',
  PORT:                   optionalInt('PORT', 3001),
  IS_PROD:                process.env.NODE_ENV === 'production',

  // Database
  DB_HOST:                required('DB_HOST'),
  DB_PORT:                optionalInt('DB_PORT', 5432),
  DB_NAME:                required('DB_NAME'),
  DB_USER:                required('DB_USER'),
  DB_PASSWORD:            required('DB_PASSWORD'),
  DB_POOL_MAX:            optionalInt('DB_POOL_MAX', 20),

  // JWT
  JWT_ACCESS_SECRET:      required('JWT_ACCESS_SECRET'),
  JWT_REFRESH_SECRET:     required('JWT_REFRESH_SECRET'),
  JWT_ACCESS_EXPIRES_IN:  process.env.JWT_ACCESS_EXPIRES_IN  || '1h',
  JWT_REFRESH_EXPIRES_IN: process.env.JWT_REFRESH_EXPIRES_IN || '8h',

  // MFA (SMS code + Google Authenticator)
  MFA_SECRET:             requiredHex('MFA_SECRET', 32),          // signs/hashes SMS codes
  MFA_ENCRYPTION_KEY:     requiredHex('MFA_ENCRYPTION_KEY', 32),  // encrypts authenticator secrets at rest

  // Security
  BCRYPT_ROUNDS:          optionalInt('BCRYPT_ROUNDS', 12),
  CORS_ORIGIN:            process.env.CORS_ORIGIN || 'http://localhost:3000',

  // Rate limiting
  RATE_LIMIT_WINDOW_MS:   optionalInt('RATE_LIMIT_WINDOW_MS', 900_000),
  RATE_LIMIT_MAX:         optionalInt('RATE_LIMIT_MAX', 200),
  AUTH_RATE_LIMIT_MAX:    optionalInt('AUTH_RATE_LIMIT_MAX', 10),

  // SMS: free Android-phone gateways, tried in the order of SMS_PROVIDERS
  SMS_PROVIDERS:             process.env.SMS_PROVIDERS || 'httpsms,textbee,smsgate',
  SMS_PROVIDER_COOLDOWN_MIN: optionalInt('SMS_PROVIDER_COOLDOWN_MIN', 30),
  SMS_SEND_IN_DEV:           process.env.SMS_SEND_IN_DEV === 'true',   // dev default: log only
  HTTPSMS_API_KEY:           process.env.HTTPSMS_API_KEY || '',
  HTTPSMS_FROM:              process.env.HTTPSMS_FROM || '',           // the phone's number, +213...
  TEXTBEE_API_KEY:           process.env.TEXTBEE_API_KEY || '',
  TEXTBEE_DEVICE_ID:         process.env.TEXTBEE_DEVICE_ID || '',
  SMSGATE_USERNAME:          process.env.SMSGATE_USERNAME || '',       // shown in the SMS Gateway app
  SMSGATE_PASSWORD:          process.env.SMSGATE_PASSWORD || '',
  SMSGATE_URL:               process.env.SMSGATE_URL || 'https://api.sms-gate.app/3rdparty/v1',

  // Error monitoring (optional — no-op if unset)
  SENTRY_DSN:             process.env.SENTRY_DSN || '',

  // Ooredoo Credentials

  AHLA_PHONE_NUMBER:      process.env.AHLA_PHONE_NUMBER,
  AHLA_PASSWORD:          process.env.AHLA_PASSWORD,
  AHLA_CODE_PIN:          process.env.AHLA_CODE_PIN,
};
