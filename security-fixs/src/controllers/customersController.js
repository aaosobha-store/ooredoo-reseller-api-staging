'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { auditWithin } = require('../utils/audit');
const {
  requireFields,
  parseId,
  parseString,
  parsePagination,
  parseDateOnly,
  escapeLike,
  sanitizeFormulaText,
  normalizeCustomerPhone,
  algiersTodayStr,
} = require('../utils/validators');
const { parseUploadedSpreadsheet } = require('../utils/spreadsheetParser');

const parseSafeText = (value, fieldName, maxLength = 200) => {
  const raw = parseString(value, fieldName, maxLength);
  const cleaned = sanitizeFormulaText(raw);
  if (!cleaned) {
    throw AppError.badRequest(
      `"${fieldName}" must contain valid non-formula characters.`,
      'VALIDATION_ERROR'
    );
  }
  return cleaned;
};

const parseOptionalSafeText = (value, fieldName, maxLength = 1000) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw AppError.badRequest(`"${fieldName}" must be a string.`, 'VALIDATION_ERROR');
  }
  const cleaned = sanitizeFormulaText(value);
  if (!cleaned) return null;
  if (cleaned.length > maxLength) {
    throw AppError.badRequest(
      `"${fieldName}" must be at most ${maxLength} characters.`,
      'VALIDATION_ERROR'
    );
  }
  return cleaned;
};

const getLoyaltySettings = async (client) => {
  const settings = Object.create(null);
  try {
    const { rows } = await client.query('SELECT key, value FROM loyalty_settings');
    for (const row of rows) {
      const k = String(row.key || '');
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const num = Number(row.value);
      if (Number.isFinite(num)) {
        settings[k] = num;
      }
    }
  } catch {
    // Fall back to safe defaults if loyalty_settings is unavailable
  }
  const rawPtVal = settings.point_to_dzd_value;
  settings.point_to_dzd_value =
    Number.isFinite(rawPtVal) && rawPtVal > 0 && rawPtVal <= 10_000 ? rawPtVal : 1;
  return settings;
};

const assignTier = (lifetimePoints, settings) => {
  if (lifetimePoints >= (settings.tier_vvip || 1500)) return 'VVIP';
  if (lifetimePoints >= (settings.tier_vip || 1000)) return 'VIP';
  if (lifetimePoints >= (settings.tier_gold || 750)) return 'Gold';
  if (lifetimePoints >= (settings.tier_silver || 500)) return 'Silver';
  if (lifetimePoints >= (settings.tier_bronze || 250)) return 'Bronze';
  return 'Regular';
};

const determineReward = (simCount) => {
  if (!simCount || simCount === 0) return 'None';
  const rem = simCount % 6;
  if (rem === 0) return '50% Off Next SIM';
  if (rem >= 3) return 'Eligible for Gift';
  return 'None';
};

/**
 * Computes retention status from days since last visit and visit count.
 */
const computeRetentionStatus = (daysSinceLastVisit, visitCount) => {
  if (daysSinceLastVisit === null || daysSinceLastVisit === undefined || visitCount === 0) {
    return 'new';
  }
  if (daysSinceLastVisit === 0) return 'visited_today';
  if (daysSinceLastVisit <= 15) return 'active';
  if (daysSinceLastVisit <= 30) return 'regular';
  if (daysSinceLastVisit <= 60) return 'at_risk';
  return 'dormant';
};

/**
 * Computes full 360° customer stats including smart visit grouping, visit frequency,
 * cadence (avg days between visits), preferred store, last cashier, favorite category,
 * outstanding debt, referrals, and retention status.
 * Confidential cost/margin fields (`accessory_profit`) are excluded unless `includeProfit === true`.
 */
const stats = async (client, customerId, lifetimePoints = 0, settings = {}, { includeProfit = false } = {}) => {
  const ptVal =
    Number.isFinite(settings.point_to_dzd_value) && settings.point_to_dzd_value > 0
      ? settings.point_to_dzd_value
      : 1;

  const [
    { rows: simRows },
    { rows: stormRows },
    { rows: accRows },
    { rows: debtRows },
    { rows: refRows },
    { rows: visitEvents },
  ] = await Promise.all([
    client.query(
      `SELECT COUNT(*) FILTER (WHERE is_voided = FALSE) AS sim_count,
              COALESCE(SUM(selling_price_snapshot) FILTER (WHERE is_voided = FALSE), 0) AS sim_total,
              COALESCE(SUM(loyalty_redeemed_snapshot) FILTER (WHERE is_voided = FALSE), 0) AS sim_pts,
              MAX(sold_at) FILTER (WHERE is_voided = FALSE) AS sim_last
         FROM session_sim_sales WHERE customer_id = $1`,
      [customerId]
    ),
    client.query(
      `SELECT COUNT(*) FILTER (WHERE is_voided = FALSE) AS storm_count,
              COALESCE(SUM(amount) FILTER (WHERE is_voided = FALSE), 0) AS storm_total,
              COALESCE(AVG(amount) FILTER (WHERE is_voided = FALSE), 0) AS storm_avg,
              COALESCE(SUM(loyalty_redeemed_snapshot) FILTER (WHERE is_voided = FALSE), 0) AS storm_pts,
              MAX(entered_at) FILTER (WHERE is_voided = FALSE) AS storm_last
         FROM session_storm_entries WHERE customer_id = $1`,
      [customerId]
    ),
    client.query(
      `SELECT COUNT(*) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL) AS acc_count,
              COALESCE(SUM(price_snapshot) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL), 0) AS acc_total,
              COALESCE(SUM(price_snapshot - COALESCE(unit_cost_snapshot, real_price_snapshot, 0)) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL), 0) AS acc_profit,
              COALESCE(SUM(loyalty_redeemed_snapshot) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL), 0) AS acc_pts,
              MAX(sold_at) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL) AS acc_last
         FROM session_accessory_sales WHERE customer_id = $1`,
      [customerId]
    ),
    client.query(
      `SELECT
         COALESCE((SELECT SUM(amount) FROM session_debts WHERE customer_id = $1 AND COALESCE(is_voided, FALSE) = FALSE), 0) AS total_debt,
         COALESCE((SELECT SUM(amount) FROM session_debt_repayments WHERE customer_id = $1 AND COALESCE(is_voided, FALSE) = FALSE), 0) AS total_repaid`,
      [customerId]
    ),
    client.query(`SELECT COUNT(*)::int AS referrals_count FROM customers WHERE referred_by = $1`, [customerId]),
    client
      .query(
        `SELECT ev.visited_at, ev.store_name, ev.cashier_name, ev.event_type
           FROM (
             SELECT s.sold_at AS visited_at, st.name AS store_name, u.full_name AS cashier_name, 'sim' AS event_type
               FROM session_sim_sales s
               JOIN cashier_sessions cs ON cs.id = s.session_id
               JOIN stores st ON st.id = cs.store_id
               JOIN users u ON u.id = cs.cashier_id
              WHERE s.customer_id = $1 AND s.is_voided = FALSE
             UNION ALL
             SELECT e.entered_at AS visited_at, st.name AS store_name, u.full_name AS cashier_name, 'storm' AS event_type
               FROM session_storm_entries e
               JOIN cashier_sessions cs ON cs.id = e.session_id
               JOIN stores st ON st.id = cs.store_id
               JOIN users u ON u.id = cs.cashier_id
              WHERE e.customer_id = $1 AND e.is_voided = FALSE
             UNION ALL
             SELECT a.sold_at AS visited_at, st.name AS store_name, u.full_name AS cashier_name, 'accessory' AS event_type
               FROM session_accessory_sales a
               JOIN cashier_sessions cs ON cs.id = a.session_id
               JOIN stores st ON st.id = cs.store_id
               JOIN users u ON u.id = cs.cashier_id
              WHERE a.customer_id = $1 AND a.is_voided = FALSE AND a.returned_at IS NULL
             UNION ALL
             SELECT r.entered_at AS visited_at, st.name AS store_name, u.full_name AS cashier_name, 'debt_repayment' AS event_type
               FROM session_debt_repayments r
               JOIN cashier_sessions cs ON cs.id = r.session_id
               JOIN stores st ON st.id = cs.store_id
               JOIN users u ON u.id = cs.cashier_id
              WHERE r.customer_id = $1 AND COALESCE(r.is_voided, FALSE) = FALSE
             UNION ALL
             SELECT cv.visited_at, COALESCE(st.name, 'Store Check-In') AS store_name, COALESCE(u.full_name, 'Staff') AS cashier_name, 'checkin' AS event_type
               FROM customer_visit_checkins cv
               LEFT JOIN stores st ON st.id = cv.store_id
               LEFT JOIN users u ON u.id = cv.cashier_id
              WHERE cv.customer_id = $1
           ) ev
          ORDER BY ev.visited_at DESC`,
        [customerId]
      )
      .catch(() => ({ rows: [] })),
  ]);

  const sim_count = parseInt(simRows[0].sim_count, 10) || 0;
  const storm_count = parseInt(stormRows[0].storm_count, 10) || 0;
  const acc_count = parseInt(accRows[0].acc_count, 10) || 0;

  const sim_total = parseFloat(simRows[0].sim_total) - parseFloat(simRows[0].sim_pts) * ptVal;
  const storm_total = parseFloat(stormRows[0].storm_total) - parseFloat(stormRows[0].storm_pts) * ptVal;
  const acc_total = parseFloat(accRows[0].acc_total) - parseFloat(accRows[0].acc_pts) * ptVal;
  const usual_storm_amount = Math.round(parseFloat(stormRows[0].storm_avg) || 0);

  const acc_profit = parseFloat(accRows[0].acc_profit) || 0;
  const total_spent = sim_total + storm_total + acc_total;

  const outstanding_debt = Math.max(
    0,
    Math.round((parseFloat(debtRows[0]?.total_debt || 0) - parseFloat(debtRows[0]?.total_repaid || 0)) * 100) / 100
  );
  const referrals_count = parseInt(refRows[0]?.referrals_count || 0, 10);

  // Group events by calendar day (YYYY-MM-DD) so multiple items on the same day count as 1 visit
  const visitDaysMap = new Map();
  const storeFreq = new Map();
  const now = new Date();
  const todayStr = algiersTodayStr(now);
  const currentMonthKey = todayStr.slice(0, 7);

  for (const ev of visitEvents) {
    if (!ev.visited_at) continue;
    const d = new Date(ev.visited_at);
    const dayKey = algiersTodayStr(d);
    if (!visitDaysMap.has(dayKey)) {
      visitDaysMap.set(dayKey, {
        dayKey,
        timestamp: d.getTime(),
        iso: d.toISOString(),
        store_name: ev.store_name,
        cashier_name: ev.cashier_name,
        hasPurchase: ev.event_type !== 'checkin',
      });
      if (ev.store_name) {
        storeFreq.set(ev.store_name, (storeFreq.get(ev.store_name) || 0) + 1);
      }
    } else if (ev.event_type !== 'checkin') {
      visitDaysMap.get(dayKey).hasPurchase = true;
    }
  }

  const distinctVisits = Array.from(visitDaysMap.values()).sort((a, b) => b.timestamp - a.timestamp);
  const visit_count = distinctVisits.length;
  const purchase_visit_count = distinctVisits.filter((v) => v.hasPurchase).length;
  const visits_this_month = distinctVisits.filter((v) => v.dayKey.startsWith(currentMonthKey)).length;

  const lastVisitObj = distinctVisits[0] || null;
  const firstVisitObj = distinctVisits[distinctVisits.length - 1] || null;

  let days_since_last_visit = null;
  if (lastVisitObj) {
    const [ty, tm, td] = todayStr.split('-').map(Number);
    const [ly, lm, ld] = lastVisitObj.dayKey.split('-').map(Number);
    const todayMidnight = Date.UTC(ty, tm - 1, td);
    const lastMidnight = Date.UTC(ly, lm - 1, ld);
    days_since_last_visit = Math.max(0, Math.round((todayMidnight - lastMidnight) / (1000 * 60 * 60 * 24)));
  }

  let avg_days_between_visits = null;
  if (distinctVisits.length >= 2 && lastVisitObj && firstVisitObj) {
    const spanDays = Math.max(1, (lastVisitObj.timestamp - firstVisitObj.timestamp) / (1000 * 60 * 60 * 24));
    avg_days_between_visits = Math.max(1, Math.round(spanDays / (distinctVisits.length - 1)));
  }

  let preferred_store_name = lastVisitObj?.store_name || null;
  let maxStoreVisits = 0;
  for (const [stName, count] of storeFreq.entries()) {
    if (count > maxStoreVisits) {
      maxStoreVisits = count;
      preferred_store_name = stName;
    }
  }

  let favorite_category = 'none';
  const catCounts = [
    { key: 'sim', count: sim_count, spend: sim_total },
    { key: 'storm', count: storm_count, spend: storm_total },
    { key: 'accessory', count: acc_count, spend: acc_total },
  ].sort((a, b) => b.count - a.count || b.spend - a.spend);
  if (catCounts[0].count > 0) {
    favorite_category = catCounts[0].key;
  }

  const avg_spend_per_visit =
    purchase_visit_count > 0
      ? Math.round(total_spent / purchase_visit_count)
      : visit_count > 0
      ? Math.round(total_spent / visit_count)
      : 0;

  const retention_status = computeRetentionStatus(days_since_last_visit, visit_count);

  const out = {
    sim_count,
    storm_count,
    accessory_count: acc_count,
    sim_total,
    storm_total,
    accessory_total: acc_total,
    total_spent,
    tier: assignTier(lifetimePoints, settings),
    reward: determineReward(sim_count),
    last_purchase_at: lastVisitObj ? lastVisitObj.iso : null,
    // 360° Visit Tracker Intelligence
    visit_count,
    purchase_visit_count,
    visits_this_month,
    first_visit_at: firstVisitObj ? firstVisitObj.iso : null,
    last_visit_at: lastVisitObj ? lastVisitObj.iso : null,
    days_since_last_visit,
    avg_days_between_visits,
    avg_spend_per_visit,
    preferred_store_name,
    last_store_name: lastVisitObj?.store_name || null,
    last_cashier_name: lastVisitObj?.cashier_name || null,
    favorite_category,
    usual_storm_amount,
    outstanding_debt,
    referrals_count,
    retention_status,
  };

  if (includeProfit) {
    out.accessory_profit = acc_profit;
  }

  return out;
};

const redactCustomerForRole = (row, isAdmin) => {
  const out = { ...row };
  if (!isAdmin) {
    delete out.notes;
    delete out.accessory_profit;
  }
  return out;
};

const lookupByPhone = asyncHandler(async (req, res) => {
  if (!req.query.phone) throw AppError.badRequest('phone is required.', 'VALIDATION_ERROR');
  const isAdmin = req.user.role === 'admin';
  const phone = normalizeCustomerPhone(req.query.phone, 'phone');
  const { rows } = await db.query(
    `SELECT id, phone_number, first_name, last_name, address, profession, notes, created_at, available_points, lifetime_points, is_pop, pop_cycle, client_type, cust_code
       FROM customers WHERE phone_number = $1`,
    [phone]
  );
  if (!rows[0]) return sendSuccess(res, null);
  const settings = await getLoyaltySettings(db);
  const s = await stats(db, rows[0].id, parseFloat(rows[0].lifetime_points) || 0, settings, { includeProfit: isAdmin });
  const base = redactCustomerForRole(rows[0], isAdmin);
  sendSuccess(res, {
    ...base,
    available_points: parseFloat(rows[0].available_points) || 0,
    lifetime_points: parseFloat(rows[0].lifetime_points) || 0,
    stats: s,
  });
});

const listCustomers = asyncHandler(async (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';

  // HI-09: Cashiers may only search specific customers (prevents bulk unsearched CRM scraping across stores)
  if (!isAdmin && rawQ.length < 3) {
    throw AppError.badRequest(
      'A search query "q" of at least 3 characters is required.',
      'SEARCH_QUERY_REQUIRED'
    );
  }

  const { limit, offset } = parsePagination(req.query);
  const params = [];
  let dSim = '';
  let dStorm = '';
  let dAcc = '';
  let dCheckin = '';

  let fromDate = null;
  let toDate = null;
  if (req.query.from !== undefined && req.query.from !== '') {
    fromDate = parseDateOnly(req.query.from, 'from');
    params.push(`${fromDate} 00:00:00`);
    dSim += ` AND sold_at >= $${params.length}`;
    dStorm += ` AND entered_at >= $${params.length}`;
    dAcc += ` AND sold_at >= $${params.length}`;
    dCheckin += ` AND visited_at >= $${params.length}`;
  }
  if (req.query.to !== undefined && req.query.to !== '') {
    toDate = parseDateOnly(req.query.to, 'to');
    params.push(`${toDate} 23:59:59`);
    dSim += ` AND sold_at <= $${params.length}`;
    dStorm += ` AND entered_at <= $${params.length}`;
    dAcc += ` AND sold_at <= $${params.length}`;
    dCheckin += ` AND visited_at <= $${params.length}`;
  }
  if (fromDate && toDate && fromDate > toDate) {
    throw AppError.badRequest('"to" must be on or after "from".', 'INVALID_DATE_RANGE');
  }

  const conditions = [`c.phone_number <> 'LEGACY-UNKNOWN'`];
  if (req.query.q !== undefined && req.query.q !== '') {
    if (typeof req.query.q !== 'string') {
      throw AppError.badRequest('"q" must be a string.', 'VALIDATION_ERROR');
    }
    const escapedQ = escapeLike(req.query.q, 100);
    if (escapedQ) {
      params.push(`%${escapedQ}%`);
      conditions.push(
        `(c.phone_number ILIKE $${params.length} ESCAPE '\\' OR (c.first_name || ' ' || c.last_name) ILIKE $${params.length} ESCAPE '\\' OR COALESCE(c.profession, '') ILIKE $${params.length} ESCAPE '\\')`
      );
    }
  }
  if (req.query.type === 'sim') conditions.push('sim_stats.sim_count > 0');
  if (req.query.type === 'storm') conditions.push('storm_stats.storm_count > 0');
  if (req.query.type === 'accessory') conditions.push('acc_stats.acc_count > 0');
  if (req.query.offer_id !== undefined && req.query.offer_id !== '') {
    const offerId = parseId(req.query.offer_id, 'offer_id');
    params.push(String(offerId));
    conditions.push(`$${params.length} = ANY(sim_stats.purchased_offers::text[])`);
  }
  if (req.query.created_by !== undefined && req.query.created_by !== '') {
    const createdBy = parseId(req.query.created_by, 'created_by');
    params.push(createdBy);
    conditions.push(`c.created_by = $${params.length}`);
  }
  if (req.query.validation === 'invalid') conditions.push(`v.status = 'invalid'`);
  if (req.query.pop === 'true') conditions.push(`c.is_pop = TRUE`);

  // Retention filter support
  if (req.query.retention === 'visited_today') {
    conditions.push(`visit_stats.last_visit_at::date = CURRENT_DATE`);
  } else if (req.query.retention === 'active') {
    conditions.push(`visit_stats.last_visit_at IS NOT NULL AND (CURRENT_DATE - visit_stats.last_visit_at::date) <= 15`);
  } else if (req.query.retention === 'regular') {
    conditions.push(`visit_stats.last_visit_at IS NOT NULL AND (CURRENT_DATE - visit_stats.last_visit_at::date) BETWEEN 16 AND 30`);
  } else if (req.query.retention === 'at_risk') {
    conditions.push(`visit_stats.last_visit_at IS NOT NULL AND (CURRENT_DATE - visit_stats.last_visit_at::date) BETWEEN 31 AND 60`);
  } else if (req.query.retention === 'dormant') {
    conditions.push(`visit_stats.last_visit_at IS NOT NULL AND (CURRENT_DATE - visit_stats.last_visit_at::date) > 60`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const settings = await getLoyaltySettings(db);
  const ptVal = settings.point_to_dzd_value;
  params.push(ptVal);
  const ptIdx = params.length;

  params.push(limit, offset);
  const limitIdx = params.length - 1;
  const offsetIdx = params.length;

  let orderBy = 'ORDER BY storm_total DESC, c.last_name, c.first_name';
  if (req.query.sort === 'name') {
    orderBy = 'ORDER BY c.last_name, c.first_name, c.id';
  } else if (req.query.sort === 'visits') {
    orderBy = 'ORDER BY COALESCE(visit_stats.visit_count, 0) DESC, visit_stats.last_visit_at DESC NULLS LAST, c.last_name';
  } else if (req.query.sort === 'recent_visit') {
    orderBy = 'ORDER BY visit_stats.last_visit_at DESC NULLS LAST, c.last_name';
  } else if (req.query.sort === 'at_risk') {
    orderBy = 'ORDER BY (CURRENT_DATE - visit_stats.last_visit_at::date) DESC NULLS LAST, COALESCE(visit_stats.visit_count, 0) DESC';
  } else if (req.query.sort === 'spent') {
    orderBy = `ORDER BY ((COALESCE(sim_stats.sim_base, 0) - COALESCE(sim_stats.sim_pts, 0) * $${ptIdx}::numeric) + (COALESCE(storm_stats.storm_base, 0) - COALESCE(storm_stats.storm_pts, 0) * $${ptIdx}::numeric) + (COALESCE(acc_stats.acc_base, 0) - COALESCE(acc_stats.acc_pts, 0) * $${ptIdx}::numeric)) DESC, c.last_name`;
  }

  const { rows } = await db.query(
    `SELECT c.id, c.phone_number, c.first_name, c.last_name, c.address, c.profession,
       ${isAdmin ? 'c.notes,' : ''}
       c.created_by, c.created_at, c.updated_at, c.available_points, c.lifetime_points, c.is_pop, c.pop_cycle, c.client_type, c.cust_code,
       v.status AS validation_status,
       ${isAdmin ? 'v.review_note AS validation_note,' : ''}
       (SELECT COUNT(*) FROM customer_corrections cc WHERE cc.customer_id = c.id AND cc.status = 'pending')::int AS pending_corrections,
       COALESCE(sim_stats.sim_count, 0) AS sim_count,
       (COALESCE(sim_stats.sim_base, 0) - (COALESCE(sim_stats.sim_pts, 0) * $${ptIdx}::numeric)) AS sim_total,
       sim_stats.purchased_offers,
       COALESCE(storm_stats.storm_count, 0) AS storm_count,
       (COALESCE(storm_stats.storm_base, 0) - (COALESCE(storm_stats.storm_pts, 0) * $${ptIdx}::numeric)) AS storm_total,
       COALESCE(acc_stats.acc_count, 0) AS accessory_count,
       (COALESCE(acc_stats.acc_base, 0) - (COALESCE(acc_stats.acc_pts, 0) * $${ptIdx}::numeric)) AS accessory_total,
       ${isAdmin ? 'COALESCE(acc_stats.acc_profit, 0) AS accessory_profit,' : ''}
       COALESCE(visit_stats.visit_count, 0)::int AS visit_count,
       COALESCE(visit_stats.visits_this_month, 0)::int AS visits_this_month,
       visit_stats.last_visit_at,
       visit_stats.first_visit_at,
       visit_stats.last_store_name,
       visit_stats.last_cashier_name,
       GREATEST(sim_stats.sim_last, storm_stats.storm_last, acc_stats.acc_last, visit_stats.last_visit_at) AS last_purchase_at
     FROM customers c
     LEFT JOIN customer_validations v ON v.customer_id = c.id
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE is_voided = FALSE) AS sim_count,
              COALESCE(SUM(selling_price_snapshot) FILTER (WHERE is_voided = FALSE), 0) AS sim_base,
              COALESCE(SUM(loyalty_redeemed_snapshot) FILTER (WHERE is_voided = FALSE), 0) AS sim_pts,
              MAX(sold_at) FILTER (WHERE is_voided = FALSE) AS sim_last,
              array_agg(DISTINCT offer_id) FILTER (WHERE is_voided = FALSE) AS purchased_offers
         FROM session_sim_sales WHERE customer_id = c.id ${dSim}
     ) sim_stats ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE is_voided = FALSE) AS storm_count,
              COALESCE(SUM(amount) FILTER (WHERE is_voided = FALSE), 0) AS storm_base,
              COALESCE(SUM(loyalty_redeemed_snapshot) FILTER (WHERE is_voided = FALSE), 0) AS storm_pts,
              MAX(entered_at) FILTER (WHERE is_voided = FALSE) AS storm_last
         FROM session_storm_entries WHERE customer_id = c.id ${dStorm}
     ) storm_stats ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL) AS acc_count,
              COALESCE(SUM(price_snapshot) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL), 0) AS acc_base,
              COALESCE(SUM(price_snapshot - COALESCE(unit_cost_snapshot, real_price_snapshot, 0)) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL), 0) AS acc_profit,
              COALESCE(SUM(loyalty_redeemed_snapshot) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL), 0) AS acc_pts,
              MAX(sold_at) FILTER (WHERE is_voided = FALSE AND returned_at IS NULL) AS acc_last
         FROM session_accessory_sales WHERE customer_id = c.id ${dAcc}
     ) acc_stats ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(DISTINCT ev.visited_at::date)::int AS visit_count,
              COUNT(DISTINCT ev.visited_at::date) FILTER (WHERE date_trunc('month', ev.visited_at) = date_trunc('month', NOW()))::int AS visits_this_month,
              MAX(ev.visited_at) AS last_visit_at,
              MIN(ev.visited_at) AS first_visit_at,
              (ARRAY_AGG(ev.store_name ORDER BY ev.visited_at DESC))[1] AS last_store_name,
              (ARRAY_AGG(ev.cashier_name ORDER BY ev.visited_at DESC))[1] AS last_cashier_name
         FROM (
           SELECT s.sold_at AS visited_at, st.name AS store_name, u.full_name AS cashier_name
             FROM session_sim_sales s
             JOIN cashier_sessions cs ON cs.id = s.session_id
             JOIN stores st ON st.id = cs.store_id
             JOIN users u ON u.id = cs.cashier_id
            WHERE s.customer_id = c.id AND s.is_voided = FALSE ${dSim}
           UNION ALL
           SELECT e.entered_at AS visited_at, st.name AS store_name, u.full_name AS cashier_name
             FROM session_storm_entries e
             JOIN cashier_sessions cs ON cs.id = e.session_id
             JOIN stores st ON st.id = cs.store_id
             JOIN users u ON u.id = cs.cashier_id
            WHERE e.customer_id = c.id AND e.is_voided = FALSE ${dStorm}
           UNION ALL
           SELECT a.sold_at AS visited_at, st.name AS store_name, u.full_name AS cashier_name
             FROM session_accessory_sales a
             JOIN cashier_sessions cs ON cs.id = a.session_id
             JOIN stores st ON st.id = cs.store_id
             JOIN users u ON u.id = cs.cashier_id
            WHERE a.customer_id = c.id AND a.is_voided = FALSE AND a.returned_at IS NULL ${dAcc}
           UNION ALL
           SELECT cv.visited_at, COALESCE(st.name, 'Store Check-In') AS store_name, COALESCE(u.full_name, 'Staff') AS cashier_name
             FROM customer_visit_checkins cv
             LEFT JOIN stores st ON st.id = cv.store_id
             LEFT JOIN users u ON u.id = cv.cashier_id
            WHERE cv.customer_id = c.id ${dCheckin}
         ) ev
     ) visit_stats ON TRUE
     ${where} ${orderBy} LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    params
  );

  const todayStr = algiersTodayStr(new Date());
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const todayMidnight = Date.UTC(ty, tm - 1, td);

  sendSuccess(
    res,
    rows.map((r) => {
      const sim_count = parseInt(r.sim_count, 10) || 0;
      const storm_count = parseInt(r.storm_count, 10) || 0;
      const accessory_count = parseInt(r.accessory_count, 10) || 0;
      const total_spent = parseFloat(r.sim_total) + parseFloat(r.storm_total) + parseFloat(r.accessory_total);
      const lifetime = parseFloat(r.lifetime_points) || 0;
      const visit_count = parseInt(r.visit_count, 10) || 0;
      const visits_this_month = parseInt(r.visits_this_month, 10) || 0;

      let days_since_last_visit = null;
      if (r.last_visit_at) {
        const ldStr = algiersTodayStr(new Date(r.last_visit_at));
        const [ly, lm, ld] = ldStr.split('-').map(Number);
        const lastMid = Date.UTC(ly, lm - 1, ld);
        days_since_last_visit = Math.max(0, Math.round((todayMidnight - lastMid) / (1000 * 60 * 60 * 24)));
      }

      let avg_days_between_visits = null;
      if (visit_count >= 2 && r.last_visit_at && r.first_visit_at) {
        const span = Math.max(
          1,
          (new Date(r.last_visit_at).getTime() - new Date(r.first_visit_at).getTime()) / (1000 * 60 * 60 * 24)
        );
        avg_days_between_visits = Math.max(1, Math.round(span / (visit_count - 1)));
      }

      const avg_spend_per_visit = visit_count > 0 ? Math.round(total_spent / visit_count) : 0;
      const retention_status = computeRetentionStatus(days_since_last_visit, visit_count);

      const base = redactCustomerForRole(r, isAdmin);
      const item = {
        ...base,
        sim_count,
        storm_count,
        accessory_count,
        available_points: parseFloat(r.available_points) || 0,
        lifetime_points: lifetime,
        purchased_offers: Array.isArray(r.purchased_offers) ? r.purchased_offers : [],
        storm_total: parseFloat(r.storm_total),
        total_spent,
        tier: assignTier(lifetime, settings),
        reward: determineReward(sim_count),
        visit_count,
        visits_this_month,
        days_since_last_visit,
        avg_days_between_visits,
        avg_spend_per_visit,
        retention_status,
      };
      if (isAdmin) {
        item.accessory_profit = parseFloat(r.accessory_profit) || 0;
      }
      return item;
    })
  );
});

/**
 * GET /api/customers/retention-overview (Admin only)
 * Returns aggregate retention status counts across all customers in the CRM.
 */
const getRetentionOverview = asyncHandler(async (req, res) => {
  if (req.user.role !== 'admin') {
    throw AppError.forbidden('You do not have permission to view global retention metrics.', 'FORBIDDEN');
  }
  const { rows } = await db.query(`
    SELECT c.id,
           COALESCE(v.visit_count, 0)::int AS visit_count,
           v.last_visit_at
      FROM customers c
      LEFT JOIN LATERAL (
        SELECT COUNT(DISTINCT ev_date)::int AS visit_count,
               MAX(ev_at) AS last_visit_at
          FROM (
            SELECT sold_at AS ev_at, (sold_at AT TIME ZONE 'Africa/Algiers')::date AS ev_date
              FROM session_sim_sales WHERE customer_id = c.id AND is_voided = FALSE
            UNION ALL
            SELECT entered_at AS ev_at, (entered_at AT TIME ZONE 'Africa/Algiers')::date AS ev_date
              FROM session_storm_entries WHERE customer_id = c.id AND is_voided = FALSE
            UNION ALL
            SELECT sold_at AS ev_at, (sold_at AT TIME ZONE 'Africa/Algiers')::date AS ev_date
              FROM session_accessory_sales WHERE customer_id = c.id AND is_voided = FALSE AND returned_at IS NULL
            UNION ALL
            SELECT visited_at AS ev_at, (visited_at AT TIME ZONE 'Africa/Algiers')::date AS ev_date
              FROM customer_visit_checkins WHERE customer_id = c.id
          ) ev
      ) v ON TRUE
     WHERE c.phone_number <> 'LEGACY-UNKNOWN'
  `);

  const todayStr = algiersTodayStr(new Date());
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const todayMidnight = Date.UTC(ty, tm - 1, td);

  const counts = {
    total: rows.length,
    visited_today: 0,
    active: 0,
    regular: 0,
    at_risk: 0,
    dormant: 0,
    new: 0,
  };

  for (const r of rows) {
    let daysSince = null;
    if (r.last_visit_at) {
      const ldStr = algiersTodayStr(new Date(r.last_visit_at));
      const [ly, lm, ld] = ldStr.split('-').map(Number);
      const lastMid = Date.UTC(ly, lm - 1, ld);
      daysSince = Math.max(0, Math.round((todayMidnight - lastMid) / (1000 * 60 * 60 * 24)));
    }
    const st = computeRetentionStatus(daysSince, r.visit_count);
    counts[st] = (counts[st] || 0) + 1;
  }

  sendSuccess(res, counts);
});

const getCustomer = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const isAdmin = req.user.role === 'admin';
  const { rows } = await db.query(
    `SELECT id, phone_number, first_name, last_name, address, profession, notes, created_by, created_at, updated_at, available_points, lifetime_points, is_pop, pop_cycle, client_type, cust_code
       FROM customers WHERE id = $1`,
    [id]
  );
  if (!rows[0]) throw AppError.notFound('Customer not found.');
  const settings = await getLoyaltySettings(db);
  const customerStats = await stats(db, rows[0].id, parseFloat(rows[0].lifetime_points) || 0, settings, {
    includeProfit: isAdmin,
  });
  const base = redactCustomerForRole(rows[0], isAdmin);
  sendSuccess(res, {
    ...base,
    available_points: parseFloat(rows[0].available_points) || 0,
    lifetime_points: parseFloat(rows[0].lifetime_points) || 0,
    tier: customerStats.tier,
    stats: customerStats,
  });
});

/**
 * GET /api/customers/:id/visits
 * Returns the customer's 360° summary metrics AND chronological visit history grouped by visit day.
 */
const getCustomerVisits = asyncHandler(async (req, res) => {
  const customerId = parseId(req.params.id, 'customer_id');
  const isAdmin = req.user.role === 'admin';

  const { rows: custRows } = await db.query(
    `SELECT id, phone_number, first_name, last_name, address, profession, notes, created_at, available_points, lifetime_points, is_pop, pop_cycle, client_type, cust_code
       FROM customers WHERE id = $1`,
    [customerId]
  );
  if (!custRows[0]) throw AppError.notFound('Customer not found.');

  const settings = await getLoyaltySettings(db);
  const ptVal = settings.point_to_dzd_value;
  const summary = await stats(db, customerId, parseFloat(custRows[0].lifetime_points) || 0, settings, {
    includeProfit: isAdmin,
  });

  const { rows: events } = await db.query(
    `SELECT * FROM (
       SELECT
         'sim' AS item_type,
         s.id AS record_id,
         s.sold_at AS occurred_at,
         s.offer_name_snapshot AS label,
         CASE WHEN s.my_ooredoo_app_installed THEN 'SIM Card · My Ooredoo App Installed' ELSE 'SIM Card' END AS detail,
         (s.selling_price_snapshot - (COALESCE(s.loyalty_redeemed_snapshot, 0) * $2::numeric)) AS amount,
         COALESCE(s.discount_snapshot, 0) AS discount_amount,
         COALESCE(s.loyalty_earned_snapshot, 0) AS points_earned,
         COALESCE(s.loyalty_redeemed_snapshot, 0) AS points_redeemed,
         st.name AS store_name,
         u.full_name AS cashier_name
       FROM session_sim_sales s
       JOIN cashier_sessions cs ON cs.id = s.session_id
       JOIN stores st ON st.id = cs.store_id
       JOIN users u ON u.id = cs.cashier_id
       WHERE s.customer_id = $1 AND s.is_voided = FALSE

       UNION ALL

       SELECT
         'storm' AS item_type,
         e.id AS record_id,
         e.entered_at AS occurred_at,
         COALESCE(e.note, 'Storm / Bundle') AS label,
         CASE WHEN e.is_pop_number THEN ('POP Cycle ' || COALESCE(e.pop_cycle::text, '')) ELSE 'Storm / Recharge' END AS detail,
         (e.amount - (COALESCE(e.loyalty_redeemed_snapshot, 0) * $2::numeric)) AS amount,
         0 AS discount_amount,
         COALESCE(e.loyalty_earned_snapshot, 0) AS points_earned,
         COALESCE(e.loyalty_redeemed_snapshot, 0) AS points_redeemed,
         st.name AS store_name,
         u.full_name AS cashier_name
       FROM session_storm_entries e
       JOIN cashier_sessions cs ON cs.id = e.session_id
       JOIN stores st ON st.id = cs.store_id
       JOIN users u ON u.id = cs.cashier_id
       WHERE e.customer_id = $1 AND e.is_voided = FALSE

       UNION ALL

       SELECT
         'accessory' AS item_type,
         a.id AS record_id,
         a.sold_at AS occurred_at,
         a.product_name_snapshot AS label,
         COALESCE(a.category_name_snapshot, 'Product') AS detail,
         (a.price_snapshot - (COALESCE(a.loyalty_redeemed_snapshot, 0) * $2::numeric)) AS amount,
         0 AS discount_amount,
         COALESCE(a.loyalty_earned_snapshot, 0) AS points_earned,
         COALESCE(a.loyalty_redeemed_snapshot, 0) AS points_redeemed,
         st.name AS store_name,
         u.full_name AS cashier_name
       FROM session_accessory_sales a
       JOIN cashier_sessions cs ON cs.id = a.session_id
       JOIN stores st ON st.id = cs.store_id
       JOIN users u ON u.id = cs.cashier_id
       WHERE a.customer_id = $1 AND a.is_voided = FALSE AND a.returned_at IS NULL

       UNION ALL

       SELECT
         'debt_repayment' AS item_type,
         r.id AS record_id,
         r.entered_at AS occurred_at,
         COALESCE(r.description, 'Debt Repayment') AS label,
         'Client Debt Repayment' AS detail,
         r.amount AS amount,
         0 AS discount_amount,
         0 AS points_earned,
         0 AS points_redeemed,
         st.name AS store_name,
         u.full_name AS cashier_name
       FROM session_debt_repayments r
       JOIN cashier_sessions cs ON cs.id = r.session_id
       JOIN stores st ON st.id = cs.store_id
       JOIN users u ON u.id = cs.cashier_id
       WHERE r.customer_id = $1 AND COALESCE(r.is_voided, FALSE) = FALSE

       UNION ALL

       SELECT
         'checkin' AS item_type,
         cv.id AS record_id,
         cv.visited_at AS occurred_at,
         COALESCE(NULLIF(cv.note, ''), 'Store Walk-In / Inquiry') AS label,
         UPPER(REPLACE(COALESCE(cv.purpose, 'inquiry'), '_', ' ')) AS detail,
         0 AS amount,
         0 AS discount_amount,
         0 AS points_earned,
         0 AS points_redeemed,
         COALESCE(st.name, 'Store Walk-In') AS store_name,
         COALESCE(u.full_name, 'Staff') AS cashier_name
       FROM customer_visit_checkins cv
       LEFT JOIN stores st ON st.id = cv.store_id
       LEFT JOIN users u ON u.id = cv.cashier_id
       WHERE cv.customer_id = $1
     ) all_ev
     ORDER BY occurred_at DESC
     LIMIT 400`,
    [customerId, ptVal]
  );

  // Group events into distinct store visits by date (YYYY-MM-DD in Africa/Algiers)
  const visitsMap = new Map();
  for (const ev of events) {
    const visitDate = algiersTodayStr(new Date(ev.occurred_at));
    if (!visitsMap.has(visitDate)) {
      visitsMap.set(visitDate, {
        visit_date: visitDate,
        started_at: ev.occurred_at,
        ended_at: ev.occurred_at,
        store_name: ev.store_name,
        cashier_name: ev.cashier_name,
        total_spent: 0,
        points_earned: 0,
        points_redeemed: 0,
        items: [],
      });
    }
    const v = visitsMap.get(visitDate);
    if (new Date(ev.occurred_at) < new Date(v.started_at)) v.started_at = ev.occurred_at;
    if (new Date(ev.occurred_at) > new Date(v.ended_at)) v.ended_at = ev.occurred_at;
    v.total_spent += parseFloat(ev.amount || 0);
    v.points_earned += parseFloat(ev.points_earned || 0);
    v.points_redeemed += parseFloat(ev.points_redeemed || 0);
    v.items.push({
      id: ev.record_id,
      type: ev.item_type,
      occurred_at: ev.occurred_at,
      label: ev.label,
      detail: ev.detail,
      amount: parseFloat(ev.amount || 0),
      discount_amount: parseFloat(ev.discount_amount || 0),
      points_earned: parseFloat(ev.points_earned || 0),
      points_redeemed: parseFloat(ev.points_redeemed || 0),
      store_name: ev.store_name,
      cashier_name: ev.cashier_name,
    });
  }

  const visitsArray = Array.from(visitsMap.values());
  const totalVisitsCount = visitsArray.length;
  visitsArray.forEach((v, idx) => {
    v.visit_number = totalVisitsCount - idx;
    v.item_count = v.items.length;
    v.is_checkin_only = v.items.every((it) => it.type === 'checkin');
  });

  const baseCustomer = redactCustomerForRole(custRows[0], isAdmin);
  sendSuccess(res, {
    customer: {
      ...baseCustomer,
      available_points: parseFloat(custRows[0].available_points) || 0,
      lifetime_points: parseFloat(custRows[0].lifetime_points) || 0,
      tier: summary.tier,
    },
    summary,
    visits: visitsArray,
  });
});

/**
 * POST /api/customers/:id/check-in
 * Logs a 1-click non-purchase visit / store inquiry for a customer (deduplicated per 4h window per store).
 */
const recordCustomerCheckIn = asyncHandler(async (req, res) => {
  const customerId = parseId(req.params.id, 'customer_id');
  const isAdmin = req.user.role === 'admin';
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  const allowedPurposes = ['inquiry', 'pop_check', 'device_support', 'price_quote', 'follow_up', 'other'];
  const rawPurpose = typeof body.purpose === 'string' ? body.purpose.trim().toLowerCase() : 'inquiry';
  const purpose = allowedPurposes.includes(rawPurpose) ? rawPurpose : 'inquiry';
  const note = parseOptionalSafeText(body.note, 'note', 500);

  let storeId = req.user.store_id || null;
  if (!storeId) {
    const { rows: uRows } = await db.query(`SELECT store_id FROM users WHERE id = $1`, [req.user.id]);
    storeId = uRows[0]?.store_id || null;
  }

  const { checkin, lifetimePoints } = await db.withTransaction(async (client) => {
    const { rows: custRows } = await client.query(
      `SELECT id, first_name, last_name, lifetime_points FROM customers WHERE id = $1 FOR UPDATE`,
      [customerId]
    );
    if (!custRows[0]) throw AppError.notFound('Customer not found.');

    // LO-03: Deduplicate check-ins so a customer cannot be checked in more than once within 4 hours at the same store
    const { rows: recent } = await client.query(
      `SELECT id, visited_at
         FROM customer_visit_checkins
        WHERE customer_id = $1
          AND store_id IS NOT DISTINCT FROM $2
          AND visited_at >= NOW() - INTERVAL '4 hours'
        ORDER BY visited_at DESC
        LIMIT 1`,
      [customerId, storeId]
    );
    if (recent[0]) {
      throw AppError.conflict(
        'Customer was already checked in at this store within the last 4 hours.',
        'DUPLICATE_CHECKIN'
      );
    }

    const { rows } = await client.query(
      `INSERT INTO customer_visit_checkins (customer_id, store_id, cashier_id, purpose, note)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [customerId, storeId, req.user.id, purpose, note]
    );

    await auditWithin(client, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'customer_visit_checkins',
      recordId: rows[0].id,
      newValues: { customer_id: customerId, store_id: storeId, purpose },
      description: `Customer #${customerId} check-in (${purpose})`,
      ip: req.clientIp,
    });

    return {
      checkin: rows[0],
      lifetimePoints: parseFloat(custRows[0].lifetime_points) || 0,
    };
  });

  const settings = await getLoyaltySettings(db);
  const updatedStats = await stats(db, customerId, lifetimePoints, settings, { includeProfit: isAdmin });

  sendCreated(
    res,
    {
      checkin,
      stats: updatedStats,
    },
    'Customer visit check-in recorded.'
  );
});

const getCustomerPurchases = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const type = req.query.type;
  if (!['sim', 'storm', 'accessory'].includes(type)) {
    throw AppError.badRequest('type must be "sim", "storm", or "accessory".', 'VALIDATION_ERROR');
  }
  const isAdmin = req.user.role === 'admin';

  const settings = await getLoyaltySettings(db);
  const ptVal = settings.point_to_dzd_value;

  let query;
  if (type === 'sim') {
    query = `SELECT s.id, s.sold_at AS at, NULL AS serial, s.offer_name_snapshot AS label,
                    (s.selling_price_snapshot - (COALESCE(s.loyalty_redeemed_snapshot, 0) * $2::numeric)) AS amount,
                    s.loyalty_earned_snapshot AS points, s.is_voided, s.void_reason,
                    u.full_name AS cashier_name, st.name AS store_name
               FROM session_sim_sales s
               JOIN cashier_sessions cs ON cs.id = s.session_id
               JOIN users u ON u.id = cs.cashier_id
               JOIN stores st ON st.id = cs.store_id
              WHERE s.customer_id = $1
              ORDER BY s.sold_at DESC LIMIT 200`;
  } else if (type === 'storm') {
    query = `SELECT e.id, e.entered_at AS at, e.note AS label,
                    (e.amount - (COALESCE(e.loyalty_redeemed_snapshot, 0) * $2::numeric)) AS amount,
                    e.loyalty_earned_snapshot AS points, e.is_voided, e.void_reason,
                    u.full_name AS cashier_name, st.name AS store_name
               FROM session_storm_entries e
               JOIN cashier_sessions cs ON cs.id = e.session_id
               JOIN users u ON u.id = cs.cashier_id
               JOIN stores st ON st.id = cs.store_id
              WHERE e.customer_id = $1
              ORDER BY e.entered_at DESC LIMIT 200`;
  } else {
    // HI-09: Never expose real_price_snapshot to non-admins
    query = `SELECT a.id, a.sold_at AS at, a.product_name_snapshot AS label, a.category_name_snapshot AS category,
                    (a.price_snapshot - (COALESCE(a.loyalty_redeemed_snapshot, 0) * $2::numeric)) AS amount,
                    a.loyalty_earned_snapshot AS points,
                    ${isAdmin ? 'COALESCE(a.unit_cost_snapshot, a.real_price_snapshot) AS real_price,' : ''}
                    a.is_voided, a.void_reason, a.returned_at,
                    u.full_name AS cashier_name, st.name AS store_name
               FROM session_accessory_sales a
               JOIN cashier_sessions cs ON cs.id = a.session_id
               JOIN users u ON u.id = cs.cashier_id
               JOIN stores st ON st.id = cs.store_id
              WHERE a.customer_id = $1
              ORDER BY a.sold_at DESC LIMIT 200`;
  }
  const { rows } = await db.query(query, [id, ptVal]);
  sendSuccess(res, rows);
});

const createCustomer = asyncHandler(async (req, res) => {
  requireFields(req.body, ['phone_number', 'first_name', 'last_name', 'address', 'profession']);
  const phone = normalizeCustomerPhone(req.body.phone_number, 'phone_number');
  const firstName = parseSafeText(req.body.first_name, 'first_name', 100);
  const lastName = parseSafeText(req.body.last_name, 'last_name', 100);
  const address = parseSafeText(req.body.address, 'address', 500);
  const profession = parseSafeText(req.body.profession, 'profession', 100);
  const notes = parseOptionalSafeText(req.body.notes, 'notes', 1000);

  let veteranPhone = null;
  if (req.body.referred_by_phone !== undefined && req.body.referred_by_phone !== null && String(req.body.referred_by_phone).trim() !== '') {
    veteranPhone = normalizeCustomerPhone(req.body.referred_by_phone, 'referred_by_phone');
    if (veteranPhone === phone) {
      throw AppError.badRequest('A customer cannot refer themselves.', 'VALIDATION_ERROR');
    }
  }

  try {
    const created = await db.withTransaction(async (client) => {
      let referredById = null;
      if (veteranPhone) {
        const { rows: refRows } = await client.query(
          'SELECT id FROM customers WHERE phone_number = $1',
          [veteranPhone]
        );
        if (refRows[0]) referredById = refRows[0].id;
      }

      const { rows } = await client.query(
        `INSERT INTO customers (phone_number, first_name, last_name, address, profession, notes, created_by, referred_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [phone, firstName, lastName, address, profession, notes, req.user.id, referredById]
      );

      await auditWithin(client, {
        userId: req.user.id,
        action: 'INSERT',
        table: 'customers',
        recordId: rows[0].id,
        newValues: {
          phone_number: phone,
          first_name: firstName,
          last_name: lastName,
          referred_by: referredById,
        },
        description: `Created customer #${rows[0].id} (${phone})`,
        ip: req.clientIp,
      });

      return rows[0];
    });

    sendCreated(res, redactCustomerForRole(created, req.user.role === 'admin'), 'Customer created.');
  } catch (err) {
    if (err.code === '23505') {
      throw AppError.conflict(`A customer with phone ${phone} already exists.`, 'CUSTOMER_PHONE_EXISTS');
    }
    throw err;
  }
});

const updateCustomer = asyncHandler(async (req, res) => {
  if (req.user.role !== 'admin') {
    throw AppError.forbidden('Only admins may directly edit customer records.', 'FORBIDDEN');
  }
  const id = parseId(req.params.id);
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const updates = {};

  if (body.phone_number !== undefined) updates.phone_number = normalizeCustomerPhone(body.phone_number, 'phone_number');
  if (body.first_name !== undefined) updates.first_name = parseSafeText(body.first_name, 'first_name', 100);
  if (body.last_name !== undefined) updates.last_name = parseSafeText(body.last_name, 'last_name', 100);
  if (body.address !== undefined) updates.address = parseSafeText(body.address, 'address', 500);
  if (body.profession !== undefined) updates.profession = parseSafeText(body.profession, 'profession', 100);
  if (body.notes !== undefined) updates.notes = parseOptionalSafeText(body.notes, 'notes', 1000);
  if (body.is_pop !== undefined) {
    updates.is_pop = body.is_pop === true || body.is_pop === 'true';
    updates.pop_marked_at = updates.is_pop ? new Date() : null;
  }
  if (body.pop_cycle !== undefined) {
    const cyc = body.pop_cycle === null || body.pop_cycle === '' ? null : Number(body.pop_cycle);
    if (cyc !== null && ![1, 8, 15, 22].includes(cyc)) {
      throw AppError.badRequest('pop_cycle must be 1, 8, 15 or 22.', 'VALIDATION_ERROR');
    }
    updates.pop_cycle = cyc;
  }

  if (body.client_type !== undefined) {
    const ct = body.client_type === null || body.client_type === '' ? null : body.client_type;
    if (ct !== null && !['regular', 'corporate'].includes(ct)) {
      throw AppError.badRequest('client_type must be "regular", "corporate" or null.', 'VALIDATION_ERROR');
    }
    updates.client_type = ct;
    if (ct === 'corporate') {
      const code = String(body.cust_code || '').trim();
      if (!/^[A-Za-z0-9._\-\/]{1,30}$/.test(code)) {
        throw AppError.badRequest('A valid cust_code is required for corporate clients.', 'VALIDATION_ERROR');
      }
      updates.cust_code = code;
    } else {
      updates.cust_code = null;
    }
  }

  if (Object.keys(updates).length === 0) {
    throw AppError.badRequest('No updateable fields provided.', 'VALIDATION_ERROR');
  }

  const setClauses = Object.keys(updates).map((k, i) => `${k} = $${i + 2}`);
  try {
    const updatedRow = await db.withTransaction(async (client) => {
      const { rows: oldRows } = await client.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [id]);
      if (!oldRows[0]) throw AppError.notFound('Customer not found.');
      const oldCustomer = oldRows[0];

      if (oldCustomer.phone_number === 'LEGACY-UNKNOWN') {
        throw AppError.badRequest('System placeholder customer cannot be edited.', 'PROTECTED_CUSTOMER');
      }

      const { rows } = await client.query(
        `UPDATE customers SET ${setClauses.join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [id, ...Object.values(updates)]
      );
      if (!rows[0]) throw AppError.notFound('Customer not found.');

      const kycFields = ['phone_number', 'first_name', 'last_name', 'address', 'profession'];
      const kycChanged = kycFields.some(
        (f) => updates[f] !== undefined && updates[f] !== oldCustomer[f]
      );
      if (kycChanged) {
        await client.query(
          `UPDATE customer_validations
              SET reviewed_by = $2, reviewed_at = NOW()
            WHERE customer_id = $1 AND status = 'valid'`,
          [id, req.user.id]
        );
      }

      const oldValues = {};
      for (const k of Object.keys(updates)) {
        oldValues[k] = oldCustomer[k];
      }

      await auditWithin(client, {
        userId: req.user.id,
        action: 'UPDATE',
        table: 'customers',
        recordId: id,
        oldValues,
        newValues: updates,
        description: `Updated customer #${id}`,
        ip: req.clientIp,
      });

      return rows[0];
    });

    sendSuccess(res, updatedRow, 200, 'Customer updated.');
  } catch (err) {
    if (err.code === '23505') {
      throw AppError.conflict('Phone number already used by another customer.', 'CUSTOMER_PHONE_EXISTS');
    }
    throw err;
  }
});

const deleteCustomer = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  const saleCount = await db.withTransaction(async (client) => {
    const { rows: existing } = await client.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [id]);
    if (!existing[0]) throw AppError.notFound('Customer not found.');
    if (existing[0].phone_number === 'LEGACY-UNKNOWN') {
      throw AppError.badRequest('System placeholder customer cannot be deleted.', 'PROTECTED_CUSTOMER');
    }

    const { rows: debtRefs } = await client.query(
      `SELECT
         EXISTS(SELECT 1 FROM session_debts WHERE customer_id = $1) AS has_debts,
         EXISTS(SELECT 1 FROM session_debt_repayments WHERE customer_id = $1) AS has_repayments`,
      [id]
    );
    if (debtRefs[0]?.has_debts || debtRefs[0]?.has_repayments) {
      throw AppError.conflict(
        'Cannot delete a customer with recorded debt or debt repayment entries.',
        'CUSTOMER_HAS_DEBTS'
      );
    }

    const { rows: countRows } = await client.query(
      `SELECT COUNT(*)::int AS sale_count FROM session_sim_sales WHERE customer_id = $1`,
      [id]
    );

    const { rowCount } = await client.query(`DELETE FROM customers WHERE id = $1`, [id]);
    if (!rowCount) throw AppError.notFound('Customer not found.');

    await auditWithin(client, {
      userId: req.user.id,
      action: 'DELETE',
      table: 'customers',
      recordId: id,
      oldValues: {
        phone_number: existing[0].phone_number,
        first_name: existing[0].first_name,
        last_name: existing[0].last_name,
        available_points: existing[0].available_points,
      },
      description: `Deleted customer #${id} (${existing[0].phone_number})`,
      ip: req.clientIp,
    });

    return countRows[0].sale_count;
  });

  sendSuccess(res, { unlinked_sales: saleCount }, 200, 'Customer deleted.');
});

const getPopReminders = asyncHandler(async (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const todayStr = algiersTodayStr(new Date());
  const [yr, mo, currentDay] = todayStr.split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(yr, mo, 0)).getUTCDate();

  let targetCycleDay = null;
  if (currentDay === lastDayOfMonth) targetCycleDay = 1;
  else if (currentDay === 7) targetCycleDay = 8;
  else if (currentDay === 14) targetCycleDay = 15;
  else if (currentDay === 21) targetCycleDay = 22;

  let cycleToQuery = targetCycleDay;
  if (req.query.cycle !== undefined && req.query.cycle !== '') {
    const parsedCycle = Number(req.query.cycle);
    if (![1, 8, 15, 22].includes(parsedCycle)) {
      throw AppError.badRequest('cycle must be 1, 8, 15, or 22.', 'VALIDATION_ERROR');
    }
    cycleToQuery = parsedCycle;
  }
  if (!cycleToQuery) return sendSuccess(res, { is_reminder_day: false, cycle_due: null, customers: [] });

  let storeFilter = null;
  if (!isAdmin) {
    storeFilter = req.user.store_id || null;
    if (!storeFilter) {
      const { rows: uRows } = await db.query('SELECT store_id FROM users WHERE id = $1', [req.user.id]);
      storeFilter = uRows[0]?.store_id || null;
    }
    if (!storeFilter) {
      return sendSuccess(res, { is_reminder_day: targetCycleDay !== null, cycle_due: cycleToQuery, customers: [] });
    }
  }

  let dayFrom = 1;
  let dayTo = 7;
  if (cycleToQuery === 8) {
    dayFrom = 8;
    dayTo = 14;
  } else if (cycleToQuery === 15) {
    dayFrom = 15;
    dayTo = 21;
  } else if (cycleToQuery === 22) {
    dayFrom = 22;
    dayTo = 31;
  }

  const params = [cycleToQuery, dayFrom, dayTo, storeFilter];
  const { rows } = await db.query(
    `SELECT DISTINCT ON (ev.id)
            ev.id, ev.first_name, ev.last_name, ev.phone_number, ev.profession,
            ${isAdmin ? 'ev.address,' : ''}
            ev.sold_at, ev.offer_name_snapshot, ev.purchase_day, ev.source, $1::int AS cycle_day
       FROM (
         SELECT c.id, c.first_name, c.last_name, c.phone_number, c.profession, c.address,
                s.sold_at, s.offer_name_snapshot, EXTRACT(DAY FROM s.sold_at)::int AS purchase_day, 'sim' AS source
           FROM session_sim_sales s
           JOIN cashier_sessions cs ON cs.id = s.session_id
           JOIN customers c ON c.id = s.customer_id
          WHERE s.is_voided = FALSE
            AND ($4::int IS NULL OR cs.store_id = $4)
            AND (s.offer_name_snapshot ILIKE '%pop%' OR s.offer_name_snapshot ILIKE '%ooredoo pop%')
            AND EXTRACT(DAY FROM s.sold_at) BETWEEN $2 AND $3
         UNION ALL
         SELECT c.id, c.first_name, c.last_name, c.phone_number, c.profession, c.address,
                e.entered_at AS sold_at, 'POP (Storm)' AS offer_name_snapshot, e.pop_cycle::int AS purchase_day, 'storm' AS source
           FROM session_storm_entries e
           JOIN cashier_sessions cs ON cs.id = e.session_id
           JOIN customers c ON c.id = e.customer_id
          WHERE e.is_voided = FALSE
            AND ($4::int IS NULL OR cs.store_id = $4)
            AND e.is_pop_number = TRUE
            AND e.pop_cycle = $1::int
            AND NOT EXISTS (
              SELECT 1 FROM session_storm_entries e2
               WHERE e2.customer_id = e.customer_id AND e2.is_voided = FALSE
                 AND e2.is_pop_number = TRUE AND e2.entered_at > e.entered_at
            )
       ) ev
      ORDER BY ev.id, ev.sold_at DESC`,
    params
  );
  sendSuccess(res, { is_reminder_day: targetCycleDay !== null, cycle_due: cycleToQuery, customers: rows });
});

const getCustomerLoyaltyLedger = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);

  const { rows } = await db.query(
    `
    SELECT
      'sale' AS record_type,
      s.id, s.sold_at AS created_at,
      s.offer_name_snapshot AS description,
      s.selling_price_snapshot AS amount,
      COALESCE(s.loyalty_earned_snapshot, 0) AS points_earned,
      COALESCE(s.loyalty_redeemed_snapshot, 0) AS points_redeemed,
      st.name AS store_name,
      u.full_name AS cashier_name
    FROM session_sim_sales s
    JOIN cashier_sessions cs ON cs.id = s.session_id
    JOIN users u ON u.id = cs.cashier_id
    JOIN stores st ON st.id = cs.store_id
    WHERE s.customer_id = $1 AND s.is_voided = FALSE

    UNION ALL

    SELECT
      'sale' AS record_type,
      e.id, e.entered_at AS created_at,
      COALESCE(e.note, 'Storm / Bundle') AS description,
      e.amount AS amount,
      COALESCE(e.loyalty_earned_snapshot, 0) AS points_earned,
      COALESCE(e.loyalty_redeemed_snapshot, 0) AS points_redeemed,
      st.name AS store_name,
      u.full_name AS cashier_name
    FROM session_storm_entries e
    JOIN cashier_sessions cs ON cs.id = e.session_id
    JOIN users u ON u.id = cs.cashier_id
    JOIN stores st ON st.id = cs.store_id
    WHERE e.customer_id = $1 AND e.is_voided = FALSE

    UNION ALL

    SELECT
      'sale' AS record_type,
      a.id, a.sold_at AS created_at,
      a.product_name_snapshot AS description,
      a.price_snapshot AS amount,
      COALESCE(a.loyalty_earned_snapshot, 0) AS points_earned,
      COALESCE(a.loyalty_redeemed_snapshot, 0) AS points_redeemed,
      st.name AS store_name,
      u.full_name AS cashier_name
    FROM session_accessory_sales a
    JOIN cashier_sessions cs ON cs.id = a.session_id
    JOIN users u ON u.id = cs.cashier_id
    JOIN stores st ON st.id = cs.store_id
    WHERE a.customer_id = $1 AND a.is_voided = FALSE AND a.returned_at IS NULL

    UNION ALL

    SELECT
      'manual' AS record_type,
      l.id, l.created_at,
      l.description,
      0 AS amount,
      CASE WHEN l.points > 0 THEN l.points ELSE 0 END AS points_earned,
      CASE WHEN l.points < 0 THEN ABS(l.points) ELSE 0 END AS points_redeemed,
      'System' AS store_name,
      'System' AS cashier_name
    FROM loyalty_ledger l
    WHERE l.customer_id = $1
      AND l.transaction_type IN (
        'manual_adjustment',
        'bonus_referral',
        'referral_reversal',
        'initial_import',
        'return_reversal',
        'void_reversal'
      )

    ORDER BY created_at DESC
    LIMIT 150
  `,
    [id]
  );

  sendSuccess(res, rows);
});

const adjustCustomerPoints = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  requireFields(req.body, ['points', 'reason']);

  const rawPoints = req.body.points;
  if (typeof rawPoints !== 'number' && typeof rawPoints !== 'string') {
    throw AppError.badRequest('Points adjustment must be a finite non-zero number.', 'VALIDATION_ERROR');
  }
  const pStr = String(rawPoints).trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(pStr)) {
    throw AppError.badRequest('Points adjustment must be a valid decimal number (max 2 decimals).', 'VALIDATION_ERROR');
  }
  const pointsDelta = Number(pStr);
  if (!Number.isFinite(pointsDelta) || pointsDelta === 0 || Math.abs(pointsDelta) > 1_000_000) {
    throw AppError.badRequest('Points adjustment must be a non-zero number within [-1000000, 1000000].', 'VALIDATION_ERROR');
  }

  const reason = parseSafeText(req.body.reason, 'reason', 500);

  const result = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT available_points, lifetime_points FROM customers WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (!rows[0]) throw AppError.notFound('Customer not found.');

    const currentAvailable = parseFloat(rows[0].available_points || 0);

    if (pointsDelta < 0 && Math.abs(pointsDelta) > currentAvailable) {
      throw AppError.badRequest(`Cannot deduct more points than the customer has (${currentAvailable} pts).`);
    }

    if (pointsDelta > 0) {
      await client.query(
        `UPDATE customers SET available_points = available_points + $1, lifetime_points = lifetime_points + $1 WHERE id = $2`,
        [pointsDelta, id]
      );
    } else {
      await client.query(`UPDATE customers SET available_points = available_points + $1 WHERE id = $2`, [
        pointsDelta,
        id,
      ]);
    }

    await client.query(
      `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description) VALUES ($1, $2, 'manual_adjustment', $3)`,
      [id, pointsDelta, `Manual Adjustment: ${reason}`]
    );

    await auditWithin(client, {
      userId: req.user.id,
      action: 'UPDATE',
      table: 'customers',
      recordId: id,
      oldValues: { available_points: currentAvailable },
      newValues: { points_delta: pointsDelta, reason },
      description: `Adjusted points by ${pointsDelta}. Reason: ${reason}`,
      ip: req.clientIp,
    });

    const { rows: updated } = await client.query('SELECT * FROM customers WHERE id = $1', [id]);
    return updated[0];
  });

  sendSuccess(res, result, 200, `Successfully adjusted points by ${pointsDelta}.`);
});

const bulkUpload = asyncHandler(async (req, res) => {
  const rows = await parseUploadedSpreadsheet(req.file);
  if (rows.length === 0) {
    throw AppError.badRequest('File is empty or invalid.', 'EMPTY_FILE');
  }

  const normalizeKey = (k) => String(k || '').toLowerCase().replace(/[\W_]+/g, '');
  const preparedRows = [];
  let skipped = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const nRow = Object.create(null);
    for (const key of Object.keys(row)) {
      const nk = normalizeKey(key);
      if (!nk || nk === '__proto__' || nk === 'constructor' || nk === 'prototype') continue;
      nRow[nk] = row[key];
    }

    const rawPhone = nRow['phone'] ?? nRow['phonenumber'] ?? nRow['téléphone'] ?? nRow['telephone'] ?? nRow['رقمالهاتف'];
    if (rawPhone === undefined || rawPhone === null || String(rawPhone).trim() === '') {
      skipped++;
      continue;
    }

    let phone;
    try {
      phone = normalizeCustomerPhone(rawPhone, 'phone_number');
    } catch {
      skipped++;
      continue;
    }

    const firstName = sanitizeFormulaText(String(nRow['firstname'] ?? nRow['prénom'] ?? nRow['prenom'] ?? nRow['الاسم'] ?? '')).slice(0, 100);
    if (!firstName) {
      skipped++;
      continue;
    }

    const lastName = sanitizeFormulaText(String(nRow['lastname'] ?? nRow['nom'] ?? nRow['اللقب'] ?? '')).slice(0, 100);
    const address = sanitizeFormulaText(String(nRow['address'] ?? nRow['adresse'] ?? nRow['العنوان'] ?? '')).slice(0, 500);
    const profession = sanitizeFormulaText(String(nRow['profession'] ?? nRow['المهنة'] ?? '')).slice(0, 100);
    const notes = sanitizeFormulaText(String(nRow['notes'] ?? nRow['ملاحظات'] ?? '')).slice(0, 1000);

    const rawPoints = nRow['points'] ?? nRow['pointsbalance'] ?? nRow['availablepoints'] ?? nRow['النقاط'];
    let points = 0;
    if (rawPoints !== undefined && rawPoints !== null && String(rawPoints).trim() !== '') {
      const pStr = String(rawPoints).trim();
      const parsedPts = Number(pStr);
      if (!/^\d+(\.\d{1,2})?$/.test(pStr) || !Number.isFinite(parsedPts) || parsedPts < 0 || parsedPts > 1_000_000) {
        throw AppError.badRequest(
          `Row ${i + 2}: initial points for ${phone} must be a finite number between 0 and 1,000,000.`,
          'VALIDATION_ERROR'
        );
      }
      points = parsedPts;
    }

    const cashierName = String(nRow['cashier'] ?? nRow['createdby'] ?? nRow['créépar'] ?? nRow['creepar'] ?? '')
      .trim()
      .toLowerCase();

    preparedRows.push({
      phone,
      firstName,
      lastName,
      address,
      profession,
      notes,
      points,
      cashierName,
    });
  }

  let insertedCount = 0;
  let updatedCount = 0;
  let initialPointsTotal = 0;

  await db.withTransaction(async (client) => {
    if (preparedRows.length > 0) {
      const { rows: users } = await client.query('SELECT id, full_name, username FROM users');
      const uniquePhones = [...new Set(preparedRows.map((r) => r.phone))].sort();

      const { rows: existingCusts } = await client.query(
        'SELECT phone_number FROM customers WHERE phone_number = ANY($1::text[]) ORDER BY phone_number FOR UPDATE',
        [uniquePhones]
      );
      const existingPhones = new Set(existingCusts.map((c) => c.phone_number));
      const seenInBatch = new Set();

      for (const item of preparedRows) {
        let createdBy = req.user.id;
        if (item.cashierName && item.cashierName !== 'system') {
          const matchedUser = users.find(
            (u) =>
              (u.full_name && u.full_name.toLowerCase() === item.cashierName) ||
              (u.username && u.username.toLowerCase() === item.cashierName)
          );
          if (matchedUser) createdBy = matchedUser.id;
        }

        const isExisting = existingPhones.has(item.phone) || seenInBatch.has(item.phone);
        seenInBatch.add(item.phone);

        // HI-16: Never overwrite created_by, available_points, or lifetime_points on existing customers!
        const { rows: upserted } = await client.query(
          `INSERT INTO customers
             (phone_number, first_name, last_name, address, profession, notes, created_by, available_points, lifetime_points)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
           ON CONFLICT (phone_number) DO UPDATE SET
             first_name = EXCLUDED.first_name,
             last_name  = COALESCE(NULLIF(EXCLUDED.last_name, ''), customers.last_name),
             address    = COALESCE(NULLIF(EXCLUDED.address, ''), customers.address),
             profession = COALESCE(NULLIF(EXCLUDED.profession, ''), customers.profession),
             notes      = COALESCE(NULLIF(EXCLUDED.notes, ''), customers.notes),
             updated_at = NOW()
           RETURNING id`,
          [
            item.phone,
            item.firstName,
            item.lastName,
            item.address,
            item.profession,
            item.notes,
            createdBy,
            isExisting ? 0 : item.points,
          ]
        );

        if (isExisting) {
          updatedCount++;
        } else {
          insertedCount++;
          if (item.points > 0 && upserted[0]) {
            initialPointsTotal += item.points;
            await client.query(
              `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description)
               VALUES ($1, $2, 'initial_import', $3)`,
              [upserted[0].id, item.points, `Initial points imported via spreadsheet (${req.file.originalname || 'file'})`]
            );
          }
        }
      }
    }

    await auditWithin(client, {
      userId: req.user.id,
      action: 'INSERT',
      table: 'customers',
      recordId: null,
      newValues: {
        inserted: insertedCount,
        updated: updatedCount,
        skipped,
        initial_points_granted: initialPointsTotal,
        filename: req.file.originalname || null,
      },
      description: `Bulk customer import (${insertedCount} inserted, ${updatedCount} updated, ${skipped} skipped)`,
      ip: req.clientIp,
    });
  });

  const totalProcessed = insertedCount + updatedCount;
  sendSuccess(
    res,
    { inserted: insertedCount, updated: updatedCount, skipped },
    200,
    `Successfully imported/updated ${totalProcessed} customers.`
  );
});

module.exports = {
  lookupByPhone,
  getRetentionOverview,
  listCustomers,
  getCustomer,
  getCustomerVisits,
  recordCustomerCheckIn,
  getCustomerPurchases,
  createCustomer,
  updateCustomer,
  deleteCustomer,
  getPopReminders,
  getCustomerLoyaltyLedger,
  adjustCustomerPoints,
  bulkUpload,
  bulkImportCustomers: bulkUpload,
};
