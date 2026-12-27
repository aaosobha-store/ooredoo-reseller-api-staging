'use strict';

const db = require('../config/db');
const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
const { parseId } = require('../utils/validators');
const AppError = require('../utils/AppError');

const getStores = asyncHandler(async (req, res) => {
  sendSuccess(res, req.user.memberships);
});

const setMembership = asyncHandler(async (req, res) => {
  if (!req.user.isSuperuser) throw AppError.forbidden('Only a superuser can manage memberships.', 'SUPERUSER_REQUIRED');
  const storeId = parseId(req.params.storeId);
  const userId = parseId(req.params.userId);
  const role = req.method === 'DELETE' ? null : req.body.role;
  if (req.method !== 'DELETE' && !['admin', 'cashier'].includes(role)) {
    throw AppError.badRequest('Membership role must be admin or cashier.', 'VALIDATION_ERROR');
  }
  await db.withTransaction(async client => {
    const { rows: [user] } = await client.query(
      'SELECT is_superuser FROM users WHERE id=$1 FOR UPDATE', [userId]
    );
    if (!user) throw AppError.notFound('User not found.');
    if (user.is_superuser) throw AppError.badRequest('A superuser does not use memberships.');
    if (role !== 'cashier') {
      const open = await client.query(
        "SELECT 1 FROM cashier_sessions WHERE cashier_id=$1 AND store_id=$2 AND status='open'",
        [userId, storeId]
      );
      if (open.rowCount) throw AppError.conflict('Close the open register before changing this membership.', 'OPEN_REGISTER');
    }
    if (role) {
      const { rows: [store] } = await client.query('SELECT id FROM stores WHERE id=$1 AND is_active', [storeId]);
      if (!store) throw AppError.notFound('Active store not found.');
      await client.query(
        `INSERT INTO user_store_memberships(user_id,store_id,role) VALUES($1,$2,$3)
         ON CONFLICT(user_id,store_id) DO UPDATE SET role=EXCLUDED.role`, [userId, storeId, role]
      );
      if (role === 'admin') await client.query('UPDATE users SET mfa_totp_required=TRUE WHERE id=$1', [userId]);
    } else {
      await client.query('DELETE FROM user_store_memberships WHERE user_id=$1 AND store_id=$2', [userId, storeId]);
    }
    await client.query('UPDATE users SET membership_version=membership_version+1 WHERE id=$1', [userId]);
    await client.query('UPDATE refresh_tokens SET is_revoked=TRUE, revoked_at=NOW() WHERE user_id=$1 AND NOT is_revoked', [userId]);
    await client.query('UPDATE auth_challenges SET consumed_at=NOW() WHERE user_id=$1 AND consumed_at IS NULL', [userId]);
    await client.query(`INSERT INTO audit_logs(user_id,action,table_name,record_id,store_id,description)
      VALUES($1,'UPDATE','user_store_memberships',$2,$3,$4)`,
    [req.user.id,userId,storeId,role ? 'Assigned store membership: ' + role : 'Removed store membership']);
  });
  sendSuccess(res, { userId, storeId, role });
});

module.exports = { getStores, setMembership };
