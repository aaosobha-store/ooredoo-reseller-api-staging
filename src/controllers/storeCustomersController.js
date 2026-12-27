'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { parseId, parseString, parsePagination, requireFields } = require('../utils/validators');
const { audit } = require('../utils/audit');
const { applyImport } = require('../utils/spreadsheet');

function store(req) {
  if (!req.user.storeId) throw AppError.forbidden('Select a store first.', 'STORE_REQUIRED');
  return req.user.storeId;
}

function phone(raw) {
  const s = String(raw || '').trim();
  const value = (s.startsWith('+') ? '+' : '') + s.replace(/\D/g, '');
  if (value.replace('+', '').length < 6 || value.length > 20) {
    throw AppError.badRequest('Invalid phone number.', 'VALIDATION_ERROR');
  }
  return value;
}

const fields = 'id,store_id,phone_number,first_name,last_name,address,profession,notes,created_at,updated_at,available_points,lifetime_points,is_pop,pop_cycle,client_type,cust_code';
const numeric = row => ({ ...row, available_points: Number(row.available_points), lifetime_points: Number(row.lifetime_points) });
async function find(client, id, storeId, lock = false) {
  const { rows: [row] } = await client.query(
    `SELECT ${fields} FROM customers WHERE id=$1 AND store_id=$2${lock ? ' FOR UPDATE' : ''}`, [id, storeId]);
  if (!row) throw AppError.notFound('Customer not found.');
  return numeric(row);
}

async function stats(customer, storeId) {
  const { rows: [r] } = await db.query(`
    SELECT
      (SELECT count(*)::int FROM session_sim_sales WHERE customer_id=$1 AND NOT is_voided) AS sim_count,
      (SELECT count(*)::int FROM session_storm_entries WHERE customer_id=$1 AND NOT is_voided) AS storm_count,
      (SELECT count(*)::int FROM session_accessory_sales WHERE customer_id=$1 AND NOT is_voided) AS accessory_count,
      (SELECT count(*)::int FROM customer_visit_checkins WHERE customer_id=$1 AND store_id=$2) AS checkin_count
  `, [customer.id, storeId]);
  return { ...r, visit_count: r.checkin_count };
}

exports.lookup = asyncHandler(async (req, res) => {
  const sid = store(req);
  const { rows: [row] } = await db.query(`SELECT ${fields} FROM customers WHERE store_id=$1 AND phone_number=$2`, [sid, phone(req.query.phone)]);
  if (!row) return sendSuccess(res, null);
  const customer = numeric(row);
  sendSuccess(res, { ...customer, stats: await stats(customer, sid) });
});
exports.list = asyncHandler(async (req, res) => {
  const sid = store(req);
  const { limit, offset } = parsePagination(req.query);
  const q = String(req.query.q || '').slice(0, 100);
  const { rows } = await db.query(`SELECT ${fields} FROM customers
    WHERE store_id=$1 AND ($2='' OR phone_number ILIKE '%' || $2 || '%' OR
      first_name || ' ' || last_name ILIKE '%' || $2 || '%')
    ORDER BY last_name,first_name,id LIMIT $3 OFFSET $4`, [sid, q, limit, offset]);
  sendSuccess(res, rows.map(numeric));
});
exports.get = asyncHandler(async (req, res) => {
  const sid = store(req);
  const customer = await find(db, parseId(req.params.id), sid);
  sendSuccess(res, { ...customer, stats: await stats(customer, sid) });
});
exports.create = asyncHandler(async (req, res) => {
  const sid = store(req);
  requireFields(req.body, ['phone_number', 'first_name', 'last_name', 'address', 'profession']);
  const b = req.body;
  const result = await db.withTransaction(async client => {
    let ref = null;
    if (b.referred_by_phone) {
      const { rows } = await client.query('SELECT id FROM customers WHERE store_id=$1 AND phone_number=$2', [sid, phone(b.referred_by_phone)]);
      if (!rows[0]) throw AppError.notFound('Referring customer not found in this store.');
      ref = rows[0].id;
    }
    try {
      const { rows: [row] } = await client.query(`INSERT INTO customers
        (store_id,phone_number,first_name,last_name,address,profession,notes,created_by,referred_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${fields}`,
      [sid, phone(b.phone_number), parseString(b.first_name,'first_name',100), parseString(b.last_name,'last_name',100),
        parseString(b.address,'address',500), parseString(b.profession,'profession',100),
        b.notes ? parseString(b.notes,'notes',1000) : null, req.user.id, ref]);
      return numeric(row);
    } catch (err) {
      if (err.code === '23505') throw AppError.conflict('Customer phone already exists in this store.', 'CUSTOMER_PHONE_EXISTS');
      throw err;
    }
  });
  sendCreated(res, result, 'Customer created.');
});
exports.update = asyncHandler(async (req, res) => {
  const sid = store(req), id = parseId(req.params.id);
  const updates = {};
  if (req.body.phone_number !== undefined) updates.phone_number = phone(req.body.phone_number);
  for (const [key, max] of Object.entries({ first_name: 100, last_name: 100, address: 500, profession: 100, notes: 1000 })) {
    if (req.body[key] !== undefined) updates[key] = key === 'notes' && !req.body[key] ? null : parseString(req.body[key], key, max);
  }
  if (req.body.is_pop !== undefined) {
    if (typeof req.body.is_pop !== 'boolean') throw AppError.badRequest('Invalid POP status.');
    updates.is_pop = req.body.is_pop;
    updates.pop_marked_at = req.body.is_pop ? new Date() : null;
  }
  if (req.body.pop_cycle !== undefined) {
    const cycle = req.body.pop_cycle == null ? null : Number(req.body.pop_cycle);
    if (cycle !== null && ![1,8,15,22].includes(cycle)) throw AppError.badRequest('Invalid POP cycle.');
    updates.pop_cycle = cycle;
  }
  if (req.body.client_type !== undefined) {
    const type = req.body.client_type || null;
    if (type !== null && !['regular','corporate'].includes(type)) throw AppError.badRequest('Invalid client type.');
    updates.client_type = type;
    const code = String(req.body.cust_code || '').trim();
    if (type === 'corporate' && !/^[A-Za-z0-9._\\/-]{1,30}$/.test(code)) throw AppError.badRequest('Invalid customer code.');
    updates.cust_code = type === 'corporate' ? code : null;
  }
  if (!Object.keys(updates).length) throw AppError.badRequest('No updateable fields provided.');
  try {
    const sets = Object.keys(updates).map((key, i) => `${key}=$${i + 3}`);
    const { rows: [row] } = await db.query(`UPDATE customers SET ${sets.join(',')},updated_at=now()
      WHERE id=$1 AND store_id=$2 RETURNING ${fields}`, [id, sid, ...Object.values(updates)]);
    if (!row) throw AppError.notFound('Customer not found.');
    sendSuccess(res, numeric(row));
  } catch (err) {
    if (err.code === '23505') throw AppError.conflict('Customer phone already exists in this store.', 'CUSTOMER_PHONE_EXISTS');
    throw err;
  }
});
exports.ledger = asyncHandler(async (req, res) => {
  const sid = store(req), id = parseId(req.params.id);
  await find(db, id, sid);
  const { rows } = await db.query(`SELECT * FROM loyalty_ledger WHERE customer_id=$1 AND store_id=$2
    ORDER BY created_at DESC,id DESC LIMIT 200`, [id, sid]);
  sendSuccess(res, rows);
});
exports.adjust = asyncHandler(async (req, res) => {
  const sid = store(req), id = parseId(req.params.id);
  requireFields(req.body, ['points', 'reason']);
  const points = Number(req.body.points);
  const reason = parseString(req.body.reason, 'reason', 500);
  if (!Number.isFinite(points) || !points || Math.abs(points) > 1000000 || Math.round(points * 100) !== points * 100) {
    throw AppError.badRequest('Invalid points adjustment.');
  }
  const result = await db.withTransaction(async client => {
    const customer = await find(client, id, sid, true);
    if (customer.available_points + points < 0) throw AppError.badRequest('Insufficient points.');
    await client.query(`UPDATE customers SET available_points=available_points+$1,
      lifetime_points=lifetime_points+GREATEST($1::numeric,0) WHERE id=$2 AND store_id=$3`, [points,id,sid]);
    await client.query(`INSERT INTO loyalty_ledger(customer_id,store_id,points,transaction_type,description,created_by)
      VALUES($1,$2,$3,'manual_adjustment',$4,$5)`, [id,sid,points,reason,req.user.id]);
    return find(client, id, sid);
  });
  audit({ userId: req.user.id, action: 'UPDATE', table: 'customers', recordId: id,
    description: `Store ${sid} points adjustment ${points}`, ip: req.clientIp });
  sendSuccess(res, result);
});
exports.checkIn = asyncHandler(async (req, res) => {
  const sid = store(req), id = parseId(req.params.id);
  const result = await db.withTransaction(async client => {
    await find(client, id, sid);
    const { rows: [row] } = await client.query(`INSERT INTO customer_visit_checkins(customer_id,store_id,cashier_id,purpose,note)
      VALUES($1,$2,$3,$4,$5) RETURNING *`, [id,sid,req.user.id,
      req.body.purpose ? parseString(req.body.purpose,'purpose',60) : 'inquiry',
      req.body.note ? parseString(req.body.note,'note',1000) : null]);
    return row;
  });
  sendCreated(res, result);
});
exports.visits = asyncHandler(async (req, res) => {
  const sid = store(req), id = parseId(req.params.id);
  await find(db, id, sid);
  const { rows } = await db.query(`SELECT * FROM customer_visit_checkins WHERE customer_id=$1 AND store_id=$2
    ORDER BY visited_at DESC LIMIT 200`, [id,sid]);
  sendSuccess(res, rows);
});
exports.purchases = asyncHandler(async (req, res) => {
  const sid = store(req), id = parseId(req.params.id);
  await find(db, id, sid);
  const types = {
    sim: ['session_sim_sales','sold_at','offer_name_snapshot','selling_price_snapshot'],
    storm: ['session_storm_entries','entered_at','note','amount'],
    accessory: ['session_accessory_sales','sold_at','product_name_snapshot','price_snapshot'],
  };
  const spec = types[req.query.type];
  if (!spec) throw AppError.badRequest('Invalid purchase type.');
  const [table, at, label, price] = spec;
  const { rows } = await db.query(`SELECT s.id,s.${at} AS at,s.${label} AS label,
    s.${price} AS amount,s.loyalty_earned_snapshot AS points,s.loyalty_redeemed_snapshot AS points_redeemed,
    s.is_voided,cs.store_id FROM ${table} s JOIN cashier_sessions cs ON cs.id=s.session_id
    WHERE s.customer_id=$1 AND cs.store_id=$2 ORDER BY s.${at} DESC LIMIT 200`, [id,sid]);
  sendSuccess(res, rows);
});
exports.popReminders = asyncHandler(async (req, res) => {
  const sid = store(req);
  const day = new Date().getDate();
  const cycle = [1,8,15,22].includes(day) ? day : null;
  const selected = req.query.cycle ? Number(req.query.cycle) : cycle;
  if (selected !== null && ![1,8,15,22].includes(selected)) throw AppError.badRequest('Invalid cycle.');
  const { rows } = selected ? await db.query(`SELECT ${fields} FROM customers
    WHERE store_id=$1 AND is_pop AND pop_cycle=$2 ORDER BY last_name LIMIT 200`, [sid,selected]) : { rows: [] };
  sendSuccess(res, { is_reminder_day: Boolean(cycle), cycle_due: cycle, customers: rows.map(numeric) });
});
exports.bulkUpload = asyncHandler(async (req, res) => {
  const sid = store(req);
  const counts = await applyImport(req.file,'customers',db.withTransaction,async (client,rows) => {
    for (const r of rows) {
      const { rows: [existing] } = await client.query(
        'SELECT id,available_points FROM customers WHERE store_id=$1 AND phone_number=$2 FOR UPDATE',[sid,r.phone]);
      let id = existing?.id;
      if (id) {
        await client.query(`UPDATE customers SET first_name=$1,
          last_name=COALESCE(NULLIF($2,''),last_name),address=COALESCE(NULLIF($3,''),address),
          profession=COALESCE(NULLIF($4,''),profession),notes=COALESCE(NULLIF($5,''),notes)
          WHERE id=$6 AND store_id=$7`,[r.firstname,r.lastname || '',r.address || '',r.profession || '',r.notes || '',id,sid]);
      } else {
        const { rows: [created] } = await client.query(`INSERT INTO customers
          (store_id,phone_number,first_name,last_name,address,profession,notes,created_by)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [sid,r.phone,r.firstname,r.lastname || '',r.address || '',r.profession || '',r.notes || '',req.user.id]);
        id = created.id;
      }
      if (r.points !== undefined) {
        const delta = r.points - Number(existing?.available_points || 0);
        if (delta) {
          await client.query(`UPDATE customers SET available_points=$1,
            lifetime_points=GREATEST(lifetime_points,$1) WHERE id=$2 AND store_id=$3`,[r.points,id,sid]);
          await client.query(`INSERT INTO loyalty_ledger(customer_id,store_id,points,transaction_type,description,created_by)
            VALUES($1,$2,$3,'import_adjustment','Customer import balance',$4)`,[id,sid,delta,req.user.id]);
        }
      }
    }
  });
  sendSuccess(res,counts);
});
