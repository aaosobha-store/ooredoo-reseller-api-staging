'use strict';

const db                    = require('../config/db');
const { verifyAccessToken } = require('../utils/jwt');
const AppError              = require('../utils/AppError');
const { checkStoreRoute } = require('./storeScope');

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
      `SELECT u.id, u.username, u.store_id, u.is_active, u.is_superuser, u.membership_version,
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

    if (!user.has_active_session || decoded.membershipVersion !== user.membership_version) {
      return next(AppError.unauthorized('Session has been revoked. Please log in again.', 'SESSION_REVOKED'));
    }

    const rawStore = req.get('X-Store-Id');
    if (rawStore !== undefined && (!/^[1-9]\d{0,9}$/.test(rawStore) || Number(rawStore) > 2147483647)) {
      return next(AppError.badRequest('Invalid store selection.', 'INVALID_STORE'));
    }
    const memberships = (await db.query(
      `SELECT s.id, s.name, m.role FROM stores s
         LEFT JOIN user_store_memberships m ON m.store_id=s.id AND m.user_id=$1
        WHERE s.is_active AND ($2 OR m.user_id IS NOT NULL)
        ORDER BY (s.id = $3) DESC NULLS LAST, s.id`,
      [user.id, user.is_superuser, user.store_id]
    )).rows;
    const openShift = !user.is_superuser && memberships.some(store => store.role === 'cashier')
      ? (await db.withRLS(user.id, 'cashier', client => client.query(
        "SELECT store_id FROM cashier_sessions WHERE cashier_id=$1 AND status='open'", [user.id]
      ))).rows[0]
      : null;
    const selected = rawStore === undefined
      ? (user.is_superuser ? null : (memberships.find(store => store.id === openShift?.store_id) ?? memberships[0]))
      : memberships.find(store => store.id === Number(rawStore));
    if (rawStore !== undefined && !selected) {
      return next(AppError.forbidden('Store access denied.', 'STORE_ACCESS_DENIED'));
    }
    if (rawStore !== undefined && openShift && openShift.store_id !== selected.id) {
      return next(AppError.conflict('Close the open register before switching stores.', 'OPEN_REGISTER_OTHER_STORE'));
    }

    req.user = {
      id:       user.id,
      username: user.username,
      role:     user.is_superuser ? 'admin' : (selected?.role ?? null),
      storeId:  selected?.id ?? null,
      isSuperuser: user.is_superuser,
      memberships,
    };

    checkStoreRoute(req);

    // Convenience: client IP for audit logs (if not already attached globally)
    if (!req.clientIp) req.clientIp = req.ip || req.socket?.remoteAddress || null;
    return db.asUser(req.user, next);
  } catch (dbErr) {
    return next(dbErr);
  }
};

module.exports = { authenticate };
