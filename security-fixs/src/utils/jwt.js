'use strict';

const jwt    = require('jsonwebtoken');
const crypto = require('crypto');
const env    = require('../config/env');

// ─── Access token (short-lived, algorithm-pinned HS256 — HI-02) ──────────────

const signAccessToken = (user) =>
  jwt.sign(
    {
      sub:      user.id,
      username: user.username,
      role:     user.role,
      storeId:  user.store_id ?? user.storeId ?? null,
    },
    env.JWT_ACCESS_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: env.JWT_ACCESS_EXPIRES_IN,
      issuer:    'ooredoo-reseller',
      audience:  'ooredoo-reseller-client',
    }
  );

const verifyAccessToken = (token) =>
  jwt.verify(token, env.JWT_ACCESS_SECRET, {
    algorithms: ['HS256'],
    issuer:     'ooredoo-reseller',
    audience:   'ooredoo-reseller-client',
  });

// ─── Refresh token (keyed HMAC-SHA-256 with JWT_REFRESH_SECRET — HI-02) ──────

const generateRefreshToken = () => crypto.randomBytes(48).toString('hex');

const hashRefreshToken = (rawToken) =>
  crypto
    .createHmac('sha256', env.JWT_REFRESH_SECRET)
    .update(String(rawToken))
    .digest('hex');

const refreshTokenExpiresAt = () => {
  const str   = env.JWT_REFRESH_EXPIRES_IN;
  const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const match = str.match(/^(\d+)([smhd])$/);
  if (!match) throw new Error(`Cannot parse JWT_REFRESH_EXPIRES_IN: "${str}"`);
  const ms = parseInt(match[1], 10) * units[match[2]];
  return new Date(Date.now() + ms);
};

module.exports = {
  signAccessToken,
  verifyAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  refreshTokenExpiresAt,
};
