'use strict';

module.exports = (req, env, expiresAt = null) => {
  const secure = env.IS_PROD || req.secure === true || req.protocol === 'https';
  const sameSite = secure ? env.REFRESH_COOKIE_SAME_SITE : 'lax';
  return {
    httpOnly: true,
    secure,
    sameSite,
    // Keep cross-site sessions scoped to the frontend's top-level site (CHIPS).
    ...(secure && sameSite === 'none' ? { partitioned: true } : {}),
    path: '/api/auth',
    ...(expiresAt ? { expires: expiresAt } : {}),
  };
};
