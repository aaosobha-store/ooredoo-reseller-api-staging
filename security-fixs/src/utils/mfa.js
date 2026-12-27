'use strict';

const crypto = require('crypto');
const { authenticator } = require('otplib'); // npm i otplib@12
const env    = require('../config/env');
const AppError = require('./AppError');

// Accept the previous / next 30s code too (clock drift between phone and server)
authenticator.options = { window: 1 };

const TOTP_ISSUER = 'Ooredoo POS';

// ─── Phone ───────────────────────────────────────────────────────────────────

/** Normalise Algerian mobile numbers to +213XXXXXXXXX (05/06/07 prefixes). */
const normalizePhone = (raw) => {
  let p = String(raw || '').replace(/[\s\-().]/g, '');
  if (p.startsWith('00'))       p = '+' + p.slice(2);
  else if (p.startsWith('0'))   p = '+213' + p.slice(1);
  else if (p.startsWith('213')) p = '+' + p;
  if (!/^\+213[567]\d{8}$/.test(p)) {
    throw AppError.badRequest('Invalid phone number.', 'VALIDATION_ERROR');
  }
  return p;
};

/** +213555123456 -> +213*******56 */
const maskPhone = (p) => (p ? `${p.slice(0, 4)}${'*'.repeat(Math.max(p.length - 6, 0))}${p.slice(-2)}` : '');

// ─── Challenge token (secret that ties the browser to a login-in-progress) ───

const generateChallengeToken = () => crypto.randomBytes(32).toString('hex');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

// ─── SMS code ────────────────────────────────────────────────────────────────

const generateSmsCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

// HMAC rather than plain SHA: a 6-digit code is trivially brute-forced if the table leaks.
const hashSmsCode = (challengeId, code) =>
  crypto.createHmac('sha256', env.MFA_SECRET).update(`${challengeId}:${code}`).digest('hex');

const safeEqualHex = (a, b) => {
  const x = Buffer.from(String(a), 'hex');
  const y = Buffer.from(String(b), 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ─── TOTP secret encryption at rest (AES-256-GCM) ────────────────────────────
// MFA_ENCRYPTION_KEY = 64 hex chars (32 bytes):  openssl rand -hex 32

const encKey = () => {
  const key = Buffer.from(env.MFA_ENCRYPTION_KEY || '', 'hex');
  if (key.length !== 32) throw new Error('MFA_ENCRYPTION_KEY must be 64 hex characters (32 bytes).');
  return key;
};

const encryptSecret = (plain) => {
  const iv     = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const ct     = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
};

const decryptSecret = (blob) => {
  const raw      = Buffer.from(blob, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
};

// ─── TOTP (Google Authenticator compatible) ──────────────────────────────────

const generateTotpSecret = () => authenticator.generateSecret();

const totpKeyUri = (username, secret) => authenticator.keyuri(username, TOTP_ISSUER, secret);

/**
 * @returns {number|null} the 30-second time step the code belongs to, or null if invalid.
 * The caller must store the step and reject any code whose step is <= the last used one.
 */
const checkTotp = (code, secret) => {
  if (!/^\d{6}$/.test(String(code))) return null;
  const delta = authenticator.checkDelta(String(code), secret);
  if (delta === null || delta === undefined) return null;
  return Math.floor(Date.now() / 30_000) + delta;
};

module.exports = {
  normalizePhone, maskPhone,
  generateChallengeToken, hashToken,
  generateSmsCode, hashSmsCode, safeEqualHex,
  encryptSecret, decryptSecret,
  generateTotpSecret, totpKeyUri, checkTotp,
};
