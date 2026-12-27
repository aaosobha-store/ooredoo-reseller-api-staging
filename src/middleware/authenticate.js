'use strict';

const db                    = require('../config/db');
const { verifyAccessToken } = require('../utils/jwt');
const AppError              = require('../utils/AppError');

/**
 * Verifies the Authorization: Bearer <token> header AND confirms the user is still
 * active with a non-revoked session in PostgreSQL so deactivation, password changes,
 * and logouts take effect immediately rather than waiting up to 1 hour.
 *
 * On success, attaches the normalised payload as `req.user`:
 *   { id, username, role, storeId }
 */
const authenticate = async (req, res, next) => {
  const header = req.headers.authorization;

  if (!header || !header.startsWith('Bearer ')) {
    return next(
      AppError.unauthorized('No access token provided.', 'TOKEN_MISSING')
    );
  }

  const token = header.slice(7).trim();

  let decoded;
  try {
    decoded = verifyAccessToken(token);
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return next(AppError.unauthorized('Access token has expired.', 'TOKEN_EXPIRED'));
    }
    return next(AppError.unauthorized('Access token is invalid.', 'TOKEN_INVALID'));
  }

  try {
    const { rows } = await db.query(
      `SELECT u.id, u.username, u.role, u.store_id, u.is_active,
              EXISTS (
                SELECT 1 FROM refresh_tokens rt
                 WHERE rt.user_id = u.id
                   AND rt.is_revoked = FALSE
                   AND rt.expires_at > NOW()
              ) AS has_active_session
         FROM users u
        WHERE u.id = $1
        LIMIT 1`,
      [decoded.sub]
    );

    const user = rows[0];
    if (!user || !user.is_active) {
      return next(AppError.forbidden('Account is deactivated. Contact admin.', 'ACCOUNT_DISABLED'));
    }

    if (!user.has_active_session) {
      return next(AppError.unauthorized('Session has been revoked. Please log in again.', 'SESSION_REVOKED'));
    }

    // Attach a normalised user object — controllers rely on this shape.
    req.user = {
      id:       user.id,
      username: user.username,
      role:     user.role,
      storeId:  user.store_id ?? null,
    };

    // Convenience: client IP for audit logs (if not already attached globally)
    if (!req.clientIp) req.clientIp = req.ip || req.socket?.remoteAddress || null;
    return db.asUser(req.user, next);
  } catch (dbErr) {
    return next(dbErr);
  }
};

module.exports = { authenticate };
