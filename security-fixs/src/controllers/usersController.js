'use strict';

const db       = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit, auditWithin } = require('../utils/audit');
const { normalizePhone } = require('../utils/mfa');
const { validatePasswordPolicy, hashPassword } = require('../utils/password');
const {
  requireFields, parseId, parseString, parsePagination, sanitizeFormulaText,
} = require('../utils/validators');

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const mapUniqueViolation = (err) => {
  if (err.code === '23505') {
    const field = /phone/.test(`${err.constraint || ''} ${err.detail || ''}`) ? 'phone number' : 'username';
    throw AppError.conflict(`This ${field} is already in use.`, 'DUPLICATE_VALUE');
  }
  throw err;
};

// ─── GET /api/users (MD-15: removed runtime DDL) ─────────────────────────────

const listUsers = asyncHandler(async (req, res) => {
  const { limit, offset } = parsePagination(req.query);

  let sql, params;

  if (req.user.role === 'admin') {
    sql = `
      SELECT u.id, u.username, u.full_name, u.role, u.is_active,
             u.store_id, s.name AS store_name, u.created_at,
             u.phone, (u.totp_enabled_at IS NOT NULL) AS totp_enrolled,
             u.mfa_sms_required, u.mfa_totp_required,
             COALESCE(NULLIF(u.work_start_time, ''), '08:00') AS work_start_time,
             COALESCE(NULLIF(u.work_end_time, ''), '15:00') AS work_end_time,
             COALESCE(u.days_off, '') AS days_off
      FROM users u
      LEFT JOIN stores s ON s.id = u.store_id
      ORDER BY u.role, u.full_name
      LIMIT $1 OFFSET $2`;
    params = [limit, offset];
  } else {
    sql = `
      SELECT u.id, u.username, u.full_name, u.role, u.is_active,
             u.store_id, s.name AS store_name, u.phone,
             COALESCE(NULLIF(u.work_start_time, ''), '08:00') AS work_start_time,
             COALESCE(NULLIF(u.work_end_time, ''), '15:00') AS work_end_time,
             COALESCE(u.days_off, '') AS days_off
      FROM users u
      LEFT JOIN stores s ON s.id = u.store_id
      WHERE u.id = $1`;
    params = [req.user.id];
  }

  const { rows } = await db.query(sql, params);
  sendSuccess(res, rows);
});

// ─── GET /api/users/:id ──────────────────────────────────────────────────────

const getUser = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  if (req.user.role !== 'admin' && req.user.id !== id) {
    throw AppError.forbidden('Access denied.', 'INSUFFICIENT_OWNERSHIP');
  }

  const { rows } = await db.query(
    `SELECT u.id, u.username, u.full_name, u.role, u.is_active,
            u.store_id, s.name AS store_name, u.created_at,
            u.phone, (u.totp_enabled_at IS NOT NULL) AS totp_enrolled,
            u.mfa_sms_required, u.mfa_totp_required,
            COALESCE(NULLIF(u.work_start_time, ''), '08:00') AS work_start_time,
            COALESCE(NULLIF(u.work_end_time, ''), '15:00') AS work_end_time,
            COALESCE(u.days_off, '') AS days_off
     FROM users u
     LEFT JOIN stores s ON s.id = u.store_id
     WHERE u.id = $1`,
    [id]
  );
  if (!rows[0]) throw AppError.notFound('User not found.');
  sendSuccess(res, rows[0]);
});

// ─── POST /api/users (HI-04: enforce password policy & store_id validation) ──

const createUser = asyncHandler(async (req, res) => {
  requireFields(req.body, ['username', 'password', 'full_name', 'role']);
  const { username, password, full_name, role, store_id, phone } = req.body;

  validatePasswordPolicy(password, 'password');

  const safePhone    = String(phone || '').trim() ? normalizePhone(phone) : null;
  const smsRequired  = req.body.mfa_sms_required === true;
  const totpRequired = req.body.mfa_totp_required === true;
  if (smsRequired && !safePhone) {
    throw AppError.badRequest('A phone number is required when SMS verification is on.', 'VALIDATION_ERROR');
  }

  const safeUsername = parseString(username, 'username', 50).toLowerCase();
  const safeFullName = sanitizeFormulaText(parseString(full_name, 'full_name', 100));
  const safeRole     = ['admin', 'cashier'].includes(role) ? role : null;
  if (!safeRole) throw AppError.badRequest('role must be "admin" or "cashier".', 'VALIDATION_ERROR');

  const parsedStoreId = store_id !== undefined && store_id !== null && store_id !== ''
    ? parseId(store_id, 'store_id')
    : null;

  if (safeRole === 'cashier' && !parsedStoreId) {
    throw AppError.badRequest('store_id is required for cashier accounts.', 'VALIDATION_ERROR');
  }

  const workStart = req.body.work_start_time && TIME_RE.test(String(req.body.work_start_time).trim())
    ? String(req.body.work_start_time).trim()
    : '08:00';
  const workEnd = req.body.work_end_time && TIME_RE.test(String(req.body.work_end_time).trim())
    ? String(req.body.work_end_time).trim()
    : '15:00';
  const daysOff = Array.isArray(req.body.days_off)
    ? req.body.days_off.map((x) => String(x).trim()).filter((x) => /^[0-6]$/.test(x)).join(',')
    : String(req.body.days_off || '').split(',').map((x) => x.trim()).filter((x) => /^[0-6]$/.test(x)).join(',');

  if (parsedStoreId) {
    const { rows: storeRows } = await db.query(
      'SELECT id FROM stores WHERE id = $1 AND is_active = TRUE',
      [parsedStoreId]
    );
    if (!storeRows[0]) throw AppError.badRequest('Invalid or inactive store_id.', 'VALIDATION_ERROR');
  }

  const passwordHash = await hashPassword(password);

  const { rows } = await db.query(
    `INSERT INTO users (username, password_hash, full_name, role, store_id, phone,
                        mfa_sms_required, mfa_totp_required, work_start_time, work_end_time, days_off)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id, username, full_name, role, store_id, is_active, phone,
               mfa_sms_required, mfa_totp_required, work_start_time, work_end_time, days_off, created_at`,
    [safeUsername, passwordHash, safeFullName, safeRole, parsedStoreId, safePhone,
     smsRequired, totpRequired, workStart, workEnd, daysOff]
  ).catch(mapUniqueViolation);

  audit({
    userId:    req.user.id,
    action:    'INSERT',
    table:     'users',
    recordId:  rows[0].id,
    newValues: {
      username: safeUsername,
      role: safeRole,
      store_id: parsedStoreId,
      phone: safePhone,
      mfa_sms_required: smsRequired,
      mfa_totp_required: totpRequired,
      work_start_time: workStart,
      work_end_time: workEnd,
    },
    ip:        req.clientIp,
  });

  sendCreated(res, rows[0], 'User created successfully.');
});

// ─── PATCH /api/users/:id (HI-04: revoke sessions on security changes, block self-lockout, validate password/store) ───

const updateUser = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  const { rows: existing } = await db.query('SELECT * FROM users WHERE id = $1', [id]);
  if (!existing[0]) throw AppError.notFound('User not found.');

  const prev = existing[0];
  const updates = Object.create(null);
  let shouldRevokeSessions = false;

  if (req.body.full_name !== undefined) {
    updates.full_name = sanitizeFormulaText(parseString(req.body.full_name, 'full_name', 100));
  }
  if (req.body.username !== undefined) {
    updates.username = parseString(req.body.username, 'username', 50).toLowerCase();
    if (updates.username !== prev.username) shouldRevokeSessions = true;
  }
  if (req.body.is_active !== undefined) {
    const nextActive = Boolean(req.body.is_active);
    if (id === req.user.id && nextActive === false) {
      throw AppError.forbidden('Admins cannot deactivate their own account.', 'SELF_DEACTIVATE');
    }
    updates.is_active = nextActive;
    if (nextActive === false) shouldRevokeSessions = true;
  }
  if (req.body.store_id !== undefined) {
    const nextStoreId = req.body.store_id !== null && req.body.store_id !== ''
      ? parseId(req.body.store_id, 'store_id')
      : null;
    if (prev.role === 'cashier' && !nextStoreId) {
      throw AppError.badRequest('store_id is required for cashier accounts.', 'VALIDATION_ERROR');
    }
    if (nextStoreId) {
      const { rows: storeRows } = await db.query(
        'SELECT id FROM stores WHERE id = $1 AND is_active = TRUE',
        [nextStoreId]
      );
      if (!storeRows[0]) throw AppError.badRequest('Invalid or inactive store_id.', 'VALIDATION_ERROR');
    }
    updates.store_id = nextStoreId;
    if (nextStoreId !== prev.store_id) shouldRevokeSessions = true;
  }
  if (req.body.phone !== undefined) {
    const newPhone = String(req.body.phone || '').trim() ? normalizePhone(req.body.phone) : null;
    if (newPhone !== prev.phone) {
      updates.phone = newPhone;
      updates.phone_verified_at = null;
      shouldRevokeSessions = true;
    }
  }
  if (req.body.work_start_time !== undefined) {
    const ws = String(req.body.work_start_time || '').trim();
    if (!TIME_RE.test(ws)) throw AppError.badRequest('work_start_time must be in HH:MM format.', 'VALIDATION_ERROR');
    updates.work_start_time = ws;
  }
  if (req.body.work_end_time !== undefined && String(req.body.work_end_time || '').trim() !== '') {
    const we = String(req.body.work_end_time || '').trim();
    if (!TIME_RE.test(we)) throw AppError.badRequest('work_end_time must be in HH:MM format.', 'VALIDATION_ERROR');
    updates.work_end_time = we;
  }
  if (req.body.days_off !== undefined) {
    const rawDays = Array.isArray(req.body.days_off) ? req.body.days_off : String(req.body.days_off || '').split(',');
    updates.days_off = [...new Set(rawDays.map((x) => String(x).trim()).filter((x) => /^[0-6]$/.test(x)).map(Number))].sort((a, b) => a - b).join(',');
  }
  if (req.body.password !== undefined && req.body.password !== '') {
    validatePasswordPolicy(req.body.password, 'password');
    updates.password_hash = await hashPassword(req.body.password);
    shouldRevokeSessions = true;
  }

  if (req.body.mfa_sms_required !== undefined) {
    updates.mfa_sms_required = req.body.mfa_sms_required === true;
    if (updates.mfa_sms_required !== prev.mfa_sms_required) shouldRevokeSessions = true;
  }
  if (req.body.mfa_totp_required !== undefined) {
    updates.mfa_totp_required = req.body.mfa_totp_required === true;
    if (updates.mfa_totp_required !== prev.mfa_totp_required) shouldRevokeSessions = true;
  }

  const finalPhone = 'phone' in updates ? updates.phone : prev.phone;
  const finalSms   = 'mfa_sms_required' in updates ? updates.mfa_sms_required : prev.mfa_sms_required;
  if (finalSms && !finalPhone) {
    throw AppError.badRequest('A phone number is required when SMS verification is on.', 'VALIDATION_ERROR');
  }

  const keys = Object.keys(updates);
  if (keys.length === 0) {
    throw AppError.badRequest('No updateable fields provided.', 'VALIDATION_ERROR');
  }

  const setClauses = keys.map((k, i) => `${k} = $${i + 2}`);
  const values     = [id, ...keys.map((k) => updates[k])];

  const updatedRow = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE users SET ${setClauses.join(', ')}, updated_at = NOW()
       WHERE id = $1
       RETURNING id, username, full_name, role, store_id, is_active, phone,
                 mfa_sms_required, mfa_totp_required, work_start_time, work_end_time, days_off, updated_at`,
      values
    ).catch(mapUniqueViolation);

    if (shouldRevokeSessions) {
      await client.query(
        `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW()
         WHERE user_id = $1 AND is_revoked = FALSE`,
        [id]
      );
      await client.query(
        `UPDATE auth_challenges SET consumed_at = NOW(), new_password_hash = NULL
         WHERE user_id = $1 AND consumed_at IS NULL`,
        [id]
      );
    }

    await auditWithin(client, {
      userId:    req.user.id,
      action:    'UPDATE',
      table:     'users',
      recordId:  id,
      oldValues: {
        username: prev.username,
        full_name: prev.full_name,
        is_active: prev.is_active,
        store_id: prev.store_id,
        phone: prev.phone,
        mfa_sms_required: prev.mfa_sms_required,
        mfa_totp_required: prev.mfa_totp_required,
      },
      newValues: Object.fromEntries(keys.filter((k) => k !== 'password_hash').map((k) => [k, updates[k]])),
      ip:        req.clientIp,
    });

    return rows[0];
  });

  sendSuccess(res, updatedRow, 200, 'User updated.');
});

// ─── DELETE /api/users/:id ───────────────────────────────────────────────────

const deleteUser = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  if (id === req.user.id) {
    throw AppError.forbidden('Admins cannot deactivate their own account.', 'SELF_DEACTIVATE');
  }

  const username = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE users SET is_active = FALSE, updated_at = NOW()
       WHERE id = $1 AND is_active = TRUE
       RETURNING id, username`,
      [id]
    );
    if (!rows[0]) throw AppError.notFound('User not found or already deactivated.');

    await client.query(
      `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW()
       WHERE user_id = $1 AND is_revoked = FALSE`,
      [id]
    );
    await client.query(
      `UPDATE auth_challenges SET consumed_at = NOW(), new_password_hash = NULL
       WHERE user_id = $1 AND consumed_at IS NULL`,
      [id]
    );

    await auditWithin(client, {
      userId:    req.user.id,
      action:    'DELETE',
      table:     'users',
      recordId:  id,
      oldValues: { is_active: true },
      newValues: { is_active: false },
      ip:        req.clientIp,
    });

    return rows[0].username;
  });

  sendSuccess(res, null, 200, `User "${username}" deactivated.`);
});

// ─── POST /api/users/:id/restore ─────────────────────────────────────────────

const restoreUser = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  const { rows } = await db.query(
    `UPDATE users SET is_active = TRUE, updated_at = NOW()
     WHERE id = $1 AND is_active = FALSE
     RETURNING id, username, full_name, role, store_id, is_active`,
    [id]
  );
  if (!rows[0]) throw AppError.notFound('User not found or already active.');

  audit({
    userId:    req.user.id,
    action:    'UPDATE',
    table:     'users',
    recordId:  id,
    oldValues: { is_active: false },
    newValues: { is_active: true },
    ip:        req.clientIp,
  });

  sendSuccess(res, rows[0], 200, `User "${rows[0].username}" restored.`);
});

// ─── DELETE /api/users/:id/permanent ─────────────────────────────────────────

const permanentDeleteUser = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  if (id === req.user.id) {
    throw AppError.forbidden('Admins cannot delete their own account.', 'SELF_DELETE');
  }

  const { rows: checkRows } = await db.query(
    `SELECT id, username, is_active FROM users WHERE id = $1`,
    [id]
  );
  if (!checkRows[0]) throw AppError.notFound('User not found.');
  if (checkRows[0].is_active) {
    throw AppError.badRequest(
      'Deactivate the user first, then delete permanently.',
      'MUST_DEACTIVATE_FIRST'
    );
  }

  try {
    await db.query(`DELETE FROM users WHERE id = $1`, [id]);
  } catch (err) {
    if (err.code === '23503') {
      throw AppError.unprocessable(
        'Cannot delete: this user has historical records (sessions, sales, or audit logs). They must remain deactivated.',
        'REFERENCED_ROW'
      );
    }
    throw err;
  }

  audit({
    userId:      req.user.id,
    action:      'DELETE',
    table:       'users',
    recordId:    id,
    description: `Permanently deleted user "${checkRows[0].username}"`,
    ip:          req.clientIp,
  });

  sendSuccess(res, null, 200, `User "${checkRows[0].username}" permanently deleted.`);
});

// ─── POST /api/users/:id/reset-mfa ───────────────────────────────────────────

const resetMfa = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  const username = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE users
       SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = 0, updated_at = NOW()
       WHERE id = $1
       RETURNING id, username`,
      [id]
    );
    if (!rows[0]) throw AppError.notFound('User not found.');

    await client.query(
      `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW()
       WHERE user_id = $1 AND is_revoked = FALSE`,
      [id]
    );
    await client.query(
      `UPDATE auth_challenges SET consumed_at = NOW(), new_password_hash = NULL
       WHERE user_id = $1 AND consumed_at IS NULL`,
      [id]
    );

    await auditWithin(client, {
      userId:      req.user.id,
      action:      'UPDATE',
      table:       'users',
      recordId:    id,
      description: `Authenticator reset for user "${rows[0].username}"`,
      ip:          req.clientIp,
    });

    return rows[0].username;
  });

  sendSuccess(res, null, 200, `Authenticator reset for "${username}". They will set it up again at next login.`);
});

module.exports = {
  listUsers,
  getUser,
  createUser,
  updateUser,
  deleteUser,
  restoreUser,
  permanentDeleteUser,
  resetMfa,
};
