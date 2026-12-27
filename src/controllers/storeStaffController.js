'use strict';

const bcrypt = require('bcryptjs');
const db = require('../config/db');
const env = require('../config/env');
const AppError = require('../utils/AppError');
const { parseId, parseString, parsePagination } = require('../utils/validators');
const { normalizePhone, encryptSecret } = require('../utils/mfa');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');

function requireHeadOffice(req) {
  if (!req.user.isSuperuser) throw AppError.forbidden('Head Office access is required.');
}

function requireStoreAdmin(req) {
  if (req.user.role !== 'admin' || !req.user.storeId) {
    throw AppError.forbidden('Select a store where you have administrator access.');
  }
  return req.user.storeId;
}

async function lockStore(client, req, storeId) {
  const store = await client.query('SELECT id FROM stores WHERE id=$1 AND is_active FOR SHARE', [storeId]);
  if (!store.rowCount) throw AppError.notFound('Active store not found.');
  if (req.user.isSuperuser) return;
  const membership = await client.query(`SELECT 1 FROM user_store_memberships
    WHERE user_id=$1 AND store_id=$2 AND role='admin' FOR SHARE`, [req.user.id, storeId]);
  if (!membership.rowCount) throw AppError.forbidden('Store administrator access is required.');
}

async function hashPassword(value) {
  if (typeof value !== 'string' || value.trim().length < 8 || Buffer.byteLength(value) > 72) {
    throw AppError.badRequest('Use a POS password of at least 8 characters and at most 72 bytes.');
  }
  return bcrypt.hash(value, env.BCRYPT_ROUNDS);
}

async function prepareStaff(body = {}) {
  return {
    username: parseString(body.username, 'Username', 50).toLowerCase(),
    name: parseString(body.full_name, 'Full name', 100),
    phone: normalizePhone(body.phone),
    hash: await hashPassword(body.password),
  };
}

async function addStaff(client, storeId, staff, role) {
  const { rows: [user] } = await client.query(`INSERT INTO users
    (username,full_name,phone,password_hash,role,store_id,is_superuser,mfa_totp_required)
    VALUES($1,$2,$3,$4,$5,$6,FALSE,$7)
    RETURNING id,username,full_name,is_active`,
  [staff.username, staff.name, staff.phone, staff.hash, role, storeId, role === 'admin']);
  await client.query('INSERT INTO user_store_memberships(user_id,store_id,role) VALUES($1,$2,$3)', [user.id,storeId,role]);
  return user;
}

function record(client, req, action, table, id, storeId, description) {
  return client.query(`INSERT INTO audit_logs(user_id,action,table_name,record_id,store_id,description)
    VALUES($1,$2,$3,$4,$5,$6)`, [req.user.id,action,table,id,storeId,description]);
}

function encryptAhla(body) {
  const phone = normalizePhone(body.ahla_phone);
  const password = body.ahla_password;
  const pin = body.ahla_pin;
  if (typeof password !== 'string' || !password.trim() || password.length > 256 ||
      typeof pin !== 'string' || !/^\d{4,12}$/.test(pin)) {
    throw AppError.badRequest('Enter an Ahla password and a numeric PIN of 4 to 12 digits.');
  }
  return encryptSecret(JSON.stringify({ phone, password, pin }));
}

exports.onboard = asyncHandler(async (req,res) => {
  requireHeadOffice(req);
  const name = parseString(req.body.name, 'Store name', 100);
  const credentials = encryptAhla(req.body);
  const staff = await prepareStaff(req.body.admin);
  const result = await db.withTransaction(async client => {
    const { rows: [store] } = await client.query(`INSERT INTO stores(name,ahla_credentials_enc)
      VALUES($1,$2) RETURNING id,name`, [name,credentials]);
    const admin = await addStaff(client,store.id,staff,'admin');
    await record(client,req,'INSERT','stores',store.id,store.id,'Created store and configured Ahla credentials');
    await record(client,req,'INSERT','users',admin.id,store.id,'Created initial Store Admin');
    return { store, admin };
  });
  sendCreated(res,result);
});

exports.replaceAhla = asyncHandler(async (req,res) => {
  requireHeadOffice(req);
  const storeId = parseId(req.params.storeId);
  const credentials = encryptAhla(req.body);
  await db.withTransaction(async client => {
    const result = await client.query('UPDATE stores SET ahla_credentials_enc=$1,ahla_revision=ahla_revision+1 WHERE id=$2',[credentials,storeId]);
    if (!result.rowCount) throw AppError.notFound('Store not found.');
    await record(client,req,'UPDATE','stores',storeId,storeId,'Replaced Ahla credentials');
  });
  sendSuccess(res,{ configured:true });
});

exports.list = asyncHandler(async (req,res) => {
  const storeId = requireStoreAdmin(req);
  const { limit, offset } = parsePagination(req.query);
  const { rows } = await db.query(`SELECT u.id,u.username,u.full_name,u.is_active,
      NOT EXISTS(SELECT 1 FROM user_store_memberships other WHERE other.user_id=u.id AND other.store_id<>$1) AS manageable
    FROM user_store_memberships m JOIN users u ON u.id=m.user_id
    WHERE m.store_id=$1 AND m.role='cashier' AND NOT u.is_superuser
    ORDER BY u.full_name,u.id LIMIT $2 OFFSET $3`, [storeId,limit,offset]);
  sendSuccess(res,rows);
});

exports.create = asyncHandler(async (req,res) => {
  const storeId = requireStoreAdmin(req);
  const staff = await prepareStaff(req.body);
  const user = await db.withTransaction(async client => {
    await lockStore(client,req,storeId);
    const result = await addStaff(client,storeId,staff,'cashier');
    await record(client,req,'INSERT','users',result.id,storeId,'Created cashier');
    return result;
  });
  sendCreated(res,user);
});

exports.update = asyncHandler(async (req,res) => {
  const storeId = requireStoreAdmin(req);
  const userId = parseId(req.params.userId);
  const active = req.body.is_active;
  if (active !== undefined && typeof active !== 'boolean') throw AppError.badRequest('Invalid cashier status.');
  const hash = req.body.password === undefined ? null : await hashPassword(req.body.password);
  if (active === undefined && !hash) throw AppError.badRequest('Choose a status or provide a new password.');
  const updated = await db.withTransaction(async client => {
    await lockStore(client,req,storeId);
    const { rows: [target] } = await client.query(`SELECT u.id FROM users u JOIN user_store_memberships m ON m.user_id=u.id
      WHERE u.id=$1 AND m.store_id=$2 AND m.role='cashier' AND NOT u.is_superuser FOR UPDATE OF u`, [userId,storeId]);
    if (!target) throw AppError.notFound('Cashier not found in this store.');
    const shared = await client.query('SELECT 1 FROM user_store_memberships WHERE user_id=$1 AND store_id<>$2',[userId,storeId]);
    if (shared.rowCount) throw AppError.conflict('Head Office manages accounts assigned to multiple stores.');
    if (active === false) {
      const open = await client.query("SELECT 1 FROM cashier_sessions WHERE cashier_id=$1 AND store_id=$2 AND status='open'",[userId,storeId]);
      if (open.rowCount) throw AppError.conflict('Close the cashier’s register before deactivation.');
    }
    const { rows: [user] } = await client.query(`UPDATE users SET is_active=COALESCE($2,is_active),
       password_hash=COALESCE($3,password_hash),membership_version=membership_version+1,updated_at=now()
       WHERE id=$1 RETURNING id,username,full_name,is_active`, [userId,active ?? null,hash]);
    await client.query('UPDATE refresh_tokens SET is_revoked=TRUE,revoked_at=now() WHERE user_id=$1 AND NOT is_revoked',[userId]);
    await client.query('UPDATE auth_challenges SET consumed_at=now() WHERE user_id=$1 AND consumed_at IS NULL',[userId]);
    await record(client,req,'UPDATE','users',userId,storeId,'Updated cashier access');
    return user;
  });
  sendSuccess(res,updated);
});

exports.audit = asyncHandler(async (req,res) => {
  const storeId = requireStoreAdmin(req);
  const { rows } = await db.query(`SELECT id,action,table_name,record_id,description,created_at
    FROM audit_logs WHERE store_id=$1 ORDER BY id DESC LIMIT 100`, [storeId]);
  sendSuccess(res,rows);
});

exports.overview = asyncHandler(async (req,res) => {
  const storeId = req.user.storeId;
  if (storeId) requireStoreAdmin(req);
  else {
    requireHeadOffice(req);
    if (req.query.scope !== 'all') throw AppError.badRequest('Choose All Stores or a specific store.');
  }
  const { rows } = await db.withTransaction(async client => {
    if (!storeId) await record(client,req,'REPORT_GENERATE','stores',null,null,'Viewed All Stores overview');
    return client.query(`
      WITH sales AS (
        SELECT session_id,sold_at AS at,selling_price_snapshot AS amount FROM session_sim_sales WHERE NOT is_voided
        UNION ALL SELECT session_id,entered_at,amount FROM session_storm_entries WHERE NOT is_voided
        UNION ALL SELECT session_id,sold_at,price_snapshot FROM session_accessory_sales WHERE NOT is_voided AND returned_at IS NULL
      ), revenue AS (
        SELECT cs.store_id,
          COALESCE(sum(s.amount) FILTER (WHERE s.at >= date_trunc('day',now() AT TIME ZONE 'Africa/Algiers') AT TIME ZONE 'Africa/Algiers'),0) AS gross_today,
          COALESCE(sum(s.amount),0) AS gross_month
        FROM sales s JOIN cashier_sessions cs ON cs.id=s.session_id
        WHERE s.at >= date_trunc('month',now() AT TIME ZONE 'Africa/Algiers') AT TIME ZONE 'Africa/Algiers'
        GROUP BY cs.store_id
      )
      SELECT st.id,st.name,st.is_active,st.ahla_credentials_enc IS NOT NULL AS ahla_configured,
        COALESCE(r.gross_today,0) AS gross_today,COALESCE(r.gross_month,0) AS gross_month,
        (SELECT count(*) FROM cashier_sessions cs WHERE cs.store_id=st.id AND cs.status='open') AS open_registers,
        (SELECT COALESCE(sum(b.quantity*b.avg_cost),0) FROM stock_balances b WHERE b.store_id=st.id) AS inventory_cost,
        (SELECT count(*) FROM store_products sp JOIN products p ON p.id=sp.product_id
          LEFT JOIN stock_balances b ON b.store_id=sp.store_id AND b.product_id=sp.product_id
          WHERE sp.store_id=st.id AND sp.is_active AND p.is_active
            AND COALESCE(b.quantity,0)<=p.low_stock_threshold) AS low_stock
      FROM stores st LEFT JOIN revenue r ON r.store_id=st.id
      WHERE ($1::int IS NULL OR st.id=$1) ORDER BY st.name,st.id`,[storeId]);
  });
  sendSuccess(res,rows);
});
