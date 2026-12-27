'use strict';

const db       = require('../config/db');
const env      = require('../config/env');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
const {
  signAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  refreshTokenExpiresAt,
} = require('../utils/jwt');
const {
  maskPhone, generateChallengeToken, hashToken,
  generateSmsCode, hashSmsCode, safeEqualHex,
  encryptSecret, decryptSecret,
  generateTotpSecret, totpKeyUri, checkTotp,
} = require('../utils/mfa');
const {
  validatePasswordPolicy,
  hashPassword,
  verifyPassword,
} = require('../utils/password');
const { sendSms } = require('../services/sms');
const { audit, sanitizeIp } = require('../utils/audit');
const { requireFields } = require('../utils/validators');

// ─── MFA settings ────────────────────────────────────────────────────────────

const CHALLENGE_TTL_MIN        = 10;
const SMS_TTL_MIN              = 5;
const SMS_RESEND_COOLDOWN_SEC  = 60;
const SMS_MAX_SENDS            = 4;
const MAX_ATTEMPTS             = 5;
const MAX_CHALLENGES_PER_15MIN = 6;

const mfaError = (message, code) => AppError.badRequest(message, code);
const tooMany  = (message, code) => AppError.tooManyRequests(message, code);

// ─── Cookie & CSRF Helpers (HI-03) ───────────────────────────────────────────

const REFRESH_COOKIE_NAME = 'refreshToken';

const allowedCookieOrigins = new Set(
  [
    ...(env.IS_DEV ? ['http://localhost:5173', 'http://localhost:5174'] : []),
    ...(env.CORS_ORIGIN || '').split(',').map((o) => o.trim()),
  ].filter(Boolean)
);

const readCookie = (req, name) => {
  const raw = req.headers && req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
};

/**
 * Guard cookie-authenticated endpoints (/refresh, /logout) against cross-site requests (HI-03).
 */
const assertSafeCookieRequest = (req) => {
  const origin      = req.headers.origin;
  const secFetchSite = req.headers['sec-fetch-site'];
  const customHdr   = req.headers['x-requested-with'];

  if (secFetchSite && secFetchSite === 'cross-site' && !allowedCookieOrigins.has(origin || '')) {
    throw AppError.forbidden('Cross-site cookie request blocked.', 'CSRF_BLOCKED');
  }
  if (origin && !allowedCookieOrigins.has(origin)) {
    throw AppError.forbidden('Untrusted Origin header.', 'CSRF_BLOCKED');
  }
  // When SameSite=None is explicitly configured, require either a verified Origin or X-Requested-With
  if (env.COOKIE_SAMESITE === 'none' && !origin && !customHdr) {
    throw AppError.forbidden('Missing Origin or X-Requested-With header.', 'CSRF_BLOCKED');
  }
};

const refreshCookieOptions = (req, expiresAt = null) => {
  const isHttps =
    env.IS_PROD ||
    req.secure === true ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  // Default to 'lax' rather than 'none' unless explicitly configured (HI-03)
  const sameSite = env.COOKIE_SAMESITE === 'none' && isHttps ? 'none' : env.COOKIE_SAMESITE === 'strict' ? 'strict' : 'lax';
  return {
    httpOnly: true,
    secure:   isHttps,
    sameSite,
    path:     '/api/auth',
    ...(expiresAt ? { expires: expiresAt } : {}),
  };
};

const setRefreshCookie = (req, res, rawToken, expiresAt) => {
  res.cookie(REFRESH_COOKIE_NAME, rawToken, refreshCookieOptions(req, expiresAt));
};

const clearRefreshCookie = (req, res) => {
  res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions(req));
};

const shapeUser = (u) => ({
  id:         u.id,
  username:   u.username,
  fullName:   u.full_name,
  full_name:  u.full_name,
  role:       u.role,
  storeId:    u.store_id ?? null,
  store_id:   u.store_id ?? null,
  ...(u.store_name !== undefined ? { storeName: u.store_name, store_name: u.store_name } : {}),
});

const issueSession = async (user, req, res) => {
  const accessToken = signAccessToken(user);
  const rawRefresh  = generateRefreshToken();
  const expiresAt   = refreshTokenExpiresAt();
  const safeIp      = sanitizeIp(req.clientIp);

  await db.withTransaction(async (client) => {
    await client.query(
      `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW()
       WHERE user_id = $1 AND is_revoked = FALSE`,
      [user.id]
    );
    await client.query(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, ip_address)
       VALUES ($1, $2, $3, $4::inet)`,
      [user.id, hashRefreshToken(rawRefresh), expiresAt, safeIp]
    );
  });

  if (res) setRefreshCookie(req, res, rawRefresh, expiresAt);

  return {
    accessToken,
    expiresIn: env.JWT_ACCESS_EXPIRES_IN,
    user:      shapeUser(user),
  };
};

const assertChallengeRateLimit = async (userId) => {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM auth_challenges
     WHERE user_id = $1 AND created_at > NOW() - INTERVAL '15 minutes'`,
    [userId]
  );
  if (rows[0].n >= MAX_CHALLENGES_PER_15MIN) {
    throw tooMany('Too many verification attempts. Try again in a few minutes.', 'RATE_LIMITED');
  }
};

const sendChallengeSms = async (challengeId, phone) => {
  const code = generateSmsCode();
  const { rowCount } = await db.query(
    `UPDATE auth_challenges
     SET sms_code_hash  = $2,
         sms_expires_at = NOW() + make_interval(mins => $3),
         sms_sent_at    = NOW(),
         sms_send_count = sms_send_count + 1,
         sms_attempts   = 0
     WHERE id = $1 AND stage = 'sms' AND consumed_at IS NULL
       AND (sms_sent_at IS NULL OR sms_sent_at < NOW() - make_interval(secs => $4))
       AND sms_send_count < $5`,
    [challengeId, hashSmsCode(challengeId, code), SMS_TTL_MIN, SMS_RESEND_COOLDOWN_SEC, SMS_MAX_SENDS]
  );
  if (!rowCount) return false;

  try {
    await sendSms(phone, `Ooredoo POS verification code: ${code}. Valid for ${SMS_TTL_MIN} minutes.`);
  } catch (smsErr) {
    await db.query(
      `UPDATE auth_challenges
          SET sms_sent_at    = NULL,
              sms_code_hash  = NULL,
              sms_send_count = GREATEST(sms_send_count - 1, 0)
        WHERE id = $1`,
      [challengeId]
    ).catch(() => {});
    throw smsErr;
  }
  return true;
};

const factorsLabel = (ch) => [ch.need_sms && 'SMS', ch.need_totp && 'authenticator'].filter(Boolean).join(' + ');

const prepareTotpStage = (user) => {
  if (user.totp_enabled_at && user.totp_secret_enc) {
    return { stage: 'totp', pendingEnc: null, totpSetup: null };
  }
  const secret = generateTotpSecret();
  return {
    stage: 'totp_enroll',
    pendingEnc: encryptSecret(secret),
    totpSetup: { secret, otpauthUrl: totpKeyUri(user.username, secret) },
  };
};

const createChallenge = async ({ user, purpose, req, needSms, needTotp, newPasswordHash = null }) => {
  await db.query(
    `UPDATE auth_challenges SET consumed_at = NOW()
     WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL`,
    [user.id, purpose]
  );

  let stage = 'sms', pendingEnc = null, totpSetup = null;
  if (!needSms) ({ stage, pendingEnc, totpSetup } = prepareTotpStage(user));

  const token  = generateChallengeToken();
  const safeIp = sanitizeIp(req.clientIp);
  const { rows } = await db.query(
    `INSERT INTO auth_challenges
       (token_hash, user_id, purpose, stage, need_sms, need_totp, pending_totp_enc,
        new_password_hash, ip_address, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::inet, NOW() + make_interval(mins => $10))
     RETURNING id`,
    [hashToken(token), user.id, purpose, stage, needSms, needTotp, pendingEnc,
     newPasswordHash, safeIp, CHALLENGE_TTL_MIN]
  );

  if (needSms) await sendChallengeSms(rows[0].id, user.phone);
  return { token, stage, totpSetup };
};

const finishLogin = async (ch, req, res) => {
  const { rows } = await db.query(
    `SELECT id, username, full_name, role, store_id FROM users WHERE id = $1 AND is_active = TRUE`,
    [ch.user_id]
  );
  if (!rows[0]) throw AppError.forbidden('Account is deactivated. Contact admin.', 'ACCOUNT_DISABLED');
  const user = rows[0];

  const session = await issueSession(user, req, res);
  audit({
    userId:      user.id,
    action:      'LOGIN',
    description: `User "${user.username}" logged in (password + ${factorsLabel(ch)})`,
    ip:          req.clientIp,
  });
  return session;
};

const applyPasswordChange = async (req, res, newHash, challengeId, how) => {
  await db.withTransaction(async (client) => {
    await client.query(
      `UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1`,
      [req.user.id, newHash]
    );
    await client.query(
      `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW()
       WHERE user_id = $1 AND is_revoked = FALSE`,
      [req.user.id]
    );
    if (challengeId) {
      await client.query(`UPDATE auth_challenges SET new_password_hash = NULL WHERE id = $1`, [challengeId]);
    }
  });

  if (res) clearRefreshCookie(req, res);

  audit({
    userId:      req.user.id,
    action:      'UPDATE',
    table:       'users',
    recordId:    req.user.id,
    description: `User "${req.user.username}" changed their own password (${how})`,
    ip:          req.clientIp,
  });
};

const killChallenge = (id) =>
  db.query(`UPDATE auth_challenges SET consumed_at = NOW(), new_password_hash = NULL WHERE id = $1`, [id]);

const loadChallenge = async (rawToken) => {
  const invalid = () =>
    mfaError('Verification session is invalid or expired. Please start again.', 'CHALLENGE_INVALID');

  if (!rawToken || typeof rawToken !== 'string' || rawToken.length > 256) throw invalid();

  const { rows } = await db.query(
    `SELECT c.*, u.username, u.is_active, u.phone,
            u.totp_secret_enc, u.totp_enabled_at
     FROM auth_challenges c
     JOIN users u ON u.id = c.user_id
     WHERE c.token_hash = $1 AND c.consumed_at IS NULL AND c.expires_at > NOW()`,
    [hashToken(rawToken)]
  );
  if (!rows[0]) throw invalid();
  if (!rows[0].is_active) throw AppError.forbidden('Account is deactivated. Contact admin.', 'ACCOUNT_DISABLED');
  return rows[0];
};

const completeTotpStage = async (ch, rawCode) => {
  if (ch.stage === 'sms') {
    throw mfaError('Verify the SMS code first.', 'WRONG_STAGE');
  }

  const { rows: att } = await db.query(
    `UPDATE auth_challenges SET totp_attempts = totp_attempts + 1 WHERE id = $1 RETURNING totp_attempts`,
    [ch.id]
  );
  if (att[0].totp_attempts > MAX_ATTEMPTS) {
    await killChallenge(ch.id);
    throw mfaError('Too many wrong codes. Please start again.', 'CHALLENGE_LOCKED');
  }

  const enrolling = ch.stage === 'totp_enroll';
  const secret    = decryptSecret(enrolling ? ch.pending_totp_enc : ch.totp_secret_enc);
  const step      = checkTotp(String(rawCode || '').trim(), secret);
  if (step === null) {
    throw mfaError('Incorrect authenticator code.', 'TOTP_INVALID');
  }

  if (enrolling) {
    await db.query(
      `UPDATE users
       SET totp_secret_enc = $2, totp_enabled_at = NOW(), totp_last_step = $3
       WHERE id = $1`,
      [ch.user_id, ch.pending_totp_enc, step]
    );
  } else {
    // Coalesce NULL totp_last_step to 0 so NULL never permanently locks out a user (LO-05)
    const { rowCount } = await db.query(
      `UPDATE users SET totp_last_step = $2 WHERE id = $1 AND COALESCE(totp_last_step, 0) < $2`,
      [ch.user_id, step]
    );
    if (!rowCount) {
      throw mfaError('This code was already used. Wait for the next one.', 'TOTP_REPLAY');
    }
  }

  const { rowCount: consumed } = await db.query(
    `UPDATE auth_challenges SET consumed_at = NOW(), pending_totp_enc = NULL
     WHERE id = $1 AND consumed_at IS NULL`,
    [ch.id]
  );
  if (!consumed) {
    throw mfaError('Verification session is invalid or expired. Please start again.', 'CHALLENGE_INVALID');
  }
};

// ─── POST /api/auth/login (HI-01: valid 60-char dummy hash + off-event-loop bcrypt + strict string check) ───

const login = asyncHandler(async (req, res) => {
  requireFields(req.body, ['username', 'password']);
  const { username, password } = req.body;

  if (typeof username !== 'string' || typeof password !== 'string' || username.trim().length > 100) {
    throw AppError.unauthorized('Invalid username or password.', 'INVALID_CREDENTIALS');
  }

  const { rows } = await db.query(
    `SELECT id, username, password_hash, full_name, role, store_id, is_active, phone,
            mfa_sms_required, mfa_totp_required, totp_secret_enc, totp_enabled_at
     FROM users WHERE username = $1 LIMIT 1`,
    [username.trim().toLowerCase()]
  );

  const user  = rows[0];
  const match = await verifyPassword(password, user ? user.password_hash : null);

  if (!user || !match) {
    throw AppError.unauthorized('Invalid username or password.', 'INVALID_CREDENTIALS');
  }

  if (!user.is_active) {
    throw AppError.forbidden('Account is deactivated. Contact admin.', 'ACCOUNT_DISABLED');
  }

  const needSms  = user.mfa_sms_required;
  const needTotp = user.mfa_totp_required;

  if (!needSms && !needTotp) {
    const session = await issueSession(user, req, res);
    audit({
      userId:      user.id,
      action:      'LOGIN',
      description: `User "${user.username}" logged in (password only)`,
      ip:          req.clientIp,
    });
    return sendSuccess(res, { mfaRequired: false, ...session });
  }

  if (needSms && !user.phone) {
    throw AppError.forbidden(
      'No phone number is registered for this account. Contact admin.',
      'PHONE_NOT_SET'
    );
  }

  await assertChallengeRateLimit(user.id);

  const { token, stage, totpSetup } = await createChallenge({
    user, purpose: 'login', req, needSms, needTotp,
  });

  sendSuccess(res, {
    mfaRequired:     true,
    challengeToken:  token,
    stage,
    needSms,
    needTotp,
    totpSetup,
    maskedPhone:     needSms ? maskPhone(user.phone) : null,
    smsExpiresInSec: SMS_TTL_MIN * 60,
  });
});

// ─── POST /api/auth/mfa/sms/verify ───────────────────────────────────────────

const verifySms = asyncHandler(async (req, res) => {
  requireFields(req.body, ['challengeToken', 'code']);
  const ch = await loadChallenge(req.body.challengeToken);

  if (ch.stage !== 'sms') {
    throw mfaError('SMS step already completed.', 'WRONG_STAGE');
  }
  if (!ch.sms_code_hash || new Date(ch.sms_expires_at) < new Date()) {
    throw mfaError('The SMS code has expired. Request a new one.', 'SMS_EXPIRED');
  }

  const { rows: att } = await db.query(
    `UPDATE auth_challenges SET sms_attempts = sms_attempts + 1 WHERE id = $1 RETURNING sms_attempts`,
    [ch.id]
  );
  if (att[0].sms_attempts > MAX_ATTEMPTS) {
    await killChallenge(ch.id);
    throw mfaError('Too many wrong codes. Please start again.', 'CHALLENGE_LOCKED');
  }

  const code = String(req.body.code).trim();
  if (!/^\d{6}$/.test(code) || !safeEqualHex(ch.sms_code_hash, hashSmsCode(ch.id, code))) {
    throw mfaError('Incorrect SMS code.', 'SMS_INVALID');
  }

  if (!ch.need_totp) {
    const isLogin = ch.purpose === 'login';
    const { rowCount: moved } = await db.query(
      `UPDATE auth_challenges
       SET stage = 'ready', sms_code_hash = NULL,
           consumed_at = CASE WHEN $2 THEN NOW() ELSE NULL END
       WHERE id = $1 AND stage = 'sms' AND consumed_at IS NULL`,
      [ch.id, isLogin]
    );
    if (!moved) throw mfaError('SMS step already completed.', 'WRONG_STAGE');

    if (isLogin) {
      const session = await finishLogin(ch, req, res);
      return sendSuccess(res, { stage: 'done', session });
    }
    return sendSuccess(res, { stage: 'ready', totpSetup: null });
  }

  let nextStage  = 'totp';
  let pendingEnc = null;
  let totpSetup  = null;

  if (!ch.totp_enabled_at || !ch.totp_secret_enc) {
    const secret = generateTotpSecret();
    nextStage  = 'totp_enroll';
    pendingEnc = encryptSecret(secret);
    totpSetup  = { secret, otpauthUrl: totpKeyUri(ch.username, secret) };
  }

  const { rowCount } = await db.query(
    `UPDATE auth_challenges
     SET stage = $2, sms_code_hash = NULL, pending_totp_enc = $3
     WHERE id = $1 AND stage = 'sms' AND consumed_at IS NULL`,
    [ch.id, nextStage, pendingEnc]
  );
  if (!rowCount) throw mfaError('SMS step already completed.', 'WRONG_STAGE');

  sendSuccess(res, { stage: nextStage, totpSetup });
});

// ─── POST /api/auth/mfa/sms/resend ───────────────────────────────────────────

const resendSms = asyncHandler(async (req, res) => {
  requireFields(req.body, ['challengeToken']);
  const ch = await loadChallenge(req.body.challengeToken);

  if (ch.stage !== 'sms') {
    throw mfaError('SMS step already completed.', 'WRONG_STAGE');
  }

  const sent = await sendChallengeSms(ch.id, ch.phone);
  if (!sent) {
    throw tooMany(
      'Please wait a minute before requesting another code, or start again if you reached the limit.',
      'SMS_RESEND_BLOCKED'
    );
  }
  sendSuccess(res, null, 200, 'A new code has been sent.');
});

// ─── POST /api/auth/mfa/totp/verify ──────────────────────────────────────────

const verifyTotp = asyncHandler(async (req, res) => {
  requireFields(req.body, ['challengeToken', 'code']);
  const ch = await loadChallenge(req.body.challengeToken);

  if (ch.purpose !== 'login') {
    throw mfaError('Invalid verification session.', 'WRONG_PURPOSE');
  }

  await completeTotpStage(ch, req.body.code);
  sendSuccess(res, await finishLogin(ch, req, res));
});

// ─── POST /api/auth/refresh (with CSRF check & sanitized IP — HI-03, CT-04) ──

const refresh = asyncHandler(async (req, res) => {
  const cookieToken = readCookie(req, REFRESH_COOKIE_NAME);
  if (cookieToken) assertSafeCookieRequest(req);

  const refreshToken = cookieToken || (req.body && typeof req.body.refreshToken === 'string' ? req.body.refreshToken : null);
  if (!refreshToken || refreshToken.length > 256) {
    throw AppError.unauthorized('No refresh token provided.', 'TOKEN_MISSING');
  }

  const tokenHash = hashRefreshToken(refreshToken);

  const { rows } = await db.query(
    `SELECT rt.id, rt.user_id, rt.expires_at, rt.is_revoked,
            u.username, u.full_name, u.role, u.store_id, u.is_active
     FROM refresh_tokens rt
     JOIN users u ON u.id = rt.user_id
     WHERE rt.token_hash = $1 LIMIT 1`,
    [tokenHash]
  );

  const record = rows[0];

  if (!record) {
    clearRefreshCookie(req, res);
    throw AppError.unauthorized('Invalid refresh token.', 'TOKEN_INVALID');
  }

  if (record.is_revoked) {
    clearRefreshCookie(req, res);
    await db.query(
      `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW()
       WHERE user_id = $1`,
      [record.user_id]
    );
    audit({
      userId:      record.user_id,
      action:      'LOGIN',
      description: 'Refresh token reuse detected — all sessions revoked',
      ip:          req.clientIp,
    });
    throw AppError.unauthorized('Token reuse detected. Please log in again.', 'TOKEN_REUSE');
  }

  if (new Date(record.expires_at) < new Date()) {
    clearRefreshCookie(req, res);
    throw AppError.unauthorized('Refresh token has expired. Please log in again.', 'TOKEN_EXPIRED');
  }

  if (!record.is_active) {
    clearRefreshCookie(req, res);
    throw AppError.forbidden('Account is deactivated.', 'ACCOUNT_DISABLED');
  }

  const newAccessToken = signAccessToken({
    id:       record.user_id,
    username: record.username,
    role:     record.role,
    store_id: record.store_id,
  });
  const newRawRefresh  = generateRefreshToken();
  const newRefreshHash = hashRefreshToken(newRawRefresh);
  const newExpiresAt   = refreshTokenExpiresAt();
  const safeIp         = sanitizeIp(req.clientIp);

  await db.withTransaction(async (client) => {
    await client.query(
      `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW()
       WHERE id = $1`,
      [record.id]
    );
    await client.query(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, ip_address)
       VALUES ($1, $2, $3, $4::inet)`,
      [record.user_id, newRefreshHash, newExpiresAt, safeIp]
    );
  });

  setRefreshCookie(req, res, newRawRefresh, newExpiresAt);

  sendSuccess(res, {
    accessToken: newAccessToken,
    expiresIn:   env.JWT_ACCESS_EXPIRES_IN,
    user: shapeUser({
      id:        record.user_id,
      username:  record.username,
      full_name: record.full_name,
      role:      record.role,
      store_id:  record.store_id,
    }),
  });
});

// ─── POST /api/auth/logout ───────────────────────────────────────────────────

const logout = asyncHandler(async (req, res) => {
  const cookieToken = readCookie(req, REFRESH_COOKIE_NAME);
  if (cookieToken) assertSafeCookieRequest(req);

  const refreshToken = cookieToken || (req.body && typeof req.body.refreshToken === 'string' ? req.body.refreshToken : null);

  if (refreshToken && refreshToken.length <= 256) {
    const tokenHash = hashRefreshToken(refreshToken);
    await db.query(
      `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW()
       WHERE token_hash = $1`,
      [tokenHash]
    );
  }

  await db.query(
    `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW()
     WHERE user_id = $1 AND is_revoked = FALSE`,
    [req.user.id]
  );

  clearRefreshCookie(req, res);

  audit({
    userId:      req.user.id,
    action:      'LOGOUT',
    description: `User "${req.user.username}" logged out`,
    ip:          req.clientIp,
  });

  sendSuccess(res, null, 200, 'Logged out successfully.');
});

// ─── GET /api/auth/me ────────────────────────────────────────────────────────

const me = asyncHandler(async (req, res) => {
  const { rows } = await db.query(
    `SELECT u.id, u.username, u.full_name, u.role, u.store_id,
            s.name AS store_name
     FROM users u
     LEFT JOIN stores s ON s.id = u.store_id
     WHERE u.id = $1 AND u.is_active = TRUE`,
    [req.user.id]
  );
  if (!rows[0]) throw AppError.notFound('User not found.');
  sendSuccess(res, shapeUser(rows[0]));
});

// ─── POST /api/auth/password/change/start ────────────────────────────────────

const startPasswordChange = asyncHandler(async (req, res) => {
  requireFields(req.body, ['currentPassword', 'newPassword']);
  const { currentPassword, newPassword } = req.body;

  if (typeof currentPassword !== 'string') {
    throw AppError.badRequest('Invalid password format.', 'VALIDATION_ERROR');
  }
  validatePasswordPolicy(newPassword, 'newPassword');
  if (newPassword === currentPassword) {
    throw AppError.badRequest('New password must be different from the current one.', 'VALIDATION_ERROR');
  }

  const { rows } = await db.query(
    `SELECT id, username, password_hash, phone, is_active,
            mfa_sms_required, mfa_totp_required, totp_secret_enc, totp_enabled_at
     FROM users WHERE id = $1`,
    [req.user.id]
  );
  const user = rows[0];
  if (!user || !user.is_active) throw AppError.forbidden('Account is deactivated.', 'ACCOUNT_DISABLED');

  const ok = await verifyPassword(currentPassword, user.password_hash);
  if (!ok) throw AppError.badRequest('Current password is incorrect.', 'WRONG_CURRENT_PASSWORD');

  const needSms  = user.mfa_sms_required;
  const needTotp = user.mfa_totp_required;

  if (needSms && !user.phone) {
    throw AppError.forbidden('No phone number is registered for this account. Contact admin.', 'PHONE_NOT_SET');
  }

  const newPasswordHash = await hashPassword(newPassword);

  if (!needSms && !needTotp) {
    await applyPasswordChange(req, res, newPasswordHash, null, 'current password only');
    return sendSuccess(res, { done: true }, 200, 'Password changed. Please log in again.');
  }

  await assertChallengeRateLimit(user.id);

  const { token, stage, totpSetup } = await createChallenge({
    user, purpose: 'password_change', req, needSms, needTotp, newPasswordHash,
  });

  sendSuccess(res, {
    done:            false,
    challengeToken:  token,
    stage,
    needSms,
    needTotp,
    totpSetup,
    maskedPhone:     needSms ? maskPhone(user.phone) : null,
    smsExpiresInSec: SMS_TTL_MIN * 60,
  });
});

// ─── POST /api/auth/password/change/confirm ──────────────────────────────────

const confirmPasswordChange = asyncHandler(async (req, res) => {
  requireFields(req.body, ['challengeToken']);
  const ch = await loadChallenge(req.body.challengeToken);

  if (ch.purpose !== 'password_change' || String(ch.user_id) !== String(req.user.id)) {
    throw mfaError('Invalid verification session.', 'WRONG_PURPOSE');
  }
  if (!ch.new_password_hash) {
    throw mfaError('Verification session is invalid or expired. Please start again.', 'CHALLENGE_INVALID');
  }

  const newHash = ch.new_password_hash;

  if (ch.stage === 'ready') {
    const { rowCount } = await db.query(
      `UPDATE auth_challenges SET consumed_at = NOW()
       WHERE id = $1 AND stage = 'ready' AND consumed_at IS NULL`,
      [ch.id]
    );
    if (!rowCount) {
      throw mfaError('Verification session is invalid or expired. Please start again.', 'CHALLENGE_INVALID');
    }
  } else {
    if (!req.body.code) throw mfaError('Authenticator code is required.', 'VALIDATION_ERROR');
    await completeTotpStage(ch, req.body.code);
  }

  await applyPasswordChange(req, res, newHash, ch.id, `${factorsLabel(ch)} verified`);
  sendSuccess(res, null, 200, 'Password changed. Please log in again.');
});

module.exports = {
  login, verifySms, resendSms, verifyTotp,
  refresh, logout, me,
  startPasswordChange, confirmPasswordChange,
};
