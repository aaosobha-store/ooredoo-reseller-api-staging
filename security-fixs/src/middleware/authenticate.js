'use strict';

const db                    = require('../config/db');
const { verifyAccessToken } = require('../utils/jwt');
const { sanitizeIp }        = require('../utils/audit');
const AppError              = require('../utils/AppError');

const authenticate = async (req, _res, next) => {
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
      `SELECT u.id, u.username, u.full_name, u.role, u.store_id, u.is_active,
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

    req.user = {
      id:        user.id,
      username:  user.username,
      full_name: user.full_name,
      fullName:  user.full_name,
      role:      user.role,
      storeId:   user.store_id ?? null,
    };

    // Derive clientIp strictly from Express's proxy-evaluated req.ip (CT-04)
    if (req.clientIp === undefined) {
      req.clientIp = sanitizeIp(req.ip || req.socket?.remoteAddress || null);
    }

    return next();
  } catch (dbErr) {
    return next(dbErr);
  }
};

module.exports = { authenticate };
