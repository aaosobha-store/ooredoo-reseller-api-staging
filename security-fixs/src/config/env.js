'use strict';

// Load .env in non-production environments without overriding existing env vars
if (process.env.NODE_ENV !== 'production') {
  try {
    require('fs').readFileSync('.env', 'utf8')
      .split(/\r?\n/)
      .filter((line) => line && !line.trim().startsWith('#'))
      .forEach((line) => {
        const [key, ...rest] = line.split('=');
        if (key && rest.length && !process.env[key.trim()]) {
          process.env[key.trim()] = rest.join('=').trim();
        }
      });
  } catch { /* .env optional */ }
}

const WEAK_PLACEHOLDERS = new Set([
  'secret', 'password', 'change_me', 'changeme', '123456', 'default', 'jwt_secret',
]);

const required = (key) => {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required environment variable: ${key}`);
  return value;
};

// Enforce minimum length and reject weak placeholder secrets (HI-02)
const requiredSecret = (key, minLength = 32) => {
  const value = required(key).trim();
  if (value.length < minLength || WEAK_PLACEHOLDERS.has(value.toLowerCase())) {
    throw new Error(`${key} must be a strong secret of at least ${minLength} characters.`);
  }
  return value;
};

const optionalInt = (key, fallback) => {
  const parsed = parseInt(process.env[key] || String(fallback), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

// Required value that must be exactly `bytes` random bytes written as hex
const requiredHex = (key, bytes) => {
  const value = required(key).trim();
  if (!new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`).test(value)) {
    throw new Error(`${key} must be ${bytes * 2} hex characters (${bytes} bytes).`);
  }
  return value;
};

const parseTrustProxy = (raw) => {
  if (!raw || !raw.trim()) return 'loopback, linklocal, uniquelocal';
  const v = raw.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return parseInt(v, 10);
  return v;
};

const validateSmsGateUrl = (raw) => {
  const url = (raw || 'https://api.sms-gate.app/3rdparty/v1').trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('SMSGATE_URL must be a valid URL.');
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !isLocal) {
    throw new Error('SMSGATE_URL must use https:// unless pointing to localhost (HI-05).');
  }
  return url;
};

const nodeEnv = process.env.NODE_ENV || 'development';

module.exports = {
  NODE_ENV:               nodeEnv,
  PORT:                   optionalInt('PORT', 3001),
  IS_PROD:                nodeEnv === 'production',
  IS_DEV:                 nodeEnv === 'development',

  // Reverse proxy trust configuration (CT-04)
  TRUST_PROXY:            parseTrustProxy(process.env.TRUST_PROXY),

  // Database (HI-19)
  DB_HOST:                required('DB_HOST'),
  DB_PORT:                optionalInt('DB_PORT', 5432),
  DB_NAME:                required('DB_NAME'),
  DB_USER:                required('DB_USER'),
  DB_PASSWORD:            required('DB_PASSWORD'),
  DB_POOL_MAX:            optionalInt('DB_POOL_MAX', 20),
  DB_SSL:                 process.env.DB_SSL === 'true',
  DB_SSL_REJECT_UNAUTHORIZED: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',

  // JWT — enforce >= 32 char entropy (HI-02)
  JWT_ACCESS_SECRET:      requiredSecret('JWT_ACCESS_SECRET', 32),
  JWT_REFRESH_SECRET:     requiredSecret('JWT_REFRESH_SECRET', 32),
  JWT_ACCESS_EXPIRES_IN:  process.env.JWT_ACCESS_EXPIRES_IN  || '1h',
  JWT_REFRESH_EXPIRES_IN: process.env.JWT_REFRESH_EXPIRES_IN || '8h',

  // MFA (SMS code + Google Authenticator)
  MFA_SECRET:             requiredHex('MFA_SECRET', 32),          // signs/hashes SMS codes
  MFA_ENCRYPTION_KEY:     requiredHex('MFA_ENCRYPTION_KEY', 32),  // encrypts authenticator secrets at rest

  // Security
  BCRYPT_ROUNDS:          Math.max(optionalInt('BCRYPT_ROUNDS', 12), nodeEnv === 'test' ? 4 : 10),
  CORS_ORIGIN:            process.env.CORS_ORIGIN || 'http://localhost:3000',
  COOKIE_SAMESITE:        ['strict', 'lax', 'none'].includes((process.env.COOKIE_SAMESITE || '').toLowerCase())
    ? process.env.COOKIE_SAMESITE.toLowerCase()
    : 'lax',

  // Rate limiting
  RATE_LIMIT_WINDOW_MS:   optionalInt('RATE_LIMIT_WINDOW_MS', 900_000),
  RATE_LIMIT_MAX:         optionalInt('RATE_LIMIT_MAX', 200),
  AUTH_RATE_LIMIT_MAX:    optionalInt('AUTH_RATE_LIMIT_MAX', 10),

  // SMS gateways — plaintext OTP logging disabled everywhere unless explicitly opted in during local dev (HI-05)
  SMS_PROVIDERS:             process.env.SMS_PROVIDERS || 'httpsms,textbee,smsgate',
  SMS_PROVIDER_COOLDOWN_MIN: optionalInt('SMS_PROVIDER_COOLDOWN_MIN', 30),
  SMS_SEND_IN_DEV:           process.env.SMS_SEND_IN_DEV === 'true',
  SMS_LOG_OTP_IN_DEV:        nodeEnv === 'development' && process.env.SMS_LOG_OTP_IN_DEV === 'true',
  HTTPSMS_API_KEY:           process.env.HTTPSMS_API_KEY || '',
  HTTPSMS_FROM:              process.env.HTTPSMS_FROM || '',
  TEXTBEE_API_KEY:           process.env.TEXTBEE_API_KEY || '',
  TEXTBEE_DEVICE_ID:         process.env.TEXTBEE_DEVICE_ID || '',
  SMSGATE_USERNAME:          process.env.SMSGATE_USERNAME || '',
  SMSGATE_PASSWORD:          process.env.SMSGATE_PASSWORD || '',
  SMSGATE_URL:               validateSmsGateUrl(process.env.SMSGATE_URL),

  // Error monitoring (optional — no-op if unset)
  SENTRY_DSN:             process.env.SENTRY_DSN || '',

  // Ooredoo Credentials (kept strictly server-side — CT-02)
  AHLA_PHONE_NUMBER:      process.env.AHLA_PHONE_NUMBER || '',
  AHLA_PASSWORD:          process.env.AHLA_PASSWORD || '',
  AHLA_CODE_PIN:          process.env.AHLA_CODE_PIN || '',
};
