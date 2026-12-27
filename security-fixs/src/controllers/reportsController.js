'use strict';

const db       = require('../config/db');
const AppError = require('../utils/AppError');
const logger   = require('../utils/logger');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit, auditWithin } = require('../utils/audit');
const {
  parseDate,
  parseDateOnly,
  parseId,
  parseString,
  parsePagination,
  escapeLike,
  csvEscapeCell,
  validateAmount,
  validateDateRange,
  algiersTodayStr,
} = require('../utils/validators');
const { getPrelevementForRange, fetchManualLedger } = require('../utils/prelevement');
const { closeSessionTx, storeBalance } = require('../utils/registerLedger');

// The nightly cash sweep (financesController cron) is stored in register_expenses but it is a
// cash collection, NOT a business expense. It must never be counted as an expense (HI-14).
const SWEEP_DESC_PREFIX = 'Automatic Daily Cash Collection%';

const VALID_AUDIT_ACTIONS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'LOGIN',
  'LOGOUT',
  'SESSION_OPEN',
  'SESSION_CLOSE',
  'VOID',
  'REPORT_GENERATE',
  'STOCK_ASSIGN',
  'DEBT_REPAYMENT',
]);

// ─── Helpers ─────────────────────────────────────────────────────────────────

const num = (v) => parseFloat(v) || 0;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Ooredoo gifts ([REWARD] entries of the Side-Ledger): respects COALESCE(is_voided, FALSE) = FALSE
// via fetchManualLedger and converts loyalty points into DZD using point_to_dzd_value (MD-02).
const getManualRewards = async (from, to, ptVal = null) => {
  const [{ sums }, resolvedPtVal] = await Promise.all([
    fetchManualLedger(from, to),
    ptVal !== null && ptVal !== undefined ? Promise.resolve(ptVal) : getPtVal(),
  ]);
  const rewardPoints = Math.max(0, parseFloat(sums && sums.rewards) || 0);
  return round2(rewardPoints * resolvedPtVal);
};

/**
 * Net-profit adjustments of a period (admin scope). Optional store filter.
 *  • card_payments : customer card payments of the sessions of the period (session_card_payments, not voided).
 *                    Informational: money received by card, not in the drawer, NOT part of the net formula.
 *  • salary_cost   : salary payments recorded for the payroll month(s) in [from, to]
 *                    (cash amount + advance deducted + insurance outflow), not voided.
 *  • advances_cost : net unrecovered advances (advances minus cash repayments minus salary deductions)
 *                    for the payroll month(s) in [from, to], including both cashiers and back-office staff.
 */
const listMonthsInRange = (from, to) => {
  const out = [];
  let [y, m] = String(from).slice(0, 7).split('-').map(Number);
  const [endY, endM] = String(to).slice(0, 7).split('-').map(Number);
  while (y < endY || (y === endY && m <= endM)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
};

/**
 * Net-profit adjustments of a period (admin scope). Optional store filter.
 *  • card_payments : customer card payments of the sessions of the period (session_card_payments, not voided).
 *                    Informational: money received by card, not in the drawer, NOT part of the net formula.
 *  • salary_cost   : accrued & paid payroll cost for [from, to] (base salaries + earned SIM/Product/App/NewClient
 *                    commissions + DailyStorm/Punctuality/Looks/TopStorm/Manual bonuses − absence & manual penalties
 *                    + insurance). For partial month ranges (e.g. 1 day), fixed monthly base salaries/bonuses are
 *                    prorated by (days in slice / days in month) while daily commissions/bonuses/absences are
 *                    computed strictly for the selected dates.
 *  • advances_cost : unrecovered advances exceeding unpaid remaining salary (so advances covered by earned salary
 *                    are never double-counted).
 */
const getNetAdjustments = async (from, to, storeId = null) => {
  await ensurePayrollSchema(db);

  const cardPromise = db.query(
    `SELECT COALESCE(SUM(p.amount), 0) AS total
       FROM session_card_payments p
       JOIN cashier_sessions cs ON cs.id = p.session_id
      WHERE p.is_voided = FALSE
        AND cs.session_date BETWEEN $1 AND $2
        AND ($3::int IS NULL OR cs.store_id = $3)`,
    [from, to, storeId]
  );

  const months = listMonthsInRange(from, to);
  let totalSalaryCost = 0;
  let totalAdvancesCost = 0;

  for (const ym of months) {
    const { from: mStart, to: mNextStart } = resolveMonth(ym);
    const mEnd = addDays(mNextStart, -1);
    const daysInMonth = Math.max(1, daysBetween(mStart, mEnd));
    const sliceStart = from > mStart ? from : mStart;
    const sliceEnd = to < mEnd ? to : mEnd;
    const sliceEndExclusive = addDays(sliceEnd, 1);
    const sliceDays = Math.max(1, daysBetween(sliceStart, sliceEnd));
    const isFullMonth = (sliceStart === mStart && sliceEnd === mEnd);
    const factor = isFullMonth ? 1 : (sliceDays / daysInMonth);

    const [
      { rows: fullCashierRows },
      { rows: sliceCashierRows },
      { rows: fullStaffRows },
      { rows: sliceAbsRows },
    ] = await Promise.all([
      db.query(PAYROLL_SQL, [mStart, mNextStart]),
      isFullMonth ? Promise.resolve({ rows: [] }) : db.query(PAYROLL_SQL, [sliceStart, sliceEndExclusive]),
      storeId ? Promise.resolve({ rows: [] }) : db.query(STAFF_PAYROLL_SQL, [mStart, mNextStart]),
      isFullMonth
        ? Promise.resolve({ rows: [] })
        : db.query(
            `SELECT cashier_id, staff_id, COALESCE(SUM(amount), 0) AS amt
               FROM salary_adjustments
              WHERE is_voided = FALSE
                AND kind = 'absence'
                AND COALESCE(absence_date, (created_at AT TIME ZONE 'Africa/Algiers')::date) BETWEEN $1::date AND $2::date
              GROUP BY cashier_id, staff_id`,
            [sliceStart, sliceEnd]
          ),
    ]);

    const sliceByCashier = new Map((sliceCashierRows || []).map((r) => [r.cashier_id, r]));
    const datedAbsByCashier = new Map();
    const datedAbsByStaff = new Map();
    for (const a of sliceAbsRows || []) {
      if (a.cashier_id) datedAbsByCashier.set(a.cashier_id, parseFloat(a.amt) || 0);
      if (a.staff_id) datedAbsByStaff.set(a.staff_id, parseFloat(a.amt) || 0);
    }

    for (const r of fullCashierRows) {
      if (storeId && r.store_id !== storeId) continue;
      const fullP = shapePayroll(r);
      const paidTotal = round2(fullP.amount_paid + fullP.advance_deducted);
      const fullEarnedOrPaid = Math.max(fullP.total_salary, paidTotal);
      const fullIns = Math.max(fullP.insurance_amount || 0, fullP.insurance_paid || 0);
      const fullUnrecAdv = Math.max(0, round2(fullP.outstanding_advance - fullP.remaining_salary));

      if (isFullMonth) {
        totalSalaryCost += round2(fullEarnedOrPaid + fullIns);
        totalAdvancesCost += fullUnrecAdv;
      } else {
        const sliceRaw = sliceByCashier.get(r.cashier_id);
        const sliceP = sliceRaw ? shapePayroll(sliceRaw) : fullP;

        const variableEarned = round2(
          sliceP.sim_commission +
          sliceP.accessory_commission +
          sliceP.app_commission +
          sliceP.new_client_commission +
          sliceP.daily_storm_bonus +
          sliceP.punctuality_bonus
        );
        const fixedProrated = round2(
          (fullP.base_salary + fullP.looks_bonus + fullP.storm_bonus + fullP.manual_bonus + fullP.payment_extra) * factor
        );
        const datedAbs = round2(datedAbsByCashier.get(r.cashier_id) || 0);
        const slicePenalties = round2(
          sliceP.auto_absence_penalty + datedAbs + (fullP.manual_penalty * factor)
        );
        const extraPaidProrated = round2(Math.max(0, paidTotal - fullP.total_salary) * factor);
        const sliceIns = round2(fullIns * factor);

        const sliceSalary = Math.max(0, round2(fixedProrated + variableEarned + extraPaidProrated - slicePenalties)) + sliceIns;
        totalSalaryCost += round2(sliceSalary);
        totalAdvancesCost += round2(fullUnrecAdv * factor);
      }
    }

    for (const sr of fullStaffRows) {
      const fullS = shapeStaffPayroll(sr);
      const paidTotal = round2(fullS.amount_paid + fullS.advance_deducted);
      const fullStaffEarnedOrPaid = Math.max(fullS.total_salary, paidTotal);
      const fullIns = Math.max(fullS.insurance_amount || 0, fullS.insurance_paid || 0);
      const fullUnrecAdv = Math.max(0, round2(fullS.outstanding_advance - fullS.remaining_salary));

      if (isFullMonth) {
        totalSalaryCost += round2(fullStaffEarnedOrPaid + fullIns);
        totalAdvancesCost += fullUnrecAdv;
      } else {
        const fixedProrated = round2((fullS.base_salary + fullS.manual_bonus + fullS.payment_extra) * factor);
        const datedAbs = round2(datedAbsByStaff.get(sr.staff_id) || 0);
        const slicePenalties = round2(datedAbs + (fullS.manual_penalty * factor));
        const extraPaidProrated = round2(Math.max(0, paidTotal - fullS.total_salary) * factor);
        const sliceIns = round2(fullIns * factor);

        const sliceSalary = Math.max(0, round2(fixedProrated + extraPaidProrated - slicePenalties)) + sliceIns;
        totalSalaryCost += round2(sliceSalary);
        totalAdvancesCost += round2(fullUnrecAdv * factor);
      }
    }
  }

  const card = await cardPromise;

  return {
    card_payments: round2(parseFloat(card.rows[0]?.total) || 0),
    salary_cost:   round2(totalSalaryCost),
    advances_cost: round2(totalAdvancesCost),
  };
};

/**
 * Multi-item basket & customer receipt analytics across [from, to].
 * Groups non-voided sales by (session_id, COALESCE(customer_id, 0), date_trunc('second', sold_at/entered_at))
 * which matches `recordBatchSale` transactional checkouts as well as single-item checkouts.
 */
const getBasketMetrics = async (from, to, { storeId = null, cashierId = null, ptVal = 1 } = {}) => {
  const { rows } = await db.query(
    `WITH all_lines AS (
       SELECT s.session_id,
              COALESCE(s.customer_id, 0) AS cust_key,
              date_trunc('second', s.sold_at) AS tx_bucket,
              'sim' AS item_type,
              (s.selling_price_snapshot - COALESCE(s.loyalty_redeemed_snapshot, 0) * $4) AS net_amount
         FROM session_sim_sales s
         JOIN cashier_sessions cs ON cs.id = s.session_id
        WHERE s.is_voided = FALSE
          AND s.sold_at::date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR cs.store_id = $3)
          AND ($5::int IS NULL OR cs.cashier_id = $5)
       UNION ALL
       SELECT se.session_id,
              COALESCE(se.customer_id, 0) AS cust_key,
              date_trunc('second', se.entered_at) AS tx_bucket,
              'storm' AS item_type,
              (se.amount - COALESCE(se.loyalty_redeemed_snapshot, 0) * $4) AS net_amount
         FROM session_storm_entries se
         JOIN cashier_sessions cs ON cs.id = se.session_id
        WHERE se.is_voided = FALSE
          AND se.entered_at::date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR cs.store_id = $3)
          AND ($5::int IS NULL OR cs.cashier_id = $5)
       UNION ALL
       SELECT sa.session_id,
              COALESCE(sa.customer_id, 0) AS cust_key,
              date_trunc('second', sa.sold_at) AS tx_bucket,
              'accessory' AS item_type,
              (sa.price_snapshot - COALESCE(sa.loyalty_redeemed_snapshot, 0) * $4) AS net_amount
         FROM session_accessory_sales sa
         JOIN cashier_sessions cs ON cs.id = sa.session_id
        WHERE sa.is_voided = FALSE AND sa.returned_at IS NULL
          AND sa.sold_at::date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR cs.store_id = $3)
          AND ($5::int IS NULL OR cs.cashier_id = $5)
     ),
     baskets AS (
       SELECT session_id, cust_key, tx_bucket,
              COUNT(*)::int AS item_count,
              COALESCE(SUM(net_amount), 0) AS basket_total
         FROM all_lines
        GROUP BY session_id, cust_key, tx_bucket
     )
     SELECT COUNT(*)::int AS total_receipts,
            COALESCE(SUM(item_count), 0)::int AS total_items,
            COUNT(*) FILTER (WHERE item_count > 1)::int AS multi_item_receipts,
            COUNT(*) FILTER (WHERE item_count = 1)::int AS single_item_receipts,
            COALESCE(MAX(item_count), 0)::int AS max_basket_items,
            COALESCE(SUM(basket_total), 0) AS total_net_revenue
       FROM baskets`,
    [from, to, storeId, ptVal, cashierId]
  );

  const r = rows[0] || {};
  const totalReceipts = parseInt(r.total_receipts, 10) || 0;
  const totalItems = parseInt(r.total_items, 10) || 0;
  const multiItemReceipts = parseInt(r.multi_item_receipts, 10) || 0;
  const singleItemReceipts = parseInt(r.single_item_receipts, 10) || 0;
  const totalNetRev = parseFloat(r.total_net_revenue) || 0;

  return {
    total_receipts: totalReceipts,
    total_items: totalItems,
    multi_item_receipts: multiItemReceipts,
    single_item_receipts: singleItemReceipts,
    multi_item_pct: totalReceipts > 0 ? round2((multiItemReceipts / totalReceipts) * 100) : 0,
    avg_items_per_receipt: totalReceipts > 0 ? round2(totalItems / totalReceipts) : 0,
    avg_order_value_dzd: totalReceipts > 0 ? round2(totalNetRev / totalReceipts) : 0,
    max_basket_items: parseInt(r.max_basket_items, 10) || 0,
  };
};

/**
 * Customer traffic, walk-in check-in & conversion analytics across [from, to].
 */
const getCustomerTrafficMetrics = async (from, to, { storeId = null, cashierId = null } = {}) => {
  const [visitRes, newCustRes, bonusRes, purposeRes] = await Promise.all([
    db.query(
      `WITH purchase_events AS (
         SELECT s.customer_id, s.sold_at::date AS visit_date
           FROM session_sim_sales s
           JOIN cashier_sessions cs ON cs.id = s.session_id
          WHERE s.is_voided = FALSE AND s.customer_id IS NOT NULL
            AND s.sold_at::date BETWEEN $1 AND $2
            AND ($3::int IS NULL OR cs.store_id = $3)
            AND ($4::int IS NULL OR cs.cashier_id = $4)
         UNION ALL
         SELECT se.customer_id, se.entered_at::date AS visit_date
           FROM session_storm_entries se
           JOIN cashier_sessions cs ON cs.id = se.session_id
          WHERE se.is_voided = FALSE AND se.customer_id IS NOT NULL
            AND se.entered_at::date BETWEEN $1 AND $2
            AND ($3::int IS NULL OR cs.store_id = $3)
            AND ($4::int IS NULL OR cs.cashier_id = $4)
         UNION ALL
         SELECT sa.customer_id, sa.sold_at::date AS visit_date
           FROM session_accessory_sales sa
           JOIN cashier_sessions cs ON cs.id = sa.session_id
          WHERE sa.is_voided = FALSE AND sa.returned_at IS NULL AND sa.customer_id IS NOT NULL
            AND sa.sold_at::date BETWEEN $1 AND $2
            AND ($3::int IS NULL OR cs.store_id = $3)
            AND ($4::int IS NULL OR cs.cashier_id = $4)
       ),
       checkin_events AS (
         SELECT cv.customer_id, cv.visited_at::date AS visit_date
           FROM customer_visit_checkins cv
          WHERE cv.visited_at::date BETWEEN $1 AND $2
            AND ($3::int IS NULL OR cv.store_id = $3)
            AND ($4::int IS NULL OR cv.cashier_id = $4)
       ),
       daily_visits AS (
         SELECT customer_id, visit_date,
                BOOL_OR(is_purchase) AS had_purchase,
                BOOL_OR(is_checkin)  AS had_checkin
           FROM (
             SELECT customer_id, visit_date, TRUE AS is_purchase, FALSE AS is_checkin FROM purchase_events
             UNION ALL
             SELECT customer_id, visit_date, FALSE AS is_purchase, TRUE AS is_checkin FROM checkin_events
           ) u
          GROUP BY customer_id, visit_date
       ),
       visitor_history AS (
         SELECT dv.customer_id,
                COUNT(*)::int AS period_visits,
                EXISTS (
                  SELECT 1 FROM session_sim_sales x WHERE x.customer_id = dv.customer_id AND x.is_voided = FALSE AND x.sold_at::date < $1
                  UNION ALL
                  SELECT 1 FROM session_storm_entries x WHERE x.customer_id = dv.customer_id AND x.is_voided = FALSE AND x.entered_at::date < $1
                  UNION ALL
                  SELECT 1 FROM session_accessory_sales x WHERE x.customer_id = dv.customer_id AND x.is_voided = FALSE AND x.returned_at IS NULL AND x.sold_at::date < $1
                ) AS had_prior_history
           FROM daily_visits dv
          GROUP BY dv.customer_id
       )
       SELECT (SELECT COUNT(*)::int FROM daily_visits) AS total_visit_days,
              (SELECT COUNT(*)::int FROM daily_visits WHERE had_purchase = TRUE) AS purchase_visit_days,
              (SELECT COUNT(*)::int FROM daily_visits WHERE had_purchase = FALSE AND had_checkin = TRUE) AS inquiry_only_visit_days,
              (SELECT COUNT(*)::int FROM checkin_events) AS total_checkins_logged,
              (SELECT COUNT(*)::int FROM visitor_history) AS unique_customers_visited,
              (SELECT COUNT(*)::int FROM visitor_history WHERE period_visits > 1 OR had_prior_history = TRUE) AS returning_customers_count`,
      [from, to, storeId, cashierId]
    ),
    db.query(
      `SELECT COUNT(*)::int AS new_customers
         FROM customers c
        WHERE c.phone_number <> 'LEGACY-UNKNOWN'
          AND c.created_at::date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR c.created_by = $3)`,
      [from, to, cashierId]
    ),
    db.query(
      `SELECT COUNT(*)::int AS bonus_count,
              COALESCE(SUM(l.points), 0) AS bonus_points
         FROM loyalty_ledger l
        WHERE l.transaction_type = 'bonus_visit'
          AND l.created_at::date BETWEEN $1 AND $2
          AND (
            ($3::int IS NULL AND $4::int IS NULL)
            OR EXISTS (
              SELECT 1 FROM session_sim_sales s
                JOIN cashier_sessions cs ON cs.id = s.session_id
               WHERE s.customer_id = l.customer_id AND s.is_voided = FALSE
                 AND s.sold_at::date = l.created_at::date
                 AND ($3::int IS NULL OR cs.store_id = $3)
                 AND ($4::int IS NULL OR cs.cashier_id = $4)
              UNION ALL
              SELECT 1 FROM session_storm_entries se
                JOIN cashier_sessions cs ON cs.id = se.session_id
               WHERE se.customer_id = l.customer_id AND se.is_voided = FALSE
                 AND se.entered_at::date = l.created_at::date
                 AND ($3::int IS NULL OR cs.store_id = $3)
                 AND ($4::int IS NULL OR cs.cashier_id = $4)
              UNION ALL
              SELECT 1 FROM session_accessory_sales sa
                JOIN cashier_sessions cs ON cs.id = sa.session_id
               WHERE sa.customer_id = l.customer_id AND sa.is_voided = FALSE AND sa.returned_at IS NULL
                 AND sa.sold_at::date = l.created_at::date
                 AND ($3::int IS NULL OR cs.store_id = $3)
                 AND ($4::int IS NULL OR cs.cashier_id = $4)
            )
          )`,
      [from, to, storeId, cashierId]
    ),
    db.query(
      `SELECT cv.purpose, COUNT(*)::int AS cnt
         FROM customer_visit_checkins cv
        WHERE cv.visited_at::date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR cv.store_id = $3)
          AND ($4::int IS NULL OR cv.cashier_id = $4)
        GROUP BY cv.purpose
        ORDER BY cnt DESC`,
      [from, to, storeId, cashierId]
    ),
  ]);

  const v = visitRes.rows[0] || {};
  const totalVisitDays = parseInt(v.total_visit_days, 10) || 0;
  const purchaseVisitDays = parseInt(v.purchase_visit_days, 10) || 0;
  const inquiryOnlyVisitDays = parseInt(v.inquiry_only_visit_days, 10) || 0;
  const totalCheckinsLogged = parseInt(v.total_checkins_logged, 10) || 0;
  const uniqueVisited = parseInt(v.unique_customers_visited, 10) || 0;
  const returningCount = parseInt(v.returning_customers_count, 10) || 0;
  const newCustomers = parseInt(newCustRes.rows[0]?.new_customers, 10) || 0;

  const checkinByPurpose = {};
  for (const r of purposeRes.rows) {
    checkinByPurpose[r.purpose || 'inquiry'] = parseInt(r.cnt, 10) || 0;
  }

  return {
    total_visits: totalVisitDays,
    purchase_visits: purchaseVisitDays,
    walk_in_only_visits: inquiryOnlyVisitDays,
    walk_in_checkins_logged: totalCheckinsLogged,
    conversion_rate_pct: totalVisitDays > 0 ? round2((purchaseVisitDays / totalVisitDays) * 100) : 0,
    unique_customers_visited: uniqueVisited,
    returning_customers: returningCount,
    first_time_visitors: Math.max(0, uniqueVisited - returningCount),
    new_customers_registered: newCustomers,
    visit_bonuses_awarded: parseInt(bonusRes.rows[0]?.bonus_count, 10) || 0,
    visit_bonus_points_total: parseFloat(bonusRes.rows[0]?.bonus_points) || 0,
    checkins_by_purpose: checkinByPurpose,
  };
};

// 'YYYY-MM' -> ['YYYY-MM-01', 'YYYY-MM-<last day>']
const monthBounds = (key) => {
  const [y, m] = key.split('-').map(Number);
  const mm = String(m).padStart(2, '0');
  return [`${y}-${mm}-01`, `${y}-${mm}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`];
};

const monthKeyOf = (month) => (month instanceof Date
  ? `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, '0')}`
  : String(month).slice(0, 7));

const getPtVal = async () => {
  const { rows } = await db.query("SELECT value FROM loyalty_settings WHERE key = 'point_to_dzd_value'");
  return rows[0] ? parseFloat(rows[0].value) : 1;
};

const todayStr = () => algiersTodayStr();

const daysBetween = (from, to) => {
  if (!from || !to) return 1;
  const a = new Date(`${from}T00:00:00`);
  const b = new Date(`${to}T00:00:00`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return 1;
  return Math.round((b - a) / (1000 * 60 * 60 * 24)) + 1;
};

const validateReportDate = (raw) => {
  const date = parseDate(raw, 'date');
  if (date > todayStr()) {
    throw AppError.badRequest('Cannot generate a report for a future date.', 'FUTURE_DATE');
  }
  return date;
};

// Fetches per-session extra commissions & bonuses (App install, New CRM Client, Daily Storm > 25,000 DA, Punctuality)
const {
  ensurePayrollSchema,
  PAYROLL_SQL,
  STAFF_PAYROLL_SQL,
  shapePayroll,
  shapeStaffPayroll,
  resolveMonth,
} = require('./advancesController');
const loadSessionAppCommissions = async (sessionIds, client = db) => {
  if (!sessionIds || sessionIds.length === 0) return new Map();
  await ensurePayrollSchema(client);
  const { rows } = await client.query(
    `SELECT cs.id AS session_id,
            COALESCE(sim.app_installs, 0)::int AS app_installs,
            COALESCE(nc.clients_count, 0)::int AS new_clients_count,
            ROUND(
              COALESCE(sim.app_comm, 0) +
              CASE WHEN COALESCE(u.new_client_commission_enabled, TRUE)
                   THEN COALESCE(nc.clients_count, 0) * pt.nc_rate ELSE 0 END +
              CASE WHEN COALESCE(u.daily_storm_bonus_enabled, TRUE)
                        AND COALESCE(st.storm_sum, 0) > pt.storm_thresh
                   THEN pt.storm_bonus ELSE 0 END +
              CASE WHEN COALESCE(u.hours_bonus_enabled, TRUE)
                        AND EXTRACT(EPOCH FROM (
                              ((cs.created_at AT TIME ZONE 'Africa/Algiers')::time) -
                              (COALESCE(NULLIF(cs.shift_start_override, ''), NULLIF(u.work_start_time, ''), '08:00')::time)
                            )) / 60.0 <= pt.grace_mins
                   THEN pt.punct_bonus ELSE 0 END,
            2) AS app_commission
       FROM cashier_sessions cs
       JOIN users u ON u.id = cs.cashier_id
       LEFT JOIN LATERAL (
         SELECT
           COALESCE((SELECT h.app_install_commission FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 0) AS app_rate,
           COALESCE((SELECT h.new_client_commission FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 0) AS nc_rate,
           COALESCE((SELECT h.daily_storm_threshold FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 25000) AS storm_thresh,
           COALESCE((SELECT h.daily_storm_bonus FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 0) AS storm_bonus,
           COALESCE((SELECT h.punctuality_daily_bonus FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 0) AS punct_bonus,
           COALESCE((SELECT h.punctuality_grace_minutes FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 15) AS grace_mins
       ) pt ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE ss.is_voided = FALSE AND ss.my_ooredoo_app_installed)::int AS app_installs,
                SUM(
                  CASE WHEN ss.is_voided = FALSE AND ss.my_ooredoo_app_installed AND COALESCE(u.app_commission_enabled, TRUE)
                       THEN (CASE WHEN COALESCE(ss.app_commission_snapshot, 0) > 0 THEN ss.app_commission_snapshot ELSE pt.app_rate END)
                       ELSE 0 END
                ) AS app_comm
           FROM session_sim_sales ss
          WHERE ss.session_id = cs.id
       ) sim ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS clients_count
           FROM customers c
           LEFT JOIN customer_validations cv ON cv.customer_id = c.id
          WHERE c.created_by = cs.cashier_id
            AND (c.created_at AT TIME ZONE 'Africa/Algiers')::date = cs.session_date
            AND c.phone_number <> 'LEGACY-UNKNOWN'
            AND c.phone_number ~ '^\+?[0-9]{8,15}$'
            AND COALESCE(cv.status, 'pending') <> 'invalid'
            AND (
              cv.status = 'valid'
              OR EXISTS (SELECT 1 FROM session_sim_sales s WHERE s.customer_id = c.id AND s.is_voided = FALSE)
              OR EXISTS (SELECT 1 FROM session_storm_entries s WHERE s.customer_id = c.id AND s.is_voided = FALSE)
              OR EXISTS (SELECT 1 FROM session_accessory_sales s WHERE s.customer_id = c.id AND s.is_voided = FALSE AND s.returned_at IS NULL)
            )
       ) nc ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(se.amount), 0) AS storm_sum
           FROM session_storm_entries se
          WHERE se.session_id = cs.id AND se.is_voided = FALSE
       ) st ON TRUE
      WHERE cs.id = ANY($1::int[])`,
    [sessionIds]
  );
  return new Map(rows.map((r) => [
    r.session_id,
    {
      app_installs: parseInt(r.app_installs, 10) || 0,
      new_clients_count: parseInt(r.new_clients_count, 10) || 0,
      app_commission: parseFloat(r.app_commission) || 0,
    },
  ]));
};

const mapSession = (row, ptVal = 1, appInfo = { app_installs: 0, app_commission: 0 }) => {
  const loyaltyPts = parseFloat(row.loyalty_points_redeemed) || 0;
  const loyaltyDiscountDzd = round2(loyaltyPts * ptVal);
  const simProfitRaw = parseFloat(row.sim_total_profit) || 0;
  const accProfitRaw = parseFloat(row.accessories_total_profit) || 0;
  const baseBenefit = parseFloat(row.total_cashier_benefit) || 0;
  const appComm = parseFloat(appInfo.app_commission) || 0;

  return {
    session_id:                     row.session_id,
    cashier_id:                     row.cashier_id,
    cashier_name:                   row.cashier_name,
    store_id:                       row.store_id,
    store_name:                     row.store_name,
    session_date:                   row.session_date,
    opening_cash:                   parseFloat(row.opening_cash) || 0,
    sim_units_sold:                 parseInt(row.sim_units_sold, 10) || 0,
    sim_total_real_price:           parseFloat(row.sim_total_real_price) || 0,
    sim_total_selling_price:        parseFloat(row.sim_total_selling_price) || 0,
    sim_total_points:               parseInt(row.sim_total_points, 10) || 0,
    sim_total_commission:           parseFloat(row.sim_total_commission) || 0,
    sim_total_profit:               simProfitRaw,
    app_installs:                   parseInt(appInfo.app_installs, 10) || 0,
    app_total_commission:           appComm,
    storm_total:                    parseFloat(row.storm_total) || 0,
    accessories_total:              parseFloat(row.accessories_total) || 0,
    accessories_total_real_price:   parseFloat(row.accessories_total_real_price) || 0,
    accessories_total_commission:   parseFloat(row.accessories_total_commission) || 0,
    accessories_total_profit:       accProfitRaw,
    debt_total:                     parseFloat(row.debt_total) || 0,
    expected_register_cash:         parseFloat(row.expected_register_cash) || 0,
    total_cashier_benefit:          round2(baseBenefit + appComm),
    loyalty_points_redeemed:        loyaltyPts,
    loyalty_discount_dzd:           loyaltyDiscountDzd,
    loyalty_driven_revenue:         parseFloat(row.loyalty_driven_revenue) || 0,
    gross_profit_before_loyalty:    round2(simProfitRaw + accProfitRaw),
    gross_profit:                   round2(simProfitRaw + accProfitRaw - loyaltyDiscountDzd),
  };
};

const decorate = (row, ptVal = 1) => {
  if (!row) return row;
  const sellingPrice = parseFloat(row.total_selling_price) || 0;
  const storm        = parseFloat(row.total_storm) || 0;
  const accessories  = parseFloat(row.total_accessories) || 0;
  const simRealPrice = parseFloat(row.total_real_price) || 0;
  const commissions  = parseFloat(row.total_commissions) || 0;
  const storedProfit = parseFloat(row.gross_profit) || 0;
  const loyaltyPts   = parseFloat(row.loyalty_points_redeemed) || 0;
  const loyaltyDisc  = round2(loyaltyPts * ptVal);

  const snap = row.snapshot || {};
  const sessions = Array.isArray(snap.sessions) ? snap.sessions : [];
  const accRealFromSessions = sessions.reduce(
    (s, sess) => s + (parseFloat(sess.accessories_total_real_price) || 0),
    0
  );
  const accessoriesRealPrice =
    snap.total_accessories_real !== undefined
      ? parseFloat(snap.total_accessories_real) || 0
      : round2(accRealFromSessions);
  const totalCogs = round2(simRealPrice + accessoriesRealPrice);

  // New reports store gross_profit with loyalty_discount_dzd already deducted and set `snap.loyalty_deducted_from_profit = true`.
  // Legacy reports stored gross_profit before loyalty discount; deduct loyaltyDisc here so all reports are consistent.
  const alreadyDeducted = snap.loyalty_deducted_from_profit === true;
  const grossProfit = alreadyDeducted ? round2(storedProfit) : round2(storedProfit - loyaltyDisc);
  const grossProfitBeforeLoyalty = alreadyDeducted
    ? round2(snap.gross_profit_before_loyalty ?? (storedProfit + loyaltyDisc))
    : round2(storedProfit);

  const total_revenue = round2(sellingPrice + storm + accessories);
  const net_revenue   = round2(total_revenue - loyaltyDisc);
  const margin_pct    = total_revenue > 0 ? (grossProfit / total_revenue) * 100 : 0;

  // Ensure snapshot.register.cash_amount reflects expected session cash if legacy store_register_state was 0
  const sessionsExpectedCash = round2(
    sessions.reduce((s, sess) => s + (parseFloat(sess.expected_register_cash) || 0), 0)
  );
  let decoratedSnapshot = snap;
  if (snap && sessions.length > 0) {
    const curRegCash = parseFloat(snap.register?.cash_amount ?? snap.register_cash?.cash_amount) || 0;
    if (curRegCash === 0 && sessionsExpectedCash > 0) {
      decoratedSnapshot = {
        ...snap,
        register: {
          ...(snap.register || {}),
          cash_amount: sessionsExpectedCash,
        },
      };
    }
  }

  return {
    ...row,
    snapshot: decoratedSnapshot,
    total_real_price:            simRealPrice,
    sim_real_price:              simRealPrice,
    accessories_real_price:      accessoriesRealPrice,
    total_cogs:                  totalCogs,
    total_selling_price:         sellingPrice,
    total_storm:                 storm,
    total_accessories:           accessories,
    total_commissions:           commissions,
    total_debts:                 parseFloat(row.total_debts) || 0,
    gross_profit_before_loyalty: grossProfitBeforeLoyalty,
    gross_profit:                grossProfit,
    total_revenue,
    net_revenue,
    margin_pct,
    loyalty_points_redeemed:     loyaltyPts,
    loyalty_discount_dzd:        loyaltyDisc,
    loyalty_driven_revenue:      parseFloat(row.loyalty_driven_revenue) || 0,
  };
};

// ─── GET /api/reports/preview?date=YYYY-MM-DD ───────────────────────────────

const previewDailyReport = asyncHandler(async (req, res) => {
  await ensurePayrollSchema();
  const date = validateReportDate(req.query.date || todayStr());
  const ptVal = await getPtVal();

  const { rows: allSessions } = await db.query(
    `SELECT cs.id AS session_id, cs.status, cs.cashier_id, cs.store_id, cs.session_date,
            cs.opening_cash, cs.closed_at, u.full_name AS cashier_name, s.name AS store_name
     FROM cashier_sessions cs JOIN users u ON u.id = cs.cashier_id JOIN stores s ON s.id = cs.store_id
     WHERE cs.session_date = $1 ORDER BY cs.store_id, u.full_name`, [date]
  );

  const { rows: closedSessionTotals } = await db.query(
    `SELECT v.* FROM v_session_live_totals v JOIN cashier_sessions cs ON cs.id = v.session_id WHERE cs.session_date = $1 AND cs.status = 'closed'`, [date]
  );

  const closedSessionIds = closedSessionTotals.map((t) => t.session_id);
  const appCommMap = await loadSessionAppCommissions(closedSessionIds);

  const { rows: existingReports } = await db.query(`SELECT store_id FROM daily_reports WHERE report_date = $1`, [date]);
  const existingByStore = new Set(existingReports.map((r) => r.store_id));

  const storeMap = new Map();
  for (const t of closedSessionTotals) {
    if (!storeMap.has(t.store_id)) {
      storeMap.set(t.store_id, {
        store_id: t.store_id, store_name: t.store_name, already_generated: existingByStore.has(t.store_id),
        sessions_included: 0, total_sim_units: 0, total_real_price: 0, total_accessories_real: 0,
        total_selling_price: 0, total_storm: 0, total_accessories: 0, total_debts: 0, total_commissions: 0,
        app_installs: 0, app_total_commission: 0,
        total_sim_profit: 0, total_accessories_profit: 0,
        loyalty_points_redeemed: 0, loyalty_driven_revenue: 0,
      });
    }
    const s = storeMap.get(t.store_id);
    const appInfo = appCommMap.get(t.session_id) || { app_installs: 0, app_commission: 0 };
    s.sessions_included        += 1;
    s.total_sim_units          += parseInt(t.sim_units_sold, 10) || 0;
    s.total_real_price         += parseFloat(t.sim_total_real_price) || 0;
    s.total_accessories_real   += parseFloat(t.accessories_total_real_price) || 0;
    s.total_selling_price      += parseFloat(t.sim_total_selling_price) || 0;
    s.total_storm              += parseFloat(t.storm_total) || 0;
    s.total_accessories        += parseFloat(t.accessories_total) || 0;
    s.total_debts              += parseFloat(t.debt_total) || 0;
    s.total_commissions        += (parseFloat(t.total_cashier_benefit) || 0) + appInfo.app_commission;
    s.app_installs             += appInfo.app_installs;
    s.app_total_commission     += appInfo.app_commission;
    s.total_sim_profit         += parseFloat(t.sim_total_profit) || 0;
    s.total_accessories_profit += parseFloat(t.accessories_total_profit) || 0;
    s.loyalty_points_redeemed  += parseFloat(t.loyalty_points_redeemed) || 0;
    s.loyalty_driven_revenue   += parseFloat(t.loyalty_driven_revenue) || 0;
  }

  const { rows: stores } = await db.query(`SELECT id, name FROM stores WHERE is_active = TRUE ORDER BY id`);
  for (const s of stores) {
    if (!storeMap.has(s.id) && existingByStore.has(s.id)) {
      storeMap.set(s.id, {
        store_id: s.id, store_name: s.name, already_generated: true, sessions_included: 0, total_sim_units: 0,
        total_real_price: 0, total_accessories_real: 0, total_selling_price: 0,
        total_storm: 0, total_accessories: 0, total_debts: 0, total_commissions: 0,
        app_installs: 0, app_total_commission: 0,
        total_sim_profit: 0, total_accessories_profit: 0, loyalty_points_redeemed: 0, loyalty_driven_revenue: 0,
      });
    }
  }

  const stores_summary = Array.from(storeMap.values()).map((s) => {
    const loyaltyDiscountDzd = round2(s.loyalty_points_redeemed * ptVal);
    const grossBeforeLoyalty = round2(s.total_sim_profit + s.total_accessories_profit);
    const grossProfit = round2(grossBeforeLoyalty - loyaltyDiscountDzd);
    const totalRevenue = round2(s.total_selling_price + s.total_storm + s.total_accessories);
    return {
      ...s,
      total_cogs: round2(s.total_real_price + s.total_accessories_real),
      loyalty_discount_dzd: loyaltyDiscountDzd,
      total_revenue: totalRevenue,
      net_revenue: round2(totalRevenue - loyaltyDiscountDzd),
      gross_profit_before_loyalty: grossBeforeLoyalty,
      // PROFIT = SIM profit + product profit - loyalty discount (Prélèvement is global, see `prelevement` below)
      gross_profit: grossProfit,
    };
  });

  const open_sessions    = allSessions.filter((s) => s.status === 'open');
  const closed_sessions  = allSessions.filter((s) => s.status === 'closed');
  const generatable_stores = stores_summary.filter((s) => !s.already_generated && s.sessions_included > 0);

  // Prélèvement = tiered calculation on the manual recharges (getManualLedger) of that day.
  const prelevementInfo = await getPrelevementForRange(date, date);

  // Ooredoo gifts of that day ([REWARD], manual + automatic) are added to the day's profit (converted to DZD via ptVal — MD-02).
  const manualRewards = await getManualRewards(date, date, ptVal);
  const stores_gross_profit = round2(stores_summary.reduce((sum, s) => sum + s.gross_profit, 0));

  sendSuccess(res, {
    date, today: todayStr(),
    manual_rewards: manualRewards, stores_gross_profit, day_profit: round2(stores_gross_profit + manualRewards),
    manual_recharges: prelevementInfo.manual_recharges, prelevement: prelevementInfo.prelevement, open_sessions, closed_sessions: closed_sessions.length, blocking_open_sessions: open_sessions.length,
    stores_summary, can_generate: generatable_stores.length > 0, generatable_count: generatable_stores.length,
    already_generated_count: stores_summary.filter((s) => s.already_generated).length,
  });
});

// ─── POST /api/reports/generate ──────────────────────────────────────────────

const generateDailyReport = asyncHandler(async (req, res) => {
  await ensurePayrollSchema();
  const date = validateReportDate(req.body.date || todayStr());
  const ptVal = await getPtVal();

  const result = await db.withTransaction(async (client) => {
    const { rows: openSessions } = await client.query(`SELECT cs.id, u.full_name AS cashier_name, s.name AS store_name FROM cashier_sessions cs JOIN users u ON u.id = cs.cashier_id JOIN stores s ON s.id = cs.store_id WHERE cs.session_date = $1 AND cs.status = 'open'`, [date]);

    if (openSessions.length > 0) {
      if (!req.body.force_close_open_sessions) {
        const list = openSessions.map((s) => `${s.cashier_name} (${s.store_name})`).join(', ');
        throw AppError.conflict(`Cannot generate report: ${openSessions.length} session(s) still open — ${list}.`, 'OPEN_SESSIONS_BLOCKING');
      }
      const counted = req.body.closing_cash_by_session && typeof req.body.closing_cash_by_session === 'object'
        ? req.body.closing_cash_by_session
        : {};
      for (const os of openSessions) {
        const key = String(os.id);
        const raw = Object.hasOwn(counted, key) ? counted[key] : undefined;
        const closingCash = raw === undefined || raw === null || raw === ''
          ? null
          : validateAmount(raw, {
              min: 0,
              max: 9999999999.99,
              decimals_allowed: 2,
              fieldName: `closing_cash_by_session[${os.id}]`,
            });
        await closeSessionTx(client, os.id, req.user.id, { closingCash });
        await auditWithin(client, {
          userId: req.user.id,
          action: 'SESSION_CLOSE',
          table: 'cashier_sessions',
          recordId: os.id,
          description: `Force-closed during report generation for ${date}`,
          ip: req.clientIp,
        });
      }
    }

    const { rows: sessionTotals } = await client.query(`SELECT v.* FROM v_session_live_totals v JOIN cashier_sessions cs ON cs.id = v.session_id WHERE cs.session_date = $1 AND cs.status = 'closed'`, [date]);
    if (sessionTotals.length === 0) throw AppError.badRequest(`No closed sessions exist for ${date}. Nothing to report.`, 'NO_SESSIONS');

    const { rows: poolRows } = await client.query(`SELECT available_balance, available_bonus, available_points, updated_at FROM global_pool_state WHERE COALESCE(is_voided, FALSE) = FALSE ORDER BY id DESC LIMIT 1`);
    const globalPool = poolRows[0] || { available_balance: 0, available_bonus: 0, available_points: 0 };
    const sessionIds = sessionTotals.map((s) => s.session_id);
    const appCommMap = await loadSessionAppCommissions(sessionIds, client);

    const [ { rows: simSales }, { rows: stormEntries }, { rows: accessorySales }, { rows: debts } ] = await Promise.all([
      client.query(
        `SELECT s.id, s.session_id, s.offer_id, s.offer_name_snapshot, s.real_price_snapshot, s.selling_price_snapshot,
                s.commission_points_snapshot, s.commission_snapshot, s.my_ooredoo_app_installed, s.app_commission_snapshot,
                s.customer_id, (c.first_name || ' ' || c.last_name) AS customer_name, c.phone_number AS customer_phone,
                s.loyalty_earned_snapshot, s.loyalty_redeemed_snapshot, s.is_voided, s.void_reason, s.sold_at
           FROM session_sim_sales s
           LEFT JOIN customers c ON c.id = s.customer_id
          WHERE s.session_id = ANY($1::int[])
          ORDER BY s.sold_at, s.id`,
        [sessionIds]
      ),
      client.query(
        `SELECT se.id, se.session_id, se.amount, se.note, se.is_voided, se.void_reason,
                se.customer_id, (c.first_name || ' ' || c.last_name) AS customer_name, c.phone_number AS customer_phone,
                se.loyalty_earned_snapshot, se.loyalty_redeemed_snapshot, se.entered_at
           FROM session_storm_entries se
           LEFT JOIN customers c ON c.id = se.customer_id
          WHERE se.session_id = ANY($1::int[])
          ORDER BY se.entered_at, se.id`,
        [sessionIds]
      ),
      client.query(
        `SELECT sa.id, sa.session_id, sa.product_id, sa.product_name_snapshot, sa.category_name_snapshot,
                sa.price_snapshot, sa.real_price_snapshot, sa.commission_snapshot,
                sa.customer_id, (c.first_name || ' ' || c.last_name) AS customer_name, c.phone_number AS customer_phone,
                sa.loyalty_earned_snapshot, sa.loyalty_redeemed_snapshot, sa.is_voided, sa.void_reason, sa.sold_at
           FROM session_accessory_sales sa
           LEFT JOIN customers c ON c.id = sa.customer_id
          WHERE sa.session_id = ANY($1::int[])
          ORDER BY sa.sold_at, sa.id`,
        [sessionIds]
      ),
      client.query(
        `SELECT sd.id, sd.session_id, sd.amount, sd.description, sd.is_voided, sd.void_reason,
                sd.customer_id, (c.first_name || ' ' || c.last_name) AS customer_name, c.phone_number AS customer_phone,
                sd.entered_at
           FROM session_debts sd
           LEFT JOIN customers c ON c.id = sd.customer_id
          WHERE sd.session_id = ANY($1::int[])
          ORDER BY sd.entered_at, sd.id`,
        [sessionIds]
      ),
    ]);

    const groupBy = (rows) => { const map = new Map(); for (const r of rows) { if (!map.has(r.session_id)) map.set(r.session_id, []); map.get(r.session_id).push(r); } return map; };
    const simBySession = groupBy(simSales); const stormBySession = groupBy(stormEntries); const accBySession = groupBy(accessorySales); const debtBySession = groupBy(debts);

    const sessionsByStore = new Map();
    for (const s of sessionTotals) { if (!sessionsByStore.has(s.store_id)) sessionsByStore.set(s.store_id, []); sessionsByStore.get(s.store_id).push(s); }

    const generated = []; const skipped = [];

    for (const [storeId, sList] of sessionsByStore) {
      const { rows: existing } = await client.query(`SELECT id FROM daily_reports WHERE report_date = $1 AND store_id = $2`, [date, storeId]);
      if (existing[0]) { skipped.push({ store_id: storeId, reason: 'already_generated' }); continue; }

      let total_sim_units = 0, total_real_price = 0, total_selling_price = 0, total_points = 0, total_storm = 0, total_accessories = 0;
      let total_accessories_real = 0, total_debts = 0, total_commissions = 0, total_sim_profit = 0, total_accessory_profit = 0;
      let total_loyalty_pts = 0, total_loyalty_rev = 0, sessions_expected_cash = 0;

      const enrichedSessions = sList.map((s) => {
        const appInfo = appCommMap.get(s.session_id) || { app_installs: 0, app_commission: 0 };
        total_sim_units        += parseInt(s.sim_units_sold, 10) || 0;
        total_real_price       += parseFloat(s.sim_total_real_price) || 0;
        total_selling_price    += parseFloat(s.sim_total_selling_price) || 0;
        total_points           += parseInt(s.sim_total_points, 10) || 0;
        total_storm            += parseFloat(s.storm_total) || 0;
        total_accessories      += parseFloat(s.accessories_total) || 0;
        total_accessories_real += parseFloat(s.accessories_total_real_price) || 0;
        total_debts            += parseFloat(s.debt_total) || 0;
        total_commissions      += (parseFloat(s.total_cashier_benefit) || 0) + appInfo.app_commission;
        total_sim_profit       += parseFloat(s.sim_total_profit) || 0;
        total_accessory_profit += parseFloat(s.accessories_total_profit) || 0;
        total_loyalty_pts      += parseFloat(s.loyalty_points_redeemed) || 0;
        total_loyalty_rev      += parseFloat(s.loyalty_driven_revenue) || 0;
        sessions_expected_cash += parseFloat(s.expected_register_cash) || 0;

        return {
          ...mapSession(s, ptVal, appInfo),
          sim_sales: simBySession.get(s.session_id) || [],
          storm_entries: stormBySession.get(s.session_id) || [],
          accessory_sales: accBySession.get(s.session_id) || [],
          debts: debtBySession.get(s.session_id) || [],
        };
      });

      const loyalty_discount_dzd = round2(total_loyalty_pts * ptVal);
      const gross_profit_before_loyalty = round2(total_sim_profit + total_accessory_profit);
      // PROFIT = SIM profit + product profit - loyalty discount redeemed
      const gross_profit = round2(gross_profit_before_loyalty - loyalty_discount_dzd);

      const ledgerBalance = await storeBalance(client, storeId);
      const register = {
        cash_amount: round2(sessions_expected_cash),
        ledger_balance: round2(ledgerBalance),
        updated_at: new Date().toISOString(),
      };
      const snapshot = {
        sessions: enrichedSessions,
        global_pool: globalPool,
        register,
        total_accessories_real: round2(total_accessories_real),
        total_cogs: round2(total_real_price + total_accessories_real),
        gross_profit_before_loyalty,
        loyalty_discount_dzd,
        loyalty_deducted_from_profit: true,
      };

      const { rows: reportRows } = await client.query(
        `INSERT INTO daily_reports
           (report_date, store_id, created_by, total_sim_units, total_real_price, total_selling_price, total_points, total_storm, total_accessories, total_debts, total_commissions, gross_profit, loyalty_points_redeemed, loyalty_driven_revenue, snapshot)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
        [ date, storeId, req.user.id, total_sim_units, total_real_price, total_selling_price, total_points, total_storm, total_accessories, total_debts, total_commissions, gross_profit, total_loyalty_pts, total_loyalty_rev, JSON.stringify(snapshot) ]
      );

      await auditWithin(client, { userId: req.user.id, action: 'REPORT_GENERATE', table: 'daily_reports', recordId: reportRows[0].id, newValues: { date, store_id: storeId, gross_profit }, ip: req.clientIp });
      generated.push(reportRows[0]);
    }

    if (generated.length === 0) throw AppError.conflict('Reports for this date have already been generated.', 'ALREADY_GENERATED');
    return { date, generated: generated.map(r => decorate(r, ptVal)), skipped };
  });

  sendCreated(res, result, 'Daily reports generated successfully.');
});

// ─── GET /api/reports ────────────────────────────────────────────────────────

const getReports = asyncHandler(async (req, res) => {
  const conditions = []; const params = [];
  if (req.query.from && req.query.to) {
    const { from, to } = validateDateRange(req.query.from, req.query.to);
    params.push(from); conditions.push(`d.report_date >= $${params.length}`);
    params.push(to);   conditions.push(`d.report_date <= $${params.length}`);
  } else {
    if (req.query.from) { params.push(parseDate(req.query.from, 'from')); conditions.push(`d.report_date >= $${params.length}`); }
    if (req.query.to)   { params.push(parseDate(req.query.to, 'to'));     conditions.push(`d.report_date <= $${params.length}`); }
  }
  if (req.query.store_id) { params.push(parseId(req.query.store_id, 'store_id')); conditions.push(`d.store_id = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const { limit, offset } = parsePagination(req.query);
  params.push(limit, offset);

  const ptVal = await getPtVal();
  const { rows } = await db.query(
    `SELECT d.*, s.name AS store_name, u.username AS generated_by, u.full_name AS generated_by_name
     FROM daily_reports d JOIN stores s ON s.id = d.store_id JOIN users u ON u.id = d.created_by
     ${where} ORDER BY d.report_date DESC, d.store_id ASC LIMIT $${params.length - 1} OFFSET $${params.length}`, params
  );
  sendSuccess(res, rows.map(r => decorate(r, ptVal)));
});

// ─── GET /api/reports/:id ────────────────────────────────────────────────────

const getReportById = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const ptVal = await getPtVal();
  const { rows } = await db.query(`SELECT d.*, s.name AS store_name, u.username AS generated_by, u.full_name AS generated_by_name FROM daily_reports d JOIN stores s ON s.id = d.store_id JOIN users u ON u.id = d.created_by WHERE d.id = $1`, [id]);
  if (!rows[0]) throw AppError.notFound('Report not found.');
  sendSuccess(res, decorate(rows[0], ptVal));
});

// ─── GET /api/reports/range ──────────────────────────────────────────────────

const ZERO_METRICS = () => ({
  sim_units_sold: 0, sim_total_real_price: 0, sim_total_selling_price: 0, sim_total_points: 0, sim_total_commission: 0,
  app_installs: 0, app_total_commission: 0,
  storm_total: 0, prelevement: 0,
  accessories_units_sold: 0, accessories_total_selling: 0, accessories_total_real: 0, accessories_total_commission: 0,
  total_commissions: 0, total_revenue: 0, net_revenue: 0,
  debt_total: 0, cashier_advance_total: 0, cashier_repayment_total: 0, register_expense_total: 0,
  register_expense_by_category: { utility: 0, inventory: 0, other: 0 },
  sim_loyalty_pts: 0, storm_loyalty_pts: 0, acc_loyalty_pts: 0,
  sim_loyalty_discount_dzd: 0, storm_loyalty_discount_dzd: 0, acc_loyalty_discount_dzd: 0,
  sim_profit_before_loyalty: 0, accessory_profit_before_loyalty: 0, gross_profit_before_loyalty: 0,
  sim_profit: 0, accessory_profit: 0, gross_profit: 0, net_profit: 0,
  manual_recharges: 0, manual_rewards: 0, card_payments_total: 0, salary_cost_total: 0, advances_cost_total: 0,
  loyalty_points_redeemed: 0, loyalty_discount_dzd: 0, loyalty_driven_revenue: 0,
});

const accumulate = (dst, src) => {
  dst.sim_units_sold += src.sim_units_sold;
  dst.sim_total_real_price += src.sim_total_real_price;
  dst.sim_total_selling_price += src.sim_total_selling_price;
  dst.sim_total_points += src.sim_total_points;
  dst.sim_total_commission += src.sim_total_commission;
  dst.app_installs += src.app_installs || 0;
  dst.app_total_commission += src.app_total_commission || 0;
  dst.storm_total += src.storm_total;
  dst.accessories_units_sold += src.accessories_units_sold || 0;
  dst.accessories_total_selling += src.accessories_total_selling;
  dst.accessories_total_real += src.accessories_total_real;
  dst.accessories_total_commission += src.accessories_total_commission;
  dst.debt_total += src.debt_total;
  dst.cashier_advance_total += src.cashier_advance_total;
  dst.cashier_repayment_total += src.cashier_repayment_total;
  dst.register_expense_total += src.register_expense_total;
  dst.register_expense_by_category.utility += src.register_expense_by_category.utility;
  dst.register_expense_by_category.inventory += src.register_expense_by_category.inventory;
  dst.register_expense_by_category.other += src.register_expense_by_category.other;
  dst.sim_loyalty_pts += src.sim_loyalty_pts || 0;
  dst.storm_loyalty_pts += src.storm_loyalty_pts || 0;
  dst.acc_loyalty_pts += src.acc_loyalty_pts || 0;
  dst.sim_loyalty_discount_dzd += src.sim_loyalty_discount_dzd || 0;
  dst.storm_loyalty_discount_dzd += src.storm_loyalty_discount_dzd || 0;
  dst.acc_loyalty_discount_dzd += src.acc_loyalty_discount_dzd || 0;
  dst.loyalty_points_redeemed += src.loyalty_points_redeemed;
  dst.loyalty_discount_dzd += src.loyalty_discount_dzd;
  dst.loyalty_driven_revenue += src.loyalty_driven_revenue;
};

const finalizeProfit = (m) => {
  m.total_commissions = round2((m.sim_total_commission || 0) + (m.accessories_total_commission || 0));
  m.total_revenue = round2((m.sim_total_selling_price || 0) + (m.storm_total || 0) + (m.accessories_total_selling || 0));
  m.net_revenue = round2(m.total_revenue - (m.loyalty_discount_dzd || 0));

  m.sim_profit_before_loyalty = round2(m.sim_total_points + m.sim_total_selling_price - m.sim_total_real_price);
  m.accessory_profit_before_loyalty = round2(m.accessories_total_selling - m.accessories_total_real);

  m.sim_profit = round2(m.sim_profit_before_loyalty - (m.sim_loyalty_discount_dzd || 0));
  m.accessory_profit = round2(m.accessory_profit_before_loyalty - (m.acc_loyalty_discount_dzd || 0));

  // PROFIT = SIM profit + product profit + Ooredoo gifts ([REWARD], manual + automatic) - loyalty discounts redeemed.
  // manual_rewards is only set on the global `totals`; per store / per cashier it stays 0.
  m.gross_profit_before_loyalty = round2(
    m.sim_profit_before_loyalty + m.accessory_profit_before_loyalty + (m.manual_rewards || 0)
  );
  m.gross_profit = round2(m.gross_profit_before_loyalty - (m.loyalty_discount_dzd || 0));

  // NET = gross profit - expenses - (salaries for the payroll month + unrecovered advances).
  m.net_profit = round2(
    m.gross_profit
    - (m.register_expense_total || 0)
    - (m.salary_cost_total || 0)
    - (m.advances_cost_total || 0)
  );
};

const buildDateRangePayload = async ({ from, to, isAdmin, cashierId }) => {
  const ptVal = await getPtVal();

  const cellsSql = `
    WITH sim AS (
      SELECT cs.cashier_id, cs.store_id,
             COUNT(*)::int AS sim_units_sold,
             COALESCE(SUM(s.real_price_snapshot), 0) AS sim_total_real_price,
             COALESCE(SUM(s.selling_price_snapshot), 0) AS sim_total_selling_price,
             COALESCE(SUM(s.commission_points_snapshot)::int, 0) AS sim_total_points,
             COALESCE(SUM(s.commission_snapshot), 0) AS sim_base_commission,
             COUNT(*) FILTER (WHERE s.my_ooredoo_app_installed)::int AS app_installs,
             COALESCE(SUM(s.app_commission_snapshot)
                      FILTER (WHERE s.my_ooredoo_app_installed AND COALESCE(u.app_commission_enabled, TRUE) = TRUE), 0) AS app_total_commission,
             COALESCE(SUM(s.loyalty_redeemed_snapshot), 0) AS loyalty_pts,
             COALESCE(SUM(s.selling_price_snapshot) FILTER (WHERE s.customer_id IS NOT NULL), 0) AS loyalty_rev
        FROM session_sim_sales s
        JOIN cashier_sessions cs ON cs.id = s.session_id
        JOIN users u ON u.id = cs.cashier_id
       WHERE s.is_voided = FALSE
         AND s.sold_at::date BETWEEN $1 AND $2
         AND ($3::int IS NULL OR cs.cashier_id = $3)
       GROUP BY cs.cashier_id, cs.store_id
    ), storm AS (
      SELECT cs.cashier_id, cs.store_id,
             COALESCE(SUM(se.amount), 0) AS storm_total,
             COALESCE(SUM(se.loyalty_redeemed_snapshot), 0) AS loyalty_pts,
             COALESCE(SUM(se.amount) FILTER (WHERE se.customer_id IS NOT NULL), 0) AS loyalty_rev
        FROM session_storm_entries se
        JOIN cashier_sessions cs ON cs.id = se.session_id
       WHERE se.is_voided = FALSE
         AND se.entered_at::date BETWEEN $1 AND $2
         AND ($3::int IS NULL OR cs.cashier_id = $3)
       GROUP BY cs.cashier_id, cs.store_id
    ), acc AS (
      SELECT cs.cashier_id, cs.store_id,
             COUNT(*)::int AS accessories_units_sold,
             COALESCE(SUM(sa.price_snapshot), 0) AS accessories_total_selling,
             COALESCE(SUM(sa.real_price_snapshot), 0) AS accessories_total_real,
             COALESCE(SUM(sa.commission_snapshot), 0) AS accessories_total_commission,
             COALESCE(SUM(sa.loyalty_redeemed_snapshot), 0) AS loyalty_pts,
             COALESCE(SUM(sa.price_snapshot) FILTER (WHERE sa.customer_id IS NOT NULL), 0) AS loyalty_rev
        FROM session_accessory_sales sa
        JOIN cashier_sessions cs ON cs.id = sa.session_id
       WHERE sa.is_voided = FALSE AND sa.returned_at IS NULL
         AND sa.sold_at::date BETWEEN $1 AND $2
         AND ($3::int IS NULL OR cs.cashier_id = $3)
       GROUP BY cs.cashier_id, cs.store_id
    ), debts AS (
      SELECT cs.cashier_id, cs.store_id,
             COALESCE(SUM(sd.amount), 0) AS debt_total
        FROM session_debts sd
        JOIN cashier_sessions cs ON cs.id = sd.session_id
       WHERE sd.is_voided = FALSE
         AND sd.entered_at::date BETWEEN $1 AND $2
         AND ($3::int IS NULL OR cs.cashier_id = $3)
       GROUP BY cs.cashier_id, cs.store_id
    ), cashier_keys AS (
      SELECT cashier_id, store_id FROM sim
      UNION SELECT cashier_id, store_id FROM storm
      UNION SELECT cashier_id, store_id FROM acc
      UNION SELECT cashier_id, store_id FROM debts
    )
    SELECT ck.cashier_id, ck.store_id,
           u.full_name AS cashier_full_name, st.name AS store_name,
           COALESCE(sim.sim_units_sold, 0) AS sim_units_sold,
           COALESCE(sim.sim_total_real_price, 0) AS sim_total_real_price,
           COALESCE(sim.sim_total_selling_price, 0) AS sim_total_selling_price,
           COALESCE(sim.sim_total_points, 0) AS sim_total_points,
           (COALESCE(sim.sim_base_commission, 0) + COALESCE(sim.app_total_commission, 0)) AS sim_total_commission,
           COALESCE(sim.app_installs, 0) AS app_installs,
           COALESCE(sim.app_total_commission, 0) AS app_total_commission,
           COALESCE(storm.storm_total, 0) AS storm_total,
           COALESCE(acc.accessories_units_sold, 0) AS accessories_units_sold,
           COALESCE(acc.accessories_total_selling, 0) AS accessories_total_selling,
           COALESCE(acc.accessories_total_real, 0) AS accessories_total_real,
           COALESCE(acc.accessories_total_commission, 0) AS accessories_total_commission,
           COALESCE(debts.debt_total, 0) AS debt_total,
           COALESCE(sim.loyalty_pts, 0) AS sim_loyalty_pts,
           COALESCE(storm.loyalty_pts, 0) AS storm_loyalty_pts,
           COALESCE(acc.loyalty_pts, 0) AS acc_loyalty_pts,
           (COALESCE(sim.loyalty_pts, 0) + COALESCE(storm.loyalty_pts, 0) + COALESCE(acc.loyalty_pts, 0)) AS loyalty_points_redeemed,
           (COALESCE(sim.loyalty_rev, 0) + COALESCE(storm.loyalty_rev, 0) + COALESCE(acc.loyalty_rev, 0)) AS loyalty_driven_revenue
      FROM cashier_keys ck
      LEFT JOIN users  u  ON u.id  = ck.cashier_id
      LEFT JOIN stores st ON st.id = ck.store_id
      LEFT JOIN sim   ON sim.cashier_id   = ck.cashier_id AND sim.store_id   = ck.store_id
      LEFT JOIN storm ON storm.cashier_id = ck.cashier_id AND storm.store_id = ck.store_id
      LEFT JOIN acc   ON acc.cashier_id   = ck.cashier_id AND acc.store_id   = ck.store_id
      LEFT JOIN debts ON debts.cashier_id = ck.cashier_id AND debts.store_id = ck.store_id
     ORDER BY u.full_name NULLS LAST, st.name NULLS LAST
  `;

  const advancesSql = `
    SELECT COALESCE(ca.cashier_id, -ca.staff_id) AS person_id,
           ca.cashier_id,
           ca.staff_id,
           COALESCE(u.full_name, sm.full_name) AS cashier_full_name,
           u.store_id AS user_store_id,
           COALESCE(SUM(ca.amount) FILTER (WHERE ca.direction = 'advance'), 0) AS cashier_advance_total,
           COALESCE(SUM(ca.amount) FILTER (WHERE ca.direction = 'repayment'), 0) AS cashier_repayment_total
      FROM cashier_advances ca
      LEFT JOIN users u ON u.id = ca.cashier_id
      LEFT JOIN staff_members sm ON sm.id = ca.staff_id
     WHERE ca.is_voided = FALSE
       AND ca.created_at::date BETWEEN $1 AND $2
       AND ($3::int IS NULL OR ca.cashier_id = $3)
     GROUP BY 1, ca.cashier_id, ca.staff_id, u.full_name, sm.full_name, u.store_id
  `;
  // HI-09 & HI-14: Exclude system sweeps, and when !isAdmin ($3 IS NOT NULL), filter strictly by re.created_by = $3
  // so store-wide admin expenses are NEVER leaked to cashiers!
  const expensesSql = `
    SELECT re.store_id, re.category, COALESCE(SUM(re.amount), 0) AS amt
      FROM register_expenses re
     WHERE re.is_voided = FALSE
       AND re.expense_date BETWEEN $1 AND $2
       AND COALESCE(re.is_system_sweep, FALSE) = FALSE
       AND COALESCE(re.description, '') NOT LIKE '${SWEEP_DESC_PREFIX}'
       AND ($3::int IS NULL OR re.created_by = $3)
     GROUP BY re.store_id, re.category
  `;
  const debtsSql = `
    SELECT sd.id, sd.session_id, sd.amount, sd.description, sd.entered_at,
           c.id AS customer_id, (c.first_name || ' ' || c.last_name) AS full_name,
           c.phone_number, c.profession
      FROM session_debts sd
      JOIN cashier_sessions cs ON cs.id = sd.session_id
      JOIN customers c ON c.id = sd.customer_id
     WHERE sd.is_voided = FALSE
       AND sd.entered_at::date BETWEEN $1 AND $2
       AND ($3::int IS NULL OR cs.cashier_id = $3)
     ORDER BY sd.entered_at DESC, sd.id DESC
     LIMIT 1000
  `;

  const startedAt = Date.now();
  const [
    cellsRes, advanceRes, expenseRes, debtRes, { rows: storesData },
    prelevementInfo, manualRewards, basketMetrics, customerTraffic,
  ] = await Promise.all([
    db.query(cellsSql, [from, to, cashierId]),
    db.query(advancesSql, [from, to, cashierId]),
    db.query(expensesSql, [from, to, cashierId]),
    db.query(debtsSql, [from, to, cashierId]),
    db.query(`SELECT id, name FROM stores`),
    isAdmin ? getPrelevementForRange(from, to) : Promise.resolve({ manual_recharges: 0, prelevement: 0, by_month: [] }),
    isAdmin ? getManualRewards(from, to, ptVal) : Promise.resolve(0),
    getBasketMetrics(from, to, { cashierId, ptVal }),
    getCustomerTrafficMetrics(from, to, { cashierId }),
  ]);
  const elapsed_ms = Date.now() - startedAt;
  const storeNameById = new Map(storesData.map((s) => [s.id, s.name]));

  const expensesByStore = new Map();
  for (const e of expenseRes.rows) {
    if (!expensesByStore.has(e.store_id)) expensesByStore.set(e.store_id, { utility: 0, inventory: 0, other: 0, total: 0 });
    const bucket = expensesByStore.get(e.store_id);
    const amt = Number(e.amt) || 0;
    bucket[e.category] = (bucket[e.category] || 0) + amt;
    bucket.total += amt;
  }

  const advancesByPerson = new Map();
  for (const a of advanceRes.rows) {
    advancesByPerson.set(a.person_id, {
      person_id: a.person_id,
      cashier_id: a.cashier_id || a.person_id,
      staff_id: a.staff_id || null,
      cashier_full_name: a.cashier_full_name,
      user_store_id: a.user_store_id,
      advance_total: parseFloat(a.cashier_advance_total) || 0,
      repayment_total: parseFloat(a.cashier_repayment_total) || 0,
    });
  }

  const cells = cellsRes.rows.map((r) => {
    const m = ZERO_METRICS();
    m.sim_units_sold = parseInt(r.sim_units_sold, 10) || 0;
    m.sim_total_real_price = parseFloat(r.sim_total_real_price) || 0;
    m.sim_total_selling_price = parseFloat(r.sim_total_selling_price) || 0;
    m.sim_total_points = parseInt(r.sim_total_points, 10) || 0;
    m.sim_total_commission = parseFloat(r.sim_total_commission) || 0;
    m.app_installs = parseInt(r.app_installs, 10) || 0;
    m.app_total_commission = parseFloat(r.app_total_commission) || 0;
    m.storm_total = parseFloat(r.storm_total) || 0;
    m.accessories_units_sold = parseInt(r.accessories_units_sold, 10) || 0;
    m.accessories_total_selling = parseFloat(r.accessories_total_selling) || 0;
    m.accessories_total_real = parseFloat(r.accessories_total_real) || 0;
    m.accessories_total_commission = parseFloat(r.accessories_total_commission) || 0;
    m.debt_total = parseFloat(r.debt_total) || 0;
    m.sim_loyalty_pts = parseFloat(r.sim_loyalty_pts) || 0;
    m.storm_loyalty_pts = parseFloat(r.storm_loyalty_pts) || 0;
    m.acc_loyalty_pts = parseFloat(r.acc_loyalty_pts) || 0;
    m.sim_loyalty_discount_dzd = round2(m.sim_loyalty_pts * ptVal);
    m.storm_loyalty_discount_dzd = round2(m.storm_loyalty_pts * ptVal);
    m.acc_loyalty_discount_dzd = round2(m.acc_loyalty_pts * ptVal);
    m.loyalty_points_redeemed = parseFloat(r.loyalty_points_redeemed) || 0;
    m.loyalty_discount_dzd = round2(m.loyalty_points_redeemed * ptVal);
    m.loyalty_driven_revenue = parseFloat(r.loyalty_driven_revenue) || 0;
    return {
      cashier_id: r.cashier_id,
      cashier_full_name: r.cashier_full_name || null,
      store_id: r.store_id,
      store_name: r.store_name || storeNameById.get(r.store_id) || null,
      metrics: m,
    };
  });

  const cashierMap = new Map();
  const ensureCashier = (cid, fullName) => {
    if (!cashierMap.has(cid)) {
      cashierMap.set(cid, {
        cashier_id: cid,
        cashier_full_name: fullName,
        store_id: null,
        store_name: null,
        cell_store_counts: new Map(),
        metrics: ZERO_METRICS(),
      });
    }
    return cashierMap.get(cid);
  };

  for (const cell of cells) {
    if (cell.cashier_id == null) continue;
    const c = ensureCashier(cell.cashier_id, cell.cashier_full_name);
    accumulate(c.metrics, cell.metrics);
    c.cell_store_counts.set(cell.store_id, (c.cell_store_counts.get(cell.store_id) || 0) + 1);
  }

  for (const a of advancesByPerson.values()) {
    if (a.cashier_id > 0) {
      const c = ensureCashier(a.cashier_id, a.cashier_full_name);
      c.metrics.cashier_advance_total += a.advance_total;
      c.metrics.cashier_repayment_total += a.repayment_total;
      if (c.store_id == null && a.user_store_id != null) c.store_id = a.user_store_id;
    }
  }

  const per_cashier = Array.from(cashierMap.values()).map((c) => {
    let primaryStore = c.store_id;
    if (primaryStore == null && c.cell_store_counts.size > 0) {
      let best = null, bestCount = -1;
      for (const [sid, n] of c.cell_store_counts) { if (n > bestCount) { best = sid; bestCount = n; } }
      primaryStore = best;
    }
    finalizeProfit(c.metrics);
    return {
      cashier_id: c.cashier_id,
      cashier_full_name: c.cashier_full_name,
      store_id: primaryStore,
      store_name: primaryStore != null ? (storeNameById.get(primaryStore) || null) : null,
      ...c.metrics,
    };
  });

  let per_store = [];
  if (isAdmin) {
    const storeMap = new Map();
    const ensureStore = (sid) => {
      if (!storeMap.has(sid)) storeMap.set(sid, { store_id: sid, store_name: storeNameById.get(sid) || null, metrics: ZERO_METRICS() });
      return storeMap.get(sid);
    };
    for (const cell of cells) {
      if (cell.store_id == null) continue;
      accumulate(ensureStore(cell.store_id).metrics, cell.metrics);
    }
    for (const [sid, bucket] of expensesByStore) {
      const s = ensureStore(sid);
      s.metrics.register_expense_total += bucket.total;
      s.metrics.register_expense_by_category.utility += bucket.utility || 0;
      s.metrics.register_expense_by_category.inventory += bucket.inventory || 0;
      s.metrics.register_expense_by_category.other += bucket.other || 0;
    }
    per_store = Array.from(storeMap.values()).map((s) => {
      finalizeProfit(s.metrics);
      return { store_id: s.store_id, store_name: s.store_name, ...s.metrics };
    }).sort((a, b) => (a.store_id || 0) - (b.store_id || 0));
  }

  const totals = ZERO_METRICS();
  for (const cell of cells) accumulate(totals, cell.metrics);
  for (const a of advancesByPerson.values()) {
    totals.cashier_advance_total += a.advance_total;
    totals.cashier_repayment_total += a.repayment_total;
  }
  for (const bucket of expensesByStore.values()) {
    totals.register_expense_total += bucket.total;
    totals.register_expense_by_category.utility += bucket.utility || 0;
    totals.register_expense_by_category.inventory += bucket.inventory || 0;
    totals.register_expense_by_category.other += bucket.other || 0;
  }

  totals.manual_recharges = prelevementInfo.manual_recharges;
  totals.prelevement = prelevementInfo.prelevement;
  totals.manual_rewards = manualRewards;
  const netAdj = isAdmin ? await getNetAdjustments(from, to) : { card_payments: 0, salary_cost: 0, advances_cost: 0 };
  totals.card_payments_total = netAdj.card_payments;
  totals.salary_cost_total   = netAdj.salary_cost;
  totals.advances_cost_total = netAdj.advances_cost;
  finalizeProfit(totals);

  const debts = debtRes.rows.map((d) => ({
    id: d.id,
    session_id: d.session_id,
    amount: parseFloat(d.amount) || 0,
    description: d.description,
    created_at: d.entered_at,
    customer: { id: d.customer_id, full_name: d.full_name, phone_number: d.phone_number, profession: d.profession },
  }));
  const advances = Array.from(advancesByPerson.values()).map((a) => ({
    cashier_id: a.cashier_id,
    staff_id: a.staff_id,
    cashier_full_name: a.staff_id ? `${a.cashier_full_name} (Staff)` : a.cashier_full_name,
    advance_total: a.advance_total,
    repayment_total: a.repayment_total,
    outstanding_balance: Math.max(0, round2(a.advance_total - a.repayment_total)),
  }));

  // Strip wholesale costs, profits, and admin-only financials from non-admin responses (HI-09)
  const stripNonAdminMetrics = (m) => {
    const copy = { ...m };
    delete copy.sim_total_real_price;
    delete copy.accessories_total_real;
    delete copy.sim_total_points;
    delete copy.sim_profit_before_loyalty;
    delete copy.accessory_profit_before_loyalty;
    delete copy.gross_profit_before_loyalty;
    delete copy.sim_profit;
    delete copy.accessory_profit;
    delete copy.gross_profit;
    delete copy.net_profit;
    delete copy.manual_recharges;
    delete copy.manual_rewards;
    delete copy.prelevement;
    delete copy.salary_cost_total;
    delete copy.advances_cost_total;
    return copy;
  };

  const safeTotals = isAdmin ? totals : stripNonAdminMetrics(totals);
  const safePerCashier = isAdmin ? per_cashier : per_cashier.map(stripNonAdminMetrics);

  const payload = {
    from, to,
    scope: isAdmin ? 'admin' : 'cashier',
    elapsed_ms,
    totals: safeTotals,
    basket_metrics: basketMetrics,
    customer_traffic: customerTraffic,
    per_cashier: safePerCashier,
    debts,
    advances,
    expenses_by_category: {
      utility: totals.register_expense_by_category.utility,
      inventory: totals.register_expense_by_category.inventory,
      other: totals.register_expense_by_category.other,
    },
  };
  if (isAdmin) {
    payload.prelevement_by_month = prelevementInfo.by_month;
    payload.per_store = per_store;
  }

  return payload;
};

const getDateRangeReport = asyncHandler(async (req, res) => {
  const { from, to } = validateDateRange(req.query.from, req.query.to);
  const isAdmin   = req.user.role === 'admin';
  const cashierId = isAdmin ? null : req.user.id;
  const payload = await buildDateRangePayload({ from, to, isAdmin, cashierId });
  sendSuccess(res, payload);
});

// ─── GET /api/reports/range/export.csv?from=YYYY-MM-DD&to=YYYY-MM-DD ─────────

const exportDateRangeCsv = asyncHandler(async (req, res) => {
  const { from, to } = validateDateRange(req.query.from, req.query.to);
  const isAdmin   = req.user.role === 'admin';
  const cashierId = isAdmin ? null : req.user.id;
  const data = await buildDateRangePayload({ from, to, isAdmin, cashierId });

  const delimiter = ';';
  // Neutralize spreadsheet formula injection via csvEscapeCell (MD-05)
  const csvRow = (cells) => cells.map((val) => csvEscapeCell(val, delimiter)).join(delimiter);

  const lines = [];
  const t = data.totals;
  const bm = data.basket_metrics || {};
  const ct = data.customer_traffic || {};

  lines.push(csvRow(['Section', 'Metric', 'Value']));
  lines.push(csvRow(['Period', 'From', data.from]));
  lines.push(csvRow(['Period', 'To', data.to]));
  lines.push(csvRow(['Totals', 'Total Billed Revenue (DZD)', (t.total_revenue || 0).toFixed(2)]));
  lines.push(csvRow(['Totals', 'Loyalty Discounts Given (DZD)', (t.loyalty_discount_dzd || 0).toFixed(2)]));
  lines.push(csvRow(['Totals', 'Net Revenue After Loyalty (DZD)', (t.net_revenue || 0).toFixed(2)]));
  // Wholesale costs, profits, and business overheads are restricted to admins only (HI-09)
  if (isAdmin) {
    lines.push(csvRow(['Totals', 'Gross Profit Before Loyalty (DZD)', (t.gross_profit_before_loyalty || 0).toFixed(2)]));
    lines.push(csvRow(['Totals', 'Gross Profit After Loyalty (DZD)', (t.gross_profit || 0).toFixed(2)]));
    lines.push(csvRow(['Totals', 'Net Profit (DZD)', (t.net_profit || 0).toFixed(2)]));
    lines.push(csvRow(['Totals', 'Ooredoo Gifts / Rewards (DZD)', (t.manual_rewards || 0).toFixed(2)]));
    lines.push(csvRow(['Totals', 'Prelevement (DZD)', (t.prelevement || 0).toFixed(2)]));
    lines.push(csvRow(['Totals', 'Salaries Paid for Period Months (DZD)', (t.salary_cost_total || 0).toFixed(2)]));
    lines.push(csvRow(['Totals', 'Unrecovered Advances (DZD)', (t.advances_cost_total || 0).toFixed(2)]));
    lines.push(csvRow(['Totals', 'Register Expenses (DZD)', (t.register_expense_total || 0).toFixed(2)]));
  } else {
    lines.push(csvRow(['Totals', 'My Recorded Expenses (DZD)', (t.register_expense_total || 0).toFixed(2)]));
  }
  lines.push(csvRow(['Totals', 'SIM Units Sold', t.sim_units_sold || 0]));
  lines.push(csvRow(['Totals', 'SIM Revenue (DZD)', (t.sim_total_selling_price || 0).toFixed(2)]));
  if (isAdmin) {
    lines.push(csvRow(['Totals', 'SIM Cost (DZD)', (t.sim_total_real_price || 0).toFixed(2)]));
  }
  lines.push(csvRow(['Totals', 'Storm Revenue (DZD)', (t.storm_total || 0).toFixed(2)]));
  lines.push(csvRow(['Totals', 'Products / Accessories Revenue (DZD)', (t.accessories_total_selling || 0).toFixed(2)]));
  if (isAdmin) {
    lines.push(csvRow(['Totals', 'Products / Accessories Cost (DZD)', (t.accessories_total_real || 0).toFixed(2)]));
  }
  lines.push(csvRow(['Totals', 'Total Commissions Earned (DZD)', (t.total_commissions || 0).toFixed(2)]));
  lines.push(csvRow(['Totals', 'Client Debts Issued (DZD)', (t.debt_total || 0).toFixed(2)]));
  lines.push(csvRow(['Baskets', 'Total Customer Receipts (Orders)', bm.total_receipts || 0]));
  lines.push(csvRow(['Baskets', 'Multi-Item Bundled Receipts', bm.multi_item_receipts || 0]));
  lines.push(csvRow(['Baskets', 'Multi-Item Bundle Rate (%)', (bm.multi_item_pct || 0).toFixed(1)]));
  lines.push(csvRow(['Baskets', 'Average Items per Receipt', (bm.avg_items_per_receipt || 0).toFixed(2)]));
  lines.push(csvRow(['Baskets', 'Average Order Value (DZD)', (bm.avg_order_value_dzd || 0).toFixed(2)]));
  lines.push(csvRow(['Customer Traffic', 'Total Store Visits', ct.total_visits || 0]));
  lines.push(csvRow(['Customer Traffic', 'Purchasing Visits', ct.purchase_visits || 0]));
  lines.push(csvRow(['Customer Traffic', 'Walk-In Inquiry Visits', ct.walk_in_only_visits || 0]));
  lines.push(csvRow(['Customer Traffic', 'Visit-to-Sale Conversion (%)', (ct.conversion_rate_pct || 0).toFixed(1)]));
  lines.push(csvRow(['Customer Traffic', 'Unique Visiting Customers', ct.unique_customers_visited || 0]));
  lines.push(csvRow(['Customer Traffic', 'Returning Customers', ct.returning_customers || 0]));
  lines.push(csvRow(['Customer Traffic', 'New Customers Registered', ct.new_customers_registered || 0]));
  lines.push('');

  if (isAdmin && Array.isArray(data.per_store) && data.per_store.length > 0) {
    lines.push(csvRow(['Store Breakdown', 'Store', 'SIM Units', 'SIM Revenue', 'Storm', 'Products', 'Loyalty Discount', 'Commissions', 'Expenses', 'Debts', 'Gross Profit']));
    for (const s of data.per_store) {
      lines.push(csvRow([
        'Store',
        s.store_name || `#${s.store_id}`,
        s.sim_units_sold || 0,
        (s.sim_total_selling_price || 0).toFixed(2),
        (s.storm_total || 0).toFixed(2),
        (s.accessories_total_selling || 0).toFixed(2),
        (s.loyalty_discount_dzd || 0).toFixed(2),
        (s.total_commissions || 0).toFixed(2),
        (s.register_expense_total || 0).toFixed(2),
        (s.debt_total || 0).toFixed(2),
        (s.gross_profit || 0).toFixed(2),
      ]));
    }
    lines.push('');
  }

  if (Array.isArray(data.per_cashier) && data.per_cashier.length > 0) {
    const cashierHeader = isAdmin
      ? ['Cashier Breakdown', 'Cashier', 'Store', 'SIM Units', 'SIM Revenue', 'Storm', 'Products', 'App Installs', 'Commissions', 'Debts', 'Advances', 'Gross Profit']
      : ['Cashier Breakdown', 'Cashier', 'Store', 'SIM Units', 'SIM Revenue', 'Storm', 'Products', 'App Installs', 'Commissions', 'Debts', 'Advances'];
    lines.push(csvRow(cashierHeader));
    for (const c of data.per_cashier) {
      const rowCells = [
        'Cashier',
        c.cashier_full_name || `#${c.cashier_id}`,
        c.store_name || '',
        c.sim_units_sold || 0,
        (c.sim_total_selling_price || 0).toFixed(2),
        (c.storm_total || 0).toFixed(2),
        (c.accessories_total_selling || 0).toFixed(2),
        c.app_installs || 0,
        (c.total_commissions || 0).toFixed(2),
        (c.debt_total || 0).toFixed(2),
        (c.cashier_advance_total || 0).toFixed(2),
      ];
      if (isAdmin) rowCells.push((c.gross_profit || 0).toFixed(2));
      lines.push(csvRow(rowCells));
    }
    lines.push('');
  }

  const filename = `range_report_${data.from}_to_${data.to}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send('\ufeff' + lines.join('\r\n') + '\r\n');
});

// ─── GET /api/reports/:id/export.csv ────────────────────────────────────────

const exportReportCsv = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  const ptVal = await getPtVal();
  const { rows } = await db.query(
    `SELECT d.*, s.name AS store_name, u.username AS generated_by, u.full_name AS generated_by_name
       FROM daily_reports d JOIN stores s ON s.id = d.store_id JOIN users u ON u.id = d.created_by WHERE d.id = $1`, [id]
  );
  if (!rows[0]) throw AppError.notFound('Report not found.');

  const report = decorate(rows[0], ptVal);
  const snapshot = report.snapshot || {};
  const sessions = snapshot.sessions || [];
  const lines = [];

  const delimiter = ';';
  // Neutralize spreadsheet formula injection via csvEscapeCell (MD-05)
  const csvRow = (cells) => cells.map((val) => csvEscapeCell(val, delimiter)).join(delimiter);
  const formatDateOnly = (d) => {
    if (!d) return '';
    const dt = new Date(d);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  };
  const formatDateTime = (d) => {
    if (!d) return '';
    const dt = new Date(d);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  };

  lines.push(csvRow(['Section', 'Field', 'Value']));
  lines.push(csvRow(['Header', 'Report ID',           report.id]));
  lines.push(csvRow(['Header', 'Date',                formatDateOnly(report.report_date)]));
  lines.push(csvRow(['Header', 'Store',               report.store_name]));
  lines.push(csvRow(['Header', 'Generated by',        report.generated_by_name || report.generated_by]));
  lines.push(csvRow(['Header', 'Generated at',        formatDateTime(report.created_at)]));
  lines.push(csvRow(['Header', 'Total revenue (DZD)', report.total_revenue.toFixed(2)]));
  lines.push(csvRow(['Header', 'Loyalty Discounts Given (DZD)', report.loyalty_discount_dzd.toFixed(2)]));
  lines.push(csvRow(['Header', 'Net Revenue After Loyalty (DZD)', (report.net_revenue || 0).toFixed(2)]));
  lines.push(csvRow(['Header', 'Loyalty Driven Revenue (DZD)', report.loyalty_driven_revenue.toFixed(2)]));
  lines.push(csvRow(['Header', 'SIM revenue (DZD)',   report.total_selling_price.toFixed(2)]));
  lines.push(csvRow(['Header', 'SIM cost (DZD)',      report.total_real_price.toFixed(2)]));
  lines.push(csvRow(['Header', 'Products cost (DZD)', (report.accessories_real_price || 0).toFixed(2)]));
  lines.push(csvRow(['Header', 'Total COGS (DZD)',    (report.total_cogs || report.total_real_price || 0).toFixed(2)]));
  lines.push(csvRow(['Header', 'Storm revenue (DZD)', report.total_storm.toFixed(2)]));
  lines.push(csvRow(['Header', 'Accessories (DZD)',   report.total_accessories.toFixed(2)]));
  lines.push(csvRow(['Header', 'Total debts (DZD)',   report.total_debts.toFixed(2)]));
  lines.push(csvRow(['Header', 'Total commissions',   report.total_commissions.toFixed(2)]));
  lines.push(csvRow(['Header', 'Gross profit before loyalty (DZD)', (report.gross_profit_before_loyalty || report.gross_profit).toFixed(2)]));
  lines.push(csvRow(['Header', 'Gross profit after loyalty (DZD)',  report.gross_profit.toFixed(2)]));
  lines.push(csvRow(['Header', 'Margin %',            report.margin_pct.toFixed(2)]));
  lines.push('');

  lines.push(csvRow(['Section', 'Cashier', 'Opening cash', 'SIM units', 'SIM revenue', 'SIM cost', 'Storm', 'Accessories', 'Debts', 'Commissions', 'Expected register cash']));
  for (const s of sessions) {
    lines.push(csvRow(['Session', s.cashier_name, (s.opening_cash || 0).toFixed(2), s.sim_units_sold || 0, (s.sim_total_selling_price || 0).toFixed(2), (s.sim_total_real_price || 0).toFixed(2), (s.storm_total || 0).toFixed(2), (s.accessories_total || 0).toFixed(2), (s.debt_total || 0).toFixed(2), (s.total_cashier_benefit || 0).toFixed(2), (s.expected_register_cash || 0).toFixed(2)]));
  }
  lines.push('');

  lines.push(csvRow(['Section', 'Cashier', 'Type', 'Time', 'Identifier', 'Detail', 'Amount', 'Voided', 'Void reason']));
  for (const s of sessions) {
    for (const t of (s.sim_sales || [])) lines.push(csvRow(['Line', s.cashier_name, 'SIM', formatDateTime(t.sold_at), t.customer_phone || '', t.offer_name_snapshot || '', Number(t.selling_price_snapshot || 0).toFixed(2), t.is_voided ? 'YES' : '', t.is_voided ? (t.void_reason || '') : '']));
    for (const t of (s.storm_entries || [])) lines.push(csvRow(['Line', s.cashier_name, 'Storm', formatDateTime(t.entered_at), t.customer_phone || '', t.note || '', Number(t.amount || 0).toFixed(2), t.is_voided ? 'YES' : '', t.is_voided ? (t.void_reason || '') : '']));
    for (const t of (s.accessory_sales || [])) lines.push(csvRow(['Line', s.cashier_name, 'Accessory', formatDateTime(t.sold_at), t.product_name_snapshot || '', t.category_name_snapshot || '', Number(t.price_snapshot || 0).toFixed(2), t.is_voided ? 'YES' : '', t.is_voided ? (t.void_reason || '') : '']));
    for (const t of (s.debts || [])) lines.push(csvRow(['Line', s.cashier_name, 'Debt', formatDateTime(t.entered_at), t.customer_phone || '', t.description || '', Number(t.amount || 0).toFixed(2), t.is_voided ? 'YES' : '', t.is_voided ? (t.void_reason || '') : '']));
  }

  const d = new Date(report.report_date);
  const safeDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const safeStoreName = (report.store_name || 'store').replace(/[^a-zA-Z0-9]/g, '-');
  const filename = `report_${safeDate}_${safeStoreName}.csv`;

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send('\ufeff' + lines.join('\r\n') + '\r\n');
});

// ─── GET /api/reports/monthly ───────────────────────────────────────────────

const getMonthlySummary = asyncHandler(async (req, res) => {
  await ensurePayrollSchema();
  const ptVal = await getPtVal();
  const today = todayStr();

  // Enforce bounded date window (max 24 months, no future dates — HI-18)
  const defaultFrom = `${addMonths(today, -11).slice(0, 7)}-01`;
  const fromD = req.query.from ? parseDateOnly(req.query.from, 'from') : defaultFrom;
  const toD   = req.query.to   ? parseDateOnly(req.query.to,   'to')   : today;
  if (fromD > today || toD > today) {
    throw AppError.badRequest('Date range cannot be in the future.', 'FUTURE_DATE');
  }
  if (toD < fromD) {
    throw AppError.badRequest('"to" must be on or after "from".', 'INVALID_DATE_RANGE');
  }
  const monthsSpan = listMonthsInRange(fromD, toD).length;
  if (monthsSpan > 24) {
    throw AppError.badRequest('Monthly summary range cannot exceed 24 months.', 'RANGE_TOO_LARGE');
  }
  const storeId = req.query.store_id ? parseId(req.query.store_id, 'store_id') : null;

  // Aggregate directly from live session totals so Monthly Trends includes ungenerated days
  // (e.g. today or days where the admin did not click Generate Daily Report yet) and matches Date Range Reports.
  const [{ rows }, prelevementInfo] = await Promise.all([
    db.query(
      `WITH session_app AS (
         SELECT ss.session_id,
                COALESCE(SUM(ss.app_commission_snapshot)
                         FILTER (WHERE ss.is_voided = FALSE AND ss.my_ooredoo_app_installed AND COALESCE(u.app_commission_enabled, TRUE) = TRUE), 0) AS app_comm
           FROM session_sim_sales ss
           JOIN cashier_sessions cs ON cs.id = ss.session_id
           JOIN users u ON u.id = cs.cashier_id
          GROUP BY ss.session_id
       )
       SELECT DATE_TRUNC('month', cs.session_date)::date AS month,
              cs.store_id,
              s.name AS store_name,
              COALESCE(SUM(v.sim_units_sold), 0)::int AS total_sim_units,
              COALESCE(SUM(v.sim_total_selling_price), 0) AS total_selling_price,
              COALESCE(SUM(v.sim_total_real_price), 0) AS total_real_price,
              COALESCE(SUM(v.storm_total), 0) AS total_storm,
              COALESCE(SUM(v.accessories_total), 0) AS total_accessories,
              COALESCE(SUM(v.accessories_total_real_price), 0) AS total_accessories_real,
              COALESCE(SUM(v.total_cashier_benefit + COALESCE(sa.app_comm, 0)), 0) AS total_commissions,
              COALESCE(SUM(v.debt_total), 0) AS total_debts,
              COALESCE(SUM(v.sim_total_profit + v.accessories_total_profit), 0) AS gross_profit_before_loyalty,
              COUNT(DISTINCT cs.session_date)::int AS days_with_activity,
              COALESCE(SUM(v.loyalty_points_redeemed), 0) AS loyalty_points_redeemed,
              COALESCE(SUM(v.loyalty_driven_revenue), 0) AS loyalty_driven_revenue
         FROM v_session_live_totals v
         JOIN cashier_sessions cs ON cs.id = v.session_id
         JOIN stores s ON s.id = cs.store_id
         LEFT JOIN session_app sa ON sa.session_id = cs.id
        WHERE ($1::date IS NULL OR DATE_TRUNC('month', cs.session_date)::date >= DATE_TRUNC('month', $1::date)::date)
          AND ($2::date IS NULL OR DATE_TRUNC('month', cs.session_date)::date <= DATE_TRUNC('month', $2::date)::date)
          AND ($3::int IS NULL OR cs.store_id = $3)
        GROUP BY DATE_TRUNC('month', cs.session_date)::date, cs.store_id, s.name
        ORDER BY month DESC, cs.store_id ASC`,
      [fromD, toD, storeId]
    ),
    getPrelevementForRange(fromD, toD, { wholeMonths: true }),
  ]);

  const prelevementByMonth = new Map(prelevementInfo.by_month.map((m) => [m.month, m]));

  // Ooredoo gifts ([REWARD], manual + automatic) of each whole month (converted to DZD via ptVal — MD-02).
  const monthKeys = [...new Set(rows.map((r) => monthKeyOf(r.month)))];
  const rewardsByMonth = new Map(await Promise.all(monthKeys.map(async (k) => {
    const [a, b] = monthBounds(k);
    return [k, await getManualRewards(a, b, ptVal)];
  })));

  const decorated = rows.map((r) => {
    const revenue = round2(
      (parseFloat(r.total_selling_price) || 0) +
      (parseFloat(r.total_storm) || 0) +
      (parseFloat(r.total_accessories) || 0)
    );
    const loyaltyPts = parseFloat(r.loyalty_points_redeemed) || 0;
    const loyaltyDiscountDzd = round2(loyaltyPts * ptVal);
    const grossBeforeLoyalty = parseFloat(r.gross_profit_before_loyalty) || 0;
    const profit = round2(grossBeforeLoyalty - loyaltyDiscountDzd);

    const monthKeyStr = monthKeyOf(r.month);
    const pm = prelevementByMonth.get(monthKeyStr);

    return {
      ...r,
      loyalty_points_redeemed: loyaltyPts,
      loyalty_discount_dzd: loyaltyDiscountDzd,
      loyalty_driven_revenue: parseFloat(r.loyalty_driven_revenue) || 0,
      total_revenue: revenue,
      net_revenue: round2(revenue - loyaltyDiscountDzd),
      month_manual_recharges: pm ? pm.manual_recharges : 0,
      month_prelevement: pm ? pm.prelevement : 0,
      // GLOBAL per month (same value on every store row): add it ONCE per month to the sum of the store profits.
      month_manual_rewards: rewardsByMonth.get(monthKeyStr) || 0,
      gross_profit_before_loyalty: grossBeforeLoyalty,
      gross_profit:  profit,
      margin_pct:    revenue > 0 ? (profit / revenue) * 100 : 0,
    };
  });

  sendSuccess(res, decorated);
});

// ─── GET /api/reports/top ───────────────────────────────────────────────────

const getTopRollup = asyncHandler(async (req, res) => {
  const today = todayStr();
  const monthStart = `${today.slice(0, 7)}-01`;
  const { from, to } = validateDateRange(req.query.from || monthStart, req.query.to || today);
  const rawLimit = parseInt(String(req.query.limit || '5'), 10);
  const limit = Math.min(Math.max(Number.isNaN(rawLimit) ? 5 : rawLimit, 1), 50);
  const ptVal = await getPtVal();

  const { rows: topOffers } = await db.query(
    `SELECT s.offer_name_snapshot AS offer_name, COUNT(*)::int AS units_sold,
            COALESCE(SUM(s.selling_price_snapshot), 0) AS total_revenue,
            COALESCE(SUM(s.selling_price_snapshot - s.real_price_snapshot + s.commission_points_snapshot - COALESCE(s.loyalty_redeemed_snapshot, 0) * $4), 0) AS total_profit
       FROM session_sim_sales s
      WHERE s.is_voided = FALSE AND s.sold_at::date BETWEEN $1 AND $2
      GROUP BY s.offer_name_snapshot ORDER BY units_sold DESC, total_revenue DESC LIMIT $3`,
    [from, to, limit, ptVal]
  );

  const { rows: topProducts } = await db.query(
    `SELECT a.product_name_snapshot AS product_name, a.category_name_snapshot AS category_name, COUNT(*)::int AS units_sold,
            COALESCE(SUM(a.price_snapshot), 0) AS total_revenue,
            COALESCE(SUM(a.price_snapshot - a.real_price_snapshot - COALESCE(a.loyalty_redeemed_snapshot, 0) * $4), 0) AS total_profit
       FROM session_accessory_sales a
      WHERE a.is_voided = FALSE AND a.returned_at IS NULL AND a.sold_at::date BETWEEN $1 AND $2
      GROUP BY a.product_name_snapshot, a.category_name_snapshot ORDER BY units_sold DESC, total_revenue DESC LIMIT $3`,
    [from, to, limit, ptVal]
  );

  const { rows: leaderboard } = await db.query(
    `WITH sim AS (
       SELECT cs.cashier_id,
              COUNT(*)::int AS sim_units,
              COALESCE(SUM(s.commission_snapshot), 0) AS sim_commission,
              COUNT(*) FILTER (WHERE s.my_ooredoo_app_installed)::int AS app_installs,
              COALESCE(SUM(s.app_commission_snapshot)
                       FILTER (WHERE s.my_ooredoo_app_installed AND COALESCE(u.app_commission_enabled, TRUE) = TRUE), 0) AS app_commission
         FROM session_sim_sales s
         JOIN cashier_sessions cs ON cs.id = s.session_id
         JOIN users u ON u.id = cs.cashier_id
        WHERE s.is_voided = FALSE AND s.sold_at::date BETWEEN $1 AND $2
        GROUP BY cs.cashier_id
     ),
     acc AS (
       SELECT cs.cashier_id, COALESCE(SUM(a.commission_snapshot), 0) AS acc_commission
         FROM session_accessory_sales a JOIN cashier_sessions cs ON cs.id = a.session_id
        WHERE a.is_voided = FALSE AND a.returned_at IS NULL AND a.sold_at::date BETWEEN $1 AND $2 GROUP BY cs.cashier_id
     )
     SELECT u.id AS cashier_id, u.full_name AS cashier_name, u.store_id AS store_id, st.name AS store_name,
            COALESCE(sim.sim_units, 0) AS sim_units,
            COALESCE(sim.sim_commission, 0) AS sim_commission,
            COALESCE(sim.app_installs, 0) AS app_installs,
            COALESCE(sim.app_commission, 0) AS app_commission,
            COALESCE(acc.acc_commission, 0) AS accessory_commission,
            COALESCE(sim.sim_commission, 0) + COALESCE(sim.app_commission, 0) + COALESCE(acc.acc_commission, 0) AS total_commission
       FROM users u
       LEFT JOIN stores st ON st.id = u.store_id
       LEFT JOIN sim ON sim.cashier_id = u.id
       LEFT JOIN acc ON acc.cashier_id = u.id
      WHERE u.role = 'cashier' AND u.is_active = TRUE
      ORDER BY total_commission DESC, u.full_name ASC`,
    [from, to]
  );

  sendSuccess(res, { from, to, top_offers: topOffers, top_products: topProducts, leaderboard });
});

// ─── GET /api/reports/cashier/:id ───────────────────────────────────────────

const getCashierHistory = asyncHandler(async (req, res) => {
  await ensurePayrollSchema();
  const cashierId = parseId(req.params.id);
  const today = todayStr();
  const defaultFrom = addMonths(today, -3);
  const { from, to } = validateDateRange(req.query.from || defaultFrom, req.query.to || today);

  const ptVal = await getPtVal();

  const { rows: userRows } = await db.query(
    `SELECT u.id, u.username, u.full_name, u.role, u.is_active, u.store_id, u.app_commission_enabled, s.name AS store_name
       FROM users u LEFT JOIN stores s ON s.id = u.store_id WHERE u.id = $1`, [cashierId]
  );
  const cashier = userRows[0];
  if (!cashier || cashier.role !== 'cashier') throw AppError.notFound('Cashier not found.', 'CASHIER_NOT_FOUND');

  const { rows: rawSessions } = await db.query(
    `SELECT v.session_id, cs.session_date, cs.status, cs.opening_cash, cs.closed_at,
            v.store_id, v.store_name, v.sim_units_sold, v.sim_total_selling_price, v.sim_total_real_price,
            v.sim_total_points, v.sim_total_commission, v.sim_total_profit, v.storm_total,
            v.accessories_total, v.accessories_total_real_price, v.accessories_total_commission, v.accessories_total_profit,
            v.debt_total, v.expected_register_cash, v.total_cashier_benefit,
            v.loyalty_points_redeemed, v.loyalty_driven_revenue
       FROM v_session_live_totals v JOIN cashier_sessions cs ON cs.id = v.session_id
      WHERE cs.cashier_id = $1 AND cs.session_date BETWEEN $2 AND $3
      ORDER BY cs.session_date DESC, cs.id DESC
      LIMIT 1000`,
    [cashierId, from, to]
  );

  const sessionIds = rawSessions.map((s) => s.session_id);
  const appCommMap = await loadSessionAppCommissions(sessionIds);

  const sessions = rawSessions.map((s) => {
    const appInfo = appCommMap.get(s.session_id) || { app_installs: 0, app_commission: 0 };
    const loyaltyPts = parseFloat(s.loyalty_points_redeemed) || 0;
    const loyaltyDisc = round2(loyaltyPts * ptVal);
    return {
      ...s,
      app_installs: appInfo.app_installs,
      app_total_commission: appInfo.app_commission,
      total_cashier_benefit: round2((parseFloat(s.total_cashier_benefit) || 0) + appInfo.app_commission),
      loyalty_discount_dzd: loyaltyDisc,
    };
  });

  const monthlyMap = new Map();
  for (const s of sessions) {
    const month = String(s.session_date).slice(0, 7);
    if (!monthlyMap.has(month)) {
      monthlyMap.set(month, {
        month, sessions_count: 0, sim_units: 0, sim_revenue: 0, storm_revenue: 0,
        accessories_revenue: 0, app_installs: 0, commissions: 0, debts: 0,
      });
    }
    const m = monthlyMap.get(month);
    m.sessions_count += 1;
    m.sim_units += parseInt(s.sim_units_sold, 10) || 0;
    m.sim_revenue += parseFloat(s.sim_total_selling_price) || 0;
    m.storm_revenue += parseFloat(s.storm_total) || 0;
    m.accessories_revenue += parseFloat(s.accessories_total) || 0;
    m.app_installs += parseInt(s.app_installs, 10) || 0;
    m.commissions += parseFloat(s.total_cashier_benefit) || 0;
    m.debts += parseFloat(s.debt_total) || 0;
  }
  const monthly = Array.from(monthlyMap.values()).sort((a, b) => b.month.localeCompare(a.month));

  const { rows: voids } = await db.query(
    `WITH s AS (SELECT id FROM cashier_sessions WHERE cashier_id = $1 AND session_date BETWEEN $2 AND $3)
     SELECT 'sim' AS type, x.id, x.session_id, x.void_reason, x.voided_at, x.selling_price_snapshot AS amount, x.offer_name_snapshot AS detail
       FROM session_sim_sales x WHERE x.is_voided = TRUE AND x.session_id IN (SELECT id FROM s)
     UNION ALL SELECT 'storm', x.id, x.session_id, x.void_reason, x.voided_at, x.amount, x.note
       FROM session_storm_entries x WHERE x.is_voided = TRUE AND x.session_id IN (SELECT id FROM s)
     UNION ALL SELECT 'accessory', x.id, x.session_id, x.void_reason, x.voided_at, x.price_snapshot, x.product_name_snapshot
       FROM session_accessory_sales x WHERE x.is_voided = TRUE AND x.session_id IN (SELECT id FROM s)
     UNION ALL SELECT 'debt', x.id, x.session_id, x.void_reason, x.voided_at, x.amount, x.description
       FROM session_debts x WHERE x.is_voided = TRUE AND x.session_id IN (SELECT id FROM s)
     ORDER BY voided_at DESC
     LIMIT 1000`,
    [cashierId, from, to]
  );

  const { rows: advRows } = await db.query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'advance'   AND is_voided = FALSE), 0)
          - COALESCE(SUM(amount) FILTER (WHERE direction = 'repayment' AND is_voided = FALSE), 0) AS outstanding_balance
       FROM cashier_advances WHERE cashier_id = $1`, [cashierId]
  );

  const totals = sessions.reduce((acc, s) => {
    acc.sim_units += parseInt(s.sim_units_sold, 10) || 0;
    acc.sim_revenue += parseFloat(s.sim_total_selling_price) || 0;
    acc.sim_cost += parseFloat(s.sim_total_real_price) || 0;
    acc.sim_points += parseInt(s.sim_total_points, 10) || 0;
    acc.app_installs += parseInt(s.app_installs, 10) || 0;
    acc.app_commission += parseFloat(s.app_total_commission) || 0;
    acc.storm_revenue += parseFloat(s.storm_total) || 0;
    acc.accessories_revenue += parseFloat(s.accessories_total) || 0;
    acc.accessories_cost += parseFloat(s.accessories_total_real_price) || 0;
    acc.commissions += parseFloat(s.total_cashier_benefit) || 0;
    acc.debts += parseFloat(s.debt_total) || 0;
    acc.expected_register_cash += parseFloat(s.expected_register_cash) || 0;
    acc.loyalty_points_redeemed += parseFloat(s.loyalty_points_redeemed) || 0;
    acc.loyalty_driven_revenue += parseFloat(s.loyalty_driven_revenue) || 0;
    return acc;
  }, {
    sim_units: 0, sim_revenue: 0, sim_cost: 0, sim_points: 0,
    app_installs: 0, app_commission: 0,
    storm_revenue: 0, accessories_revenue: 0, accessories_cost: 0,
    commissions: 0, debts: 0, expected_register_cash: 0,
    loyalty_points_redeemed: 0, loyalty_driven_revenue: 0,
  });

  totals.loyalty_discount_dzd = round2(totals.loyalty_points_redeemed * ptVal);

  const sim_profit_before_loyalty = round2(totals.sim_revenue - totals.sim_cost + totals.sim_points);
  const accessories_profit_before_loyalty = round2(totals.accessories_revenue - totals.accessories_cost);
  const gross_profit_before_loyalty = round2(sim_profit_before_loyalty + accessories_profit_before_loyalty);
  // PROFIT = SIM profit + product profit - loyalty discount redeemed
  const final_gross_profit = round2(gross_profit_before_loyalty - totals.loyalty_discount_dzd);
  const total_revenue = round2(totals.sim_revenue + totals.storm_revenue + totals.accessories_revenue);

  sendSuccess(res, {
    cashier, from, to,
    totals: {
      ...totals,
      sim_profit: sim_profit_before_loyalty,
      accessories_profit: accessories_profit_before_loyalty,
      gross_profit_before_loyalty,
      gross_profit: final_gross_profit,
      total_revenue,
      net_revenue: round2(total_revenue - totals.loyalty_discount_dzd),
    },
    sessions, monthly, voided_transactions: voids, voided_count: voids.length,
    outstanding_advance_balance: Math.max(0, round2(parseFloat(advRows[0]?.outstanding_balance) || 0)),
  });
});

// ─── GET /api/reports/audit ─────────────────────────────────────────────────

const getAuditLog = asyncHandler(async (req, res) => {
  const conditions = []; const params = [];
  if (req.query.user_id) { params.push(parseId(req.query.user_id, 'user_id')); conditions.push(`a.user_id = $${params.length}`); }
  if (req.query.action) {
    const actionUpper = String(req.query.action).trim().toUpperCase();
    if (!VALID_AUDIT_ACTIONS.has(actionUpper)) {
      throw AppError.badRequest(
        `"action" must be one of: ${Array.from(VALID_AUDIT_ACTIONS).join(', ')}.`,
        'VALIDATION_ERROR'
      );
    }
    params.push(actionUpper);
    conditions.push(`a.action = $${params.length}::audit_action`);
  }
  if (req.query.table) {
    params.push(parseString(req.query.table, 'table', 100));
    conditions.push(`a.table_name = $${params.length}`);
  }
  if (req.query.record_id) { params.push(parseId(req.query.record_id, 'record_id')); conditions.push(`a.record_id = $${params.length}`); }
  if (req.query.from) { params.push(parseDateOnly(req.query.from, 'from')); conditions.push(`a.created_at >= $${params.length}::timestamptz`); }
  if (req.query.to) { params.push(parseDateOnly(req.query.to, 'to')); conditions.push(`a.created_at < ($${params.length}::date + INTERVAL '1 day')`); }
  if (req.query.search && String(req.query.search).trim()) {
    const escaped = escapeLike(String(req.query.search), 100);
    params.push(`%${escaped}%`);
    conditions.push(`(a.description ILIKE $${params.length} ESCAPE '\\' OR u.username ILIKE $${params.length} ESCAPE '\\')`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { limit, offset } = parsePagination(req.query);
  params.push(limit, offset);

  const [{ rows }, { rows: countRows }] = await Promise.all([
    db.query(`SELECT a.id, a.user_id, u.username, u.full_name AS user_full_name, u.role, a.action, a.table_name, a.record_id, a.old_values, a.new_values, a.description, a.ip_address, a.created_at FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ${where} ORDER BY a.created_at DESC, a.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params),
    db.query(`SELECT COUNT(*)::int AS total FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ${where ? where.replace(/\$\d+/g, (m) => m) : ''}`, params.slice(0, params.length - 2)),
  ]);

  sendSuccess(res, { items: rows, total: countRows[0]?.total ?? 0, limit, offset });
});

// ═════════════════════════════════════════════════════════════════════════════
// SALES AGGREGATION HELPERS (shared by the cashier ranking and the statistics)
// PROFIT RULE (everywhere):
//   SIM profit     = selling price - real price + commission points - sim loyalty discount
//   product profit = price - real price - product loyalty discount
//   gross profit   = SIM profit + product profit - storm loyalty discount + manual_rewards
// ═════════════════════════════════════════════════════════════════════════════

const addDays = (dateStr, n) => {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// Same day-of-month `n` months away; the day is clamped to the target month's last day (Oct 31 - 1 month = Sep 30).
const addMonths = (dateStr, n) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, lastDay))).toISOString().slice(0, 10);
};

const pctChange = (cur, prev) => (prev > 0 ? ((cur - prev) / prev) * 100 : null);

const SALES_SOURCES = {
  sim: {
    from: 'session_sim_sales s', ts: 's.sold_at',
    select: `COUNT(*)::int AS units,
             COALESCE(SUM(s.selling_price_snapshot), 0) AS revenue,
             COALESCE(SUM(s.real_price_snapshot), 0) AS cost,
             COALESCE(SUM(s.commission_points_snapshot), 0) AS points,
             COALESCE(SUM(s.commission_snapshot), 0) AS commission,
             COALESCE(SUM(s.selling_price_snapshot - s.real_price_snapshot + s.commission_points_snapshot), 0) AS profit,
             COALESCE(SUM(s.loyalty_redeemed_snapshot), 0) AS loyalty_pts,
             COUNT(*) FILTER (WHERE s.my_ooredoo_app_installed)::int AS app_installs,
             COALESCE(SUM(s.app_commission_snapshot) FILTER (WHERE s.my_ooredoo_app_installed), 0) AS app_commission`,
  },
  storm: {
    from: 'session_storm_entries s', ts: 's.entered_at',
    select: `COUNT(*)::int AS units,
             COALESCE(SUM(s.amount), 0) AS revenue,
             COALESCE(SUM(s.loyalty_redeemed_snapshot), 0) AS loyalty_pts`,
  },
  product: {
    from: 'session_accessory_sales s', ts: 's.sold_at', extraWhere: 'AND s.returned_at IS NULL',
    select: `COUNT(*)::int AS units,
             COALESCE(SUM(s.price_snapshot), 0) AS revenue,
             COALESCE(SUM(s.real_price_snapshot), 0) AS cost,
             COALESCE(SUM(s.commission_snapshot), 0) AS commission,
             COALESCE(SUM(s.price_snapshot - s.real_price_snapshot), 0) AS profit,
             COALESCE(SUM(s.loyalty_redeemed_snapshot), 0) AS loyalty_pts`,
  },
};

/** groupBy: null | 'day' | 'store' | 'cashier'. Returns { sim: rows, storm: rows, product: rows }. */
const loadSales = async (from, to, { storeId = null, groupBy = null } = {}) => {
  const groupExprs = {
    day: (src) => `to_char(${src.ts}::date, 'YYYY-MM-DD')`,
    store: () => 'cs.store_id',
    cashier: () => 'cs.cashier_id',
  };
  const out = {};
  await Promise.all(Object.entries(SALES_SOURCES).map(async ([key, src]) => {
    const g = groupBy ? groupExprs[groupBy](src) : null;
    const { rows } = await db.query(
      `SELECT ${g ? `${g} AS grp,` : ''} ${src.select}
         FROM ${src.from} JOIN cashier_sessions cs ON cs.id = s.session_id
        WHERE s.is_voided = FALSE ${src.extraWhere || ''} AND ${src.ts}::date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR cs.store_id = $3)
        ${g ? 'GROUP BY 1' : ''}`,
      [from, to, storeId]
    );
    out[key] = rows;
  }));
  return out;
};

const indexByGroup = (rows) => new Map(rows.map((r) => [String(r.grp), r]));

const buildMetrics = (sim = {}, storm = {}, prod = {}, ptVal = 1) => {
  const simLoyaltyDisc = round2(num(sim.loyalty_pts) * ptVal);
  const stormLoyaltyDisc = round2(num(storm.loyalty_pts) * ptVal);
  const prodLoyaltyDisc = round2(num(prod.loyalty_pts) * ptVal);
  const totalLoyaltyPts = num(sim.loyalty_pts) + num(storm.loyalty_pts) + num(prod.loyalty_pts);
  const totalLoyaltyDisc = round2(simLoyaltyDisc + stormLoyaltyDisc + prodLoyaltyDisc);

  const simProfitBeforeLoyalty = num(sim.profit);
  const productProfitBeforeLoyalty = num(prod.profit);
  const simProfit = round2(simProfitBeforeLoyalty - simLoyaltyDisc);
  const productProfit = round2(productProfitBeforeLoyalty - prodLoyaltyDisc);

  const totalRevenue = round2(num(sim.revenue) + num(storm.revenue) + num(prod.revenue));
  const netRevenue = round2(totalRevenue - totalLoyaltyDisc);
  const grossProfitBeforeLoyalty = round2(simProfitBeforeLoyalty + productProfitBeforeLoyalty);
  const grossProfit = round2(grossProfitBeforeLoyalty - totalLoyaltyDisc);

  return {
    sim: {
      units: num(sim.units),
      revenue: num(sim.revenue),
      cost: num(sim.cost),
      points: num(sim.points),
      commission: round2(num(sim.commission) + num(sim.app_commission)),
      profit_before_loyalty: simProfitBeforeLoyalty,
      loyalty_discount_dzd: simLoyaltyDisc,
      profit: simProfit,
    },
    product: {
      units: num(prod.units),
      revenue: num(prod.revenue),
      cost: num(prod.cost),
      commission: num(prod.commission),
      profit_before_loyalty: productProfitBeforeLoyalty,
      loyalty_discount_dzd: prodLoyaltyDisc,
      profit: productProfit,
    },
    storm: {
      entries: num(storm.units),
      amount: num(storm.revenue),
      loyalty_discount_dzd: stormLoyaltyDisc,
    },
    app_installation: { count: num(sim.app_installs), commission: num(sim.app_commission) },
    loyalty_points_redeemed: totalLoyaltyPts,
    loyalty_discount_dzd: totalLoyaltyDisc,
    total_revenue: totalRevenue,
    net_revenue: netRevenue,
    gross_profit_before_loyalty: grossProfitBeforeLoyalty,
    gross_profit: grossProfit,
    margin_pct: totalRevenue > 0 ? (grossProfit / totalRevenue) * 100 : 0,
  };
};

// ═════════════════════════════════════════════════════════════════════════════
// CASHIER RANKING — sort cashiers by their work: product | sim | storm | app_installation
// ═════════════════════════════════════════════════════════════════════════════

// Null-prototype lookup tables + Object.hasOwn prevent prototype property access (MD-06)
const RANKING_KEYS = Object.freeze(Object.assign(Object.create(null), {
  product:          Object.freeze(Object.assign(Object.create(null), { count: 'product_units', amount: 'product_revenue', profit: 'product_profit' })),
  sim:              Object.freeze(Object.assign(Object.create(null), { count: 'sim_units',     amount: 'sim_revenue',     profit: 'sim_profit' })),
  storm:            Object.freeze(Object.assign(Object.create(null), { count: 'storm_entries', amount: 'storm_amount',    profit: 'storm_amount' })),
  app_installation: Object.freeze(Object.assign(Object.create(null), { count: 'app_installs',  amount: 'app_commission',  profit: 'app_commission' })),
}));
const DEFAULT_METRIC = Object.freeze(Object.assign(Object.create(null), {
  product: 'count',
  sim: 'count',
  storm: 'amount',
  app_installation: 'count',
}));

const rankMap = (list, key) => {
  const sorted = [...list].sort((a, b) => b[key] - a[key]);
  const ranks = new Map();
  sorted.forEach((c, i) => ranks.set(c.cashier_id, i > 0 && sorted[i - 1][key] === c[key] ? ranks.get(sorted[i - 1].cashier_id) : i + 1));
  return ranks;
};

const sortCashiers = (cashiers, by = 'sim', metric, order = 'desc', { countOnlyTieBreak = false } = {}) => {
  if (!Object.hasOwn(RANKING_KEYS, by)) {
    throw AppError.badRequest(`"by" must be one of: ${Object.keys(RANKING_KEYS).join(', ')}.`, 'INVALID_SORT');
  }
  const m = metric || DEFAULT_METRIC[by];
  if (!Object.hasOwn(RANKING_KEYS[by], m)) {
    throw AppError.badRequest('"metric" must be one of: count, amount, profit.', 'INVALID_METRIC');
  }
  if (!['asc', 'desc'].includes(order)) {
    throw AppError.badRequest('"order" must be asc or desc.', 'INVALID_ORDER');
  }

  const key = RANKING_KEYS[by][m];
  const dir = order === 'asc' ? 1 : -1;
  const perType = Object.create(null);
  for (const t of Object.keys(RANKING_KEYS)) {
    const typeMetric = countOnlyTieBreak ? 'count' : DEFAULT_METRIC[t];
    perType[t] = rankMap(cashiers, RANKING_KEYS[t][typeMetric]);
  }
  const chosenRanks = rankMap(cashiers, key);

  return [...cashiers]
    .sort((a, b) => {
      const primary = dir * (a[key] - b[key]);
      if (primary !== 0) return primary;
      if (!countOnlyTieBreak) {
        const profitDiff = (b.gross_profit || 0) - (a.gross_profit || 0);
        if (profitDiff !== 0) return profitDiff;
      } else {
        const unitsDiff = ((b.sim_units || 0) + (b.product_units || 0)) - ((a.sim_units || 0) + (a.product_units || 0));
        if (unitsDiff !== 0) return unitsDiff;
      }
      return String(a.cashier_full_name).localeCompare(String(b.cashier_full_name));
    })
    .map((c) => ({
      ...c,
      rank: chosenRanks.get(c.cashier_id),
      ranks: Object.fromEntries(Object.keys(RANKING_KEYS).map((t) => [t, perType[t].get(c.cashier_id)])),
      sorted_by: { by, metric: m, value: c[key] },
    }));
};

const loadCashierMetrics = async (from, to, storeId = null, ptVal = null) => {
  const resolvedPtVal = ptVal ?? await getPtVal();
  const [sales, { rows: users }] = await Promise.all([
    loadSales(from, to, { storeId, groupBy: 'cashier' }),
    db.query(
      `SELECT u.id, u.full_name, u.store_id, u.is_active, st.name AS store_name
         FROM users u LEFT JOIN stores st ON st.id = u.store_id WHERE u.role = 'cashier'`
    ),
  ]);
  const sim = indexByGroup(sales.sim), storm = indexByGroup(sales.storm), prod = indexByGroup(sales.product);

  return users
    .map((u) => {
      const id = String(u.id);
      const hasActivity = sim.has(id) || storm.has(id) || prod.has(id);
      const m = buildMetrics(sim.get(id), storm.get(id), prod.get(id), resolvedPtVal);
      return {
        _keep: hasActivity || (u.is_active && (!storeId || u.store_id === storeId)),
        cashier_id: u.id, cashier_full_name: u.full_name, store_id: u.store_id, store_name: u.store_name, is_active: u.is_active,
        product_units: m.product.units, product_revenue: m.product.revenue, product_profit: m.product.profit,
        sim_units: m.sim.units, sim_revenue: m.sim.revenue, sim_profit: m.sim.profit,
        storm_entries: m.storm.entries, storm_amount: m.storm.amount,
        app_installs: m.app_installation.count, app_commission: m.app_installation.commission,
        loyalty_discount_dzd: m.loyalty_discount_dzd,
        total_revenue: m.total_revenue,
        gross_profit: m.gross_profit,
      };
    })
    .filter((c) => c._keep)
    .map(({ _keep, ...c }) => c);
};

// ─── GET /api/reports/cashiers/ranking?by=sim&metric=count&order=desc&from&to&store_id&limit ─────
const getCashierRanking = asyncHandler(async (req, res) => {
  const today = todayStr();
  const { from, to } = validateDateRange(req.query.from || `${today.slice(0, 7)}-01`, req.query.to || today);
  const isAdmin = req.user.role === 'admin';

  // HI-09: Cashiers are strictly scoped to their own store and count-only metrics;
  // wholesale profits and cross-store revenue figures are never exposed to non-admins.
  let storeId = req.query.store_id ? parseId(req.query.store_id, 'store_id') : null;
  if (!isAdmin) {
    let userStoreId = req.user.store_id || null;
    if (!userStoreId) {
      const { rows: uRows } = await db.query(`SELECT store_id FROM users WHERE id = $1`, [req.user.id]);
      userStoreId = uRows[0]?.store_id || null;
    }
    if (!userStoreId) {
      throw AppError.forbidden('Cashier is not assigned to a store.', 'FORBIDDEN');
    }
    storeId = userStoreId;
  }

  const limit = req.query.limit ? Math.min(Math.max(parseInt(String(req.query.limit), 10) || 1, 1), 500) : null;

  const by = String(req.query.by || 'sim').toLowerCase();
  const order = String(req.query.order || 'desc').toLowerCase();
  let metric = req.query.metric ? String(req.query.metric).toLowerCase() : undefined;

  if (!isAdmin) {
    if (metric && metric !== 'count') {
      throw AppError.forbidden('Financial and profit ranking metrics are restricted to admins.', 'FORBIDDEN');
    }
    metric = 'count';
  }

  const cashiers = await loadCashierMetrics(from, to, storeId);
  let items = sortCashiers(cashiers, by, metric, order, { countOnlyTieBreak: !isAdmin });
  if (limit) items = items.slice(0, limit);

  if (!isAdmin) {
    items = items.map((c) => ({
      cashier_id: c.cashier_id,
      cashier_full_name: c.cashier_full_name,
      store_id: c.store_id,
      store_name: c.store_name,
      is_active: c.is_active,
      product_units: c.product_units,
      sim_units: c.sim_units,
      storm_entries: c.storm_entries,
      app_installs: c.app_installs,
      rank: c.rank,
      ranks: c.ranks,
      sorted_by: c.sorted_by,
    }));
  }

  const resolvedMetric = metric || DEFAULT_METRIC[by];
  sendSuccess(res, { from, to, store_id: storeId, by, metric: resolvedMetric, order, count: items.length, items });
});

// ═════════════════════════════════════════════════════════════════════════════
// STATISTICS — sales, cashiers, expenses, advances, profit
// GET /api/reports/stats?from&to&store_id
// ═════════════════════════════════════════════════════════════════════════════

const getStatistics = asyncHandler(async (req, res) => {
  const today = todayStr();
  const { from, to } = validateDateRange(req.query.from || `${today.slice(0, 7)}-01`, req.query.to || today);
  const storeId = req.query.store_id ? parseId(req.query.store_id, 'store_id') : null;
  const ptVal = await getPtVal();

  const days = daysBetween(from, to);
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  const prevFrom = sameMonth ? addMonths(from, -1) : addDays(from, -days);
  const prevTo   = sameMonth ? addMonths(to, -1)   : addDays(from, -1);

  const [
    current, previous, byDay, byStore, cashiers, { rows: storeRows },
    { rows: expenseRows }, { rows: advanceRows }, { rows: outstandingRows }, { rows: debtRows },
    prelevementInfo, manualRewards, prevManualRewards, basketMetrics, customerTraffic,
  ] = await Promise.all([
    loadSales(from, to, { storeId }),
    loadSales(prevFrom, prevTo, { storeId }),
    loadSales(from, to, { storeId, groupBy: 'day' }),
    loadSales(from, to, { storeId, groupBy: 'store' }),
    loadCashierMetrics(from, to, storeId, ptVal),
    db.query(`SELECT id, name FROM stores`),
    db.query(
      `SELECT re.store_id, re.category,
              COALESCE(SUM(re.amount) FILTER (WHERE COALESCE(re.is_system_sweep, FALSE) = FALSE AND COALESCE(re.description, '') NOT LIKE $4), 0) AS amt,
              COALESCE(SUM(re.amount) FILTER (WHERE COALESCE(re.is_system_sweep, FALSE) = TRUE OR COALESCE(re.description, '') LIKE $4), 0)       AS swept
         FROM register_expenses re
        WHERE re.is_voided = FALSE AND re.expense_date BETWEEN $1 AND $2 AND ($3::int IS NULL OR re.store_id = $3)
        GROUP BY re.store_id, re.category`,
      [from, to, storeId, SWEEP_DESC_PREFIX]
    ),
    db.query(
      `SELECT COALESCE(ca.cashier_id, -ca.staff_id) AS cashier_id,
              COALESCE(u.full_name, sm.full_name) AS full_name,
              COALESCE(SUM(ca.amount) FILTER (WHERE ca.direction = 'advance'), 0)   AS advanced,
              COALESCE(SUM(ca.amount) FILTER (WHERE ca.direction = 'repayment'), 0) AS repaid
         FROM cashier_advances ca
         LEFT JOIN users u ON u.id = ca.cashier_id
         LEFT JOIN staff_members sm ON sm.id = ca.staff_id
        WHERE ca.is_voided = FALSE
          AND ca.created_at::date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR u.store_id = $3)
        GROUP BY 1, 2`,
      [from, to, storeId]
    ),
    db.query(
      `SELECT COALESCE(ca.cashier_id, -ca.staff_id) AS cashier_id,
              COALESCE(u.full_name, sm.full_name) AS full_name,
              SUM(CASE WHEN ca.direction = 'advance' THEN ca.amount ELSE -ca.amount END) AS outstanding
         FROM cashier_advances ca
         LEFT JOIN users u ON u.id = ca.cashier_id
         LEFT JOIN staff_members sm ON sm.id = ca.staff_id
        WHERE ca.is_voided = FALSE
          AND ($1::int IS NULL OR u.store_id = $1)
        GROUP BY 1, 2
       HAVING SUM(CASE WHEN ca.direction = 'advance' THEN ca.amount ELSE -ca.amount END) > 0
        ORDER BY outstanding DESC`,
      [storeId]
    ),
    db.query(
      `SELECT COALESCE(SUM(sd.amount), 0) AS total, COUNT(*)::int AS count
         FROM session_debts sd JOIN cashier_sessions cs ON cs.id = sd.session_id
        WHERE sd.is_voided = FALSE AND sd.entered_at::date BETWEEN $1 AND $2 AND ($3::int IS NULL OR cs.store_id = $3)`,
      [from, to, storeId]
    ),
    storeId ? Promise.resolve({ manual_recharges: 0, prelevement: 0, by_month: [] }) : getPrelevementForRange(from, to),
    storeId ? Promise.resolve(0) : getManualRewards(from, to, ptVal),
    storeId ? Promise.resolve(0) : getManualRewards(prevFrom, prevTo, ptVal),
    getBasketMetrics(from, to, { storeId, ptVal }),
    getCustomerTrafficMetrics(from, to, { storeId }),
  ]);

  const storeName = new Map(storeRows.map((s) => [s.id, s.name]));

  // ── Sales & profit ─────────────────────────────────────────────────────────
  const cur = buildMetrics(current.sim[0], current.storm[0], current.product[0], ptVal);
  const prev = buildMetrics(previous.sim[0], previous.storm[0], previous.product[0], ptVal);

  // ── Expenses (the nightly cash sweep is NOT an expense) ───────────────────
  const expenses = { total: 0, by_category: { utility: 0, inventory: 0, other: 0 }, by_store: new Map() };
  let cashCollected = 0;
  for (const e of expenseRows) {
    const amt = num(e.amt);
    expenses.total += amt;
    expenses.by_category[e.category] = (expenses.by_category[e.category] || 0) + amt;
    expenses.by_store.set(e.store_id, (expenses.by_store.get(e.store_id) || 0) + amt);
    cashCollected += num(e.swept);
  }

  // ── Advances ───────────────────────────────────────────────────────────────
  const advanced = advanceRows.reduce((s, a) => s + num(a.advanced), 0);
  const repaid = advanceRows.reduce((s, a) => s + num(a.repaid), 0);

  // ── Profit: gross = SIM profit + product profit + rewards - loyalty discounts ──
  //    net   = gross - expenses - (salaries for payroll month + unrecovered advances)
  const profitWithRewards = round2(cur.gross_profit + manualRewards);
  const profitBeforeLoyaltyWithRewards = round2(cur.gross_profit_before_loyalty + manualRewards);
  const netAdj = await getNetAdjustments(from, to, storeId);
  const netProfit = round2(profitWithRewards - expenses.total - netAdj.salary_cost - netAdj.advances_cost);

  // ── Daily series ───────────────────────────────────────────────────────────
  const simD = indexByGroup(byDay.sim), stormD = indexByGroup(byDay.storm), prodD = indexByGroup(byDay.product);
  const allDays = Array.from(new Set([...simD.keys(), ...stormD.keys(), ...prodD.keys()])).sort();
  const daily = allDays.map((d) => {
    const m = buildMetrics(simD.get(d), stormD.get(d), prodD.get(d), ptVal);
    return {
      date: d,
      sim_revenue: m.sim.revenue,
      sim_profit: m.sim.profit,
      product_revenue: m.product.revenue,
      product_profit: m.product.profit,
      storm_amount: m.storm.amount,
      loyalty_discount_dzd: m.loyalty_discount_dzd,
      total_revenue: m.total_revenue,
      gross_profit: m.gross_profit,
    };
  });

  // ── Per store ──────────────────────────────────────────────────────────────
  const simS = indexByGroup(byStore.sim), stormS = indexByGroup(byStore.storm), prodS = indexByGroup(byStore.product);
  const storeIds = new Set([...simS.keys(), ...stormS.keys(), ...prodS.keys(), ...Array.from(expenses.by_store.keys()).map(String)]);
  const per_store = Array.from(storeIds).map((sid) => {
    const m = buildMetrics(simS.get(sid), stormS.get(sid), prodS.get(sid), ptVal);
    const exp = expenses.by_store.get(Number(sid)) || 0;
    return { store_id: Number(sid), store_name: storeName.get(Number(sid)) || null, ...m, expenses: exp, profit_after_expenses: round2(m.gross_profit - exp) };
  }).sort((a, b) => b.gross_profit - a.gross_profit);

  // ── Cashiers ───────────────────────────────────────────────────────────────
  const leader = (by) => { const [top] = sortCashiers(cashiers, by); return top && top.sorted_by.value > 0 ? { cashier_id: top.cashier_id, cashier_full_name: top.cashier_full_name, value: top.sorted_by.value } : null; };
  const byProfit = [...cashiers].sort((a, b) => b.gross_profit - a.gross_profit);

  sendSuccess(res, {
    from, to, store_id: storeId, days,

    sales: {
      total_revenue: cur.total_revenue,
      net_revenue: cur.net_revenue,
      loyalty_discount_dzd: cur.loyalty_discount_dzd,
      loyalty_points_redeemed: cur.loyalty_points_redeemed,
      sim: cur.sim,
      product: cur.product,
      storm: cur.storm,
      app_installation: cur.app_installation,
      units_sold: cur.sim.units + cur.product.units,
    },

    basket_metrics: basketMetrics,
    customer_traffic: customerTraffic,

    profit: {
      rule: 'gross_profit = sim_profit + product_profit + manual_rewards - loyalty_discount_dzd',
      sim_profit: cur.sim.profit,
      product_profit: cur.product.profit,
      sales_profit: cur.gross_profit,
      gross_profit_before_loyalty: profitBeforeLoyaltyWithRewards,
      loyalty_discount_dzd: cur.loyalty_discount_dzd,
      manual_rewards: manualRewards,
      gross_profit: profitWithRewards,
      margin_pct: cur.total_revenue > 0 ? (profitWithRewards / cur.total_revenue) * 100 : 0,
      manual_recharges: prelevementInfo.manual_recharges,
      prelevement: prelevementInfo.prelevement,
      prelevement_included: !storeId,
      expenses: expenses.total,
      card_payments: netAdj.card_payments,
      salary_cost: netAdj.salary_cost,
      advances_cost: netAdj.advances_cost,
      net_profit: netProfit,
    },

    previous_period: {
      from: prevFrom, to: prevTo,
      total_revenue: prev.total_revenue, gross_profit: round2(prev.gross_profit + prevManualRewards),
      change_pct: { total_revenue: pctChange(cur.total_revenue, prev.total_revenue), gross_profit: pctChange(profitWithRewards, prev.gross_profit + prevManualRewards) },
    },

    daily,
    per_store,

    cashiers: {
      active_count: cashiers.filter((c) => c.is_active).length,
      with_sales_count: cashiers.filter((c) => c.total_revenue > 0).length,
      top: { sim: leader('sim'), product: leader('product'), storm: leader('storm'), app_installation: leader('app_installation') },
      top_by_profit: byProfit.slice(0, 5).map((c) => ({ cashier_id: c.cashier_id, cashier_full_name: c.cashier_full_name, store_name: c.store_name, total_revenue: c.total_revenue, gross_profit: c.gross_profit })),
    },

    expenses: {
      total: expenses.total,
      by_category: expenses.by_category,
      by_store: Array.from(expenses.by_store, ([sid, amount]) => ({ store_id: sid, store_name: storeName.get(sid) || null, amount })),
      cash_collected_not_counted: cashCollected,
    },

    advances: {
      advanced, repaid, net_period: round2(advanced - repaid),
      outstanding_total: round2(outstandingRows.reduce((s, r) => s + num(r.outstanding), 0)),
      outstanding_by_cashier: outstandingRows.map((r) => ({ cashier_id: r.cashier_id, cashier_full_name: r.full_name, outstanding: num(r.outstanding) })),
    },

    debts: { total: num(debtRows[0]?.total), count: debtRows[0]?.count || 0 },

    prelevement_by_month: prelevementInfo.by_month,
  });
});

module.exports = {
  generateDailyReport, previewDailyReport, getReports, getReportById,
  getDateRangeReport, exportDateRangeCsv, exportReportCsv, getMonthlySummary, getTopRollup,
  getCashierHistory, getAuditLog,
  getCashierRanking, getStatistics, sortCashiers,
};