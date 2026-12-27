'use strict';

const db = require('../config/db');
const AppError = require('./AppError');
const { parseId, parseDateTime, validateAmount } = require('./validators');

// Kept only so older imports do not break. The register ledger now ALWAYS records the closing
// net of debts, debt repayments, expenses, advances and card payments (same as expected_register_cash).
const NET_OF_DEBTS_AND_EXPENSES = true;

// The nightly cash sweep is stored in register_expenses but it is a cash collection, not an expense
// (same prefix as reportsController.SWEEP_DESC_PREFIX).
const SWEEP_DESC_PREFIX = 'Automatic Daily Cash Collection%';

const fmt = (n) => `${n.toFixed(2)} DZD`;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Money currently in a store's register = active "in" − active "out". Call inside a store-locked transaction. */
const storeBalance = async (client, storeId) => {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN total_amount ELSE -total_amount END), 0) AS balance
       FROM register_ledger
      WHERE store_id = $1 AND is_voided = FALSE`,
    [storeId]
  );
  return parseFloat(rows[0].balance) || 0;
};

// Serialises every money movement of one store (manual entries, salary payments, voids, session closings).
const lockStore = async (client, storeId) => {
  const { rows } = await client.query(`SELECT id FROM stores WHERE id = $1 FOR UPDATE`, [storeId]);
  if (!rows[0]) throw AppError.notFound('Store not found.', 'STORE_NOT_FOUND');
};

// ─── One calculation, used by "collect", "rebuild", live session totals, and register cash ───────
// $1 = session id. Produces the CTE `fin` (one row) with every amount, the net, the description
// and the ledger timestamp.
//   net = SIM + Storm + Products (cash actually paid: price minus loyalty points redeemed)
//         + Debt Repayments (physical cash paid back by customers during this shift)
//         − Debts − Expenses − Advances − Card payments
// Sums are taken per table (never joined together) so rows are not multiplied.
const SESSION_CALC_CTE = `
  pt AS (
    SELECT COALESCE((SELECT value::numeric FROM loyalty_settings WHERE key = 'point_to_dzd_value'), 1) AS v
  ),
  raw AS (
    SELECT cs.id AS session_id, cs.store_id, cs.cashier_id, cs.session_date, cs.closed_at,
           cs.opening_cash, cs.status,
           u.full_name AS cashier_name, st.name AS store_name,
           ROUND(COALESCE(sim.amount,   0), 2) AS sim_amount,
           ROUND(COALESCE(storm.amount, 0), 2) AS storm_amount,
           ROUND(COALESCE(prod.amount,  0), 2) AS product_amount,
           ROUND(COALESCE(dr.amount,    0), 2) AS debt_repayments_amount,
           ROUND(COALESCE(de.amount,    0), 2) AS debts_amount,
           ROUND(COALESCE(ex.amount,    0), 2) AS expenses_amount,
           ROUND(COALESCE(adv.amount,   0), 2) AS advances_amount,
           ROUND(COALESCE(card.amount,  0), 2) AS card_amount,
           ROUND(COALESCE(ret.amount,   0), 2) AS refunds_amount
      FROM cashier_sessions cs
      JOIN users  u  ON u.id  = cs.cashier_id
      JOIN stores st ON st.id = cs.store_id
      CROSS JOIN pt
      LEFT JOIN LATERAL (
        SELECT SUM(x.selling_price_snapshot - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v) AS amount
          FROM session_sim_sales x WHERE x.session_id = cs.id AND x.is_voided = FALSE
      ) sim ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(x.amount - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v) AS amount
          FROM session_storm_entries x WHERE x.session_id = cs.id AND x.is_voided = FALSE
      ) storm ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(x.price_snapshot - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v) AS amount
          FROM session_accessory_sales x WHERE x.session_id = cs.id AND x.is_voided = FALSE AND x.returned_at IS NULL
      ) prod ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(x.amount) AS amount
          FROM session_debt_repayments x WHERE x.session_id = cs.id AND x.is_voided = FALSE
      ) dr ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(x.amount) AS amount
          FROM session_debts x WHERE x.session_id = cs.id AND x.is_voided = FALSE
      ) de ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(x.amount) AS amount
          FROM register_expenses x
         WHERE x.session_id = cs.id AND x.is_voided = FALSE
           AND COALESCE(x.is_system_sweep, FALSE) = FALSE
           AND COALESCE(x.description, '') NOT LIKE '${SWEEP_DESC_PREFIX}'
      ) ex ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(x.amount) AS amount
          FROM cashier_advances x
         WHERE x.session_id = cs.id AND x.direction = 'advance' AND x.is_voided = FALSE
      ) adv ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(x.amount) AS amount
          FROM session_card_payments x WHERE x.session_id = cs.id AND x.is_voided = FALSE
      ) card ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(x.refund_amount) AS amount
          FROM customer_returns x WHERE x.refund_session_id = cs.id
      ) ret ON TRUE
     WHERE cs.id = $1
  ),
  calc AS (
    SELECT r.*,
           r.sim_amount + r.storm_amount + r.product_amount + r.debt_repayments_amount
             - r.debts_amount - r.expenses_amount - r.advances_amount - r.card_amount - r.refunds_amount AS net_amount,
           -- A force-closed or late-closed session still belongs to its own day in the date filters.
           LEAST(COALESCE(r.closed_at, NOW()),
                 ((r.session_date + 1)::timestamp - INTERVAL '1 second')::timestamptz) AS ledger_created_at
      FROM raw r
  ),
  fin AS (
    SELECT c.*,
           LEFT(
             'Daily closing — ' || c.cashier_name || ' (' || c.store_name || ')'
             || ' | Sales ' || to_char(c.sim_amount + c.storm_amount + c.product_amount, 'FM999999990.00')
             || ' (SIM ' || to_char(c.sim_amount, 'FM999999990.00')
             || ' + Storm ' || to_char(c.storm_amount, 'FM999999990.00')
             || ' + Products ' || to_char(c.product_amount, 'FM999999990.00') || ')'
             || CASE WHEN c.debt_repayments_amount > 0
                     THEN ' + Debt Repaid ' || to_char(c.debt_repayments_amount, 'FM999999990.00')
                     ELSE '' END
             || ' | Deducted: ' || COALESCE(NULLIF(concat_ws(', ',
                  CASE WHEN c.debts_amount    > 0 THEN 'debts '    || to_char(c.debts_amount,    'FM999999990.00') END,
                  CASE WHEN c.expenses_amount > 0 THEN 'expenses ' || to_char(c.expenses_amount, 'FM999999990.00') END,
                  CASE WHEN c.advances_amount > 0 THEN 'advances ' || to_char(c.advances_amount, 'FM999999990.00') END,
                  CASE WHEN c.card_amount     > 0 THEN 'card '     || to_char(c.card_amount,     'FM999999990.00') END,
                  CASE WHEN c.refunds_amount  > 0 THEN 'refunds '  || to_char(c.refunds_amount,  'FM999999990.00') END
                ), ''), 'nothing')
             || ' | Net ' || to_char(c.net_amount, 'FM999999990.00') || ' DZD',
             500) AS description
      FROM calc c
  )`;

/**
 * Per-table LATERAL live session totals (replaces direct queries on v_session_live_totals).
 * Never multiplies rows across tables, deducts loyalty point discounts, card payments,
 * expenses, debts, and advances, adds debt repayments, and includes app install commissions.
 * (MD-15: Runtime DDL removed; schema managed via migrations.)
 */
const getLiveSessionTotals = async (client, { sessionId = null, storeId = null, onlyOpen = false } = {}) => {
  const params = [];
  const conds = [];

  if (sessionId !== null && sessionId !== undefined) {
    params.push(sessionId);
    conds.push(`cs.id = $${params.length}`);
  }
  if (storeId !== null && storeId !== undefined) {
    params.push(storeId);
    conds.push(`cs.store_id = $${params.length}`);
  }
  if (onlyOpen) {
    conds.push(`cs.status = 'open'`);
  }

  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

  const { rows } = await client.query(
    `WITH lpt AS (
       SELECT COALESCE((SELECT value::numeric FROM loyalty_settings WHERE key = 'point_to_dzd_value'), 1) AS v
     )
     SELECT
       cs.id                                                      AS session_id,
       cs.cashier_id,
       u.full_name                                                AS cashier_name,
       cs.store_id,
       st.name                                                    AS store_name,
       cs.session_date,
       cs.created_at,
       cs.closed_at,
       ROUND(COALESCE(cs.opening_cash, 0), 2)                     AS opening_cash,
       cs.status,
       COALESCE(NULLIF(u.work_start_time, ''), '08:00')           AS work_start_time,
       COALESCE(NULLIF(u.work_end_time, ''), '15:00')             AS work_end_time,
       COALESCE(u.days_off, '')                                   AS days_off,

       COALESCE(sim.units_sold, 0)::int                           AS sim_units_sold,
       ROUND(COALESCE(sim.real_price, 0), 2)                      AS sim_total_real_price,
       ROUND(COALESCE(sim.selling_price, 0), 2)                   AS sim_total_selling_price,
       ROUND(COALESCE(sim.points, 0), 2)                          AS sim_total_points,
       ROUND(COALESCE(sim.commission, 0), 2)                      AS sim_total_commission,
       COALESCE(sim.app_installs, 0)::int                         AS app_installs_count,
       ROUND(
         CASE WHEN COALESCE(u.app_commission_enabled, TRUE)
              THEN COALESCE(sim.app_commission, 0)
              ELSE 0 END,
       2)                                                         AS sim_total_app_commission,
       ROUND(COALESCE(sim.profit, 0), 2)                          AS sim_total_profit,
       ROUND(COALESCE(sim.cash_paid, 0), 2)                       AS sim_cash,

       ROUND(COALESCE(storm.selling_price, 0), 2)                 AS storm_total,
       ROUND(COALESCE(storm.cash_paid, 0), 2)                     AS storm_cash,
       pt.storm_threshold                                         AS daily_storm_threshold,
       (COALESCE(storm.selling_price, 0) > pt.storm_threshold)    AS daily_storm_target_met,
       ROUND(
         CASE WHEN COALESCE(u.daily_storm_bonus_enabled, TRUE)
                   AND COALESCE(storm.selling_price, 0) > pt.storm_threshold
              THEN pt.storm_bonus_rate
              ELSE 0 END,
       2)                                                         AS daily_storm_bonus,

       COALESCE(nc.total_created_count, 0)::int                   AS new_clients_total_created,
       COALESCE(nc.invalid_clients_count, 0)::int                 AS new_clients_invalid_count,
       COALESCE(nc.clients_count, 0)::int                         AS new_clients_count,
       pt.new_client_rate                                         AS new_client_commission_rate,
       ROUND(COALESCE(nc.invalid_clients_count, 0) * pt.new_client_rate, 2) AS new_client_commission_deducted,
       ROUND(
         CASE WHEN COALESCE(u.new_client_commission_enabled, TRUE)
              THEN COALESCE(nc.clients_count, 0) * pt.new_client_rate
              ELSE 0 END,
       2)                                                         AS new_client_commission,

       (
         EXTRACT(EPOCH FROM (
           ((cs.created_at AT TIME ZONE 'Africa/Algiers')::time) -
           (COALESCE(NULLIF(cs.shift_start_override, ''), NULLIF(u.work_start_time, ''), '08:00')::time)
         )) / 60.0 <= pt.grace_mins
       )                                                          AS opened_on_time,

       TRUE                                                       AS closed_on_time,

       ROUND(
         CASE WHEN COALESCE(u.hours_bonus_enabled, TRUE)
                   AND EXTRACT(EPOCH FROM (
                         ((cs.created_at AT TIME ZONE 'Africa/Algiers')::time) -
                         (COALESCE(NULLIF(cs.shift_start_override, ''), NULLIF(u.work_start_time, ''), '08:00')::time)
                       )) / 60.0 <= pt.grace_mins
              THEN pt.punct_bonus_rate
              ELSE 0 END,
       2)                                                         AS punctuality_bonus,
       pt.punct_bonus_rate                                        AS punctuality_daily_rate,

       ROUND(COALESCE(prod.selling_price, 0), 2)                  AS accessories_total,
       ROUND(COALESCE(prod.real_price, 0), 2)                     AS accessories_total_real_price,
       ROUND(COALESCE(prod.commission, 0), 2)                     AS accessories_total_commission,
       ROUND(COALESCE(prod.profit, 0), 2)                         AS accessories_total_profit,
       ROUND(COALESCE(prod.cash_paid, 0), 2)                      AS product_cash,

       ROUND(
         COALESCE(sim.loyalty_discount, 0) +
         COALESCE(storm.loyalty_discount, 0) +
         COALESCE(prod.loyalty_discount, 0),
       2)                                                         AS loyalty_discount_total,

       ROUND(
         COALESCE(sim.cash_paid, 0) +
         COALESCE(storm.cash_paid, 0) +
         COALESCE(prod.cash_paid, 0),
       2)                                                         AS sales_cash,

       ROUND(COALESCE(de.amount, 0), 2)                           AS debt_total,
       ROUND(COALESCE(dr.amount, 0), 2)                           AS debt_repayment_total,
       ROUND(COALESCE(ex.amount, 0), 2)                           AS register_expense_total,
       ROUND(COALESCE(ex.amount, 0), 2)                           AS expense_total,
       ROUND(COALESCE(adv.amount, 0), 2)                          AS advance_total,
       ROUND(COALESCE(card.amount, 0), 2)                         AS card_total,
       ROUND(COALESCE(ret.amount, 0), 2)                          AS refund_total,

       ROUND(
         COALESCE(cs.opening_cash, 0) +
         COALESCE(sim.cash_paid, 0) +
         COALESCE(storm.cash_paid, 0) +
         COALESCE(prod.cash_paid, 0) +
         COALESCE(dr.amount, 0) -
         COALESCE(de.amount, 0) -
         COALESCE(ex.amount, 0) -
         COALESCE(adv.amount, 0) -
         COALESCE(card.amount, 0) -
         COALESCE(ret.amount, 0),
       2)                                                         AS expected_register_cash,

       ROUND(
         COALESCE(sim.commission, 0) +
         COALESCE(prod.commission, 0) +
         CASE WHEN COALESCE(u.app_commission_enabled, TRUE)
              THEN COALESCE(sim.app_commission, 0)
              ELSE 0 END +
         CASE WHEN COALESCE(u.new_client_commission_enabled, TRUE)
              THEN COALESCE(nc.clients_count, 0) * pt.new_client_rate
              ELSE 0 END +
         CASE WHEN COALESCE(u.daily_storm_bonus_enabled, TRUE)
                   AND COALESCE(storm.selling_price, 0) > pt.storm_threshold
              THEN pt.storm_bonus_rate
              ELSE 0 END +
         CASE WHEN COALESCE(u.hours_bonus_enabled, TRUE)
                   AND EXTRACT(EPOCH FROM (
                         ((cs.created_at AT TIME ZONE 'Africa/Algiers')::time) -
                         (COALESCE(NULLIF(cs.shift_start_override, ''), NULLIF(u.work_start_time, ''), '08:00')::time)
                       )) / 60.0 <= pt.grace_mins
              THEN pt.punct_bonus_rate
              ELSE 0 END,
       2)                                                         AS total_cashier_benefit
     FROM cashier_sessions cs
     JOIN users  u  ON u.id  = cs.cashier_id
     JOIN stores st ON st.id = cs.store_id
     CROSS JOIN lpt
     LEFT JOIN LATERAL (
       SELECT
         lpt.v,
         COALESCE((SELECT h.sim_commission FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 0) AS sim_comm_rate,
         COALESCE((SELECT h.app_install_commission FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 0) AS app_comm_rate,
         COALESCE((SELECT h.new_client_commission FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 0) AS new_client_rate,
         COALESCE((SELECT h.daily_storm_threshold FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 25000) AS storm_threshold,
         COALESCE((SELECT h.daily_storm_bonus FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 0) AS storm_bonus_rate,
         COALESCE((SELECT h.punctuality_daily_bonus FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 0) AS punct_bonus_rate,
         COALESCE((SELECT h.punctuality_grace_minutes FROM payroll_settings_history h WHERE h.effective_from <= cs.session_date ORDER BY h.effective_from DESC, h.id DESC LIMIT 1), 15) AS grace_mins
     ) pt ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         COUNT(*)                                                                                   AS units_sold,
         SUM(x.real_price_snapshot)                                                                 AS real_price,
         SUM(x.selling_price_snapshot)                                                              AS selling_price,
         SUM(COALESCE(x.commission_points_snapshot, 0))                                             AS points,
         SUM(CASE WHEN COALESCE(x.commission_snapshot, 0) > 0
                  THEN x.commission_snapshot
                  ELSE pt.sim_comm_rate END)                                                        AS commission,
         COUNT(*) FILTER (WHERE COALESCE(x.my_ooredoo_app_installed, FALSE))                        AS app_installs,
         SUM(CASE WHEN COALESCE(x.my_ooredoo_app_installed, FALSE)
                  THEN (CASE WHEN COALESCE(x.app_commission_snapshot, 0) > 0
                             THEN x.app_commission_snapshot
                             ELSE pt.app_comm_rate END)
                  ELSE 0 END)                                                                       AS app_commission,
         SUM(COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)                                       AS loyalty_discount,
         SUM(x.selling_price_snapshot - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)            AS cash_paid,
         SUM(COALESCE(x.commission_points_snapshot, 0) + x.selling_price_snapshot
             - x.real_price_snapshot - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)             AS profit
       FROM session_sim_sales x
       WHERE x.session_id = cs.id AND x.is_voided = FALSE
     ) sim ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         SUM(x.amount)                                                                              AS selling_price,
         SUM(COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)                                       AS loyalty_discount,
         SUM(x.amount - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)                            AS cash_paid
       FROM session_storm_entries x
       WHERE x.session_id = cs.id AND x.is_voided = FALSE
     ) storm ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         SUM(x.price_snapshot)                                                                      AS selling_price,
         SUM(COALESCE(x.unit_cost_snapshot, x.real_price_snapshot, 0))                              AS real_price,
         SUM(COALESCE(x.commission_snapshot, 0))                                                    AS commission,
         SUM(COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)                                       AS loyalty_discount,
         SUM(x.price_snapshot - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)                    AS cash_paid,
         SUM(x.price_snapshot - COALESCE(x.unit_cost_snapshot, x.real_price_snapshot, 0)
             - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)                                     AS profit
       FROM session_accessory_sales x
       WHERE x.session_id = cs.id AND x.is_voided = FALSE AND x.returned_at IS NULL
     ) prod ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         COUNT(*)::int AS total_created_count,
         COUNT(*) FILTER (WHERE cv.status = 'invalid')::int AS invalid_clients_count,
         COUNT(*) FILTER (
           WHERE COALESCE(cv.status, 'pending') <> 'invalid'
             AND (
               cv.status = 'valid'
               OR EXISTS (SELECT 1 FROM session_sim_sales s WHERE s.customer_id = c.id AND s.is_voided = FALSE)
               OR EXISTS (SELECT 1 FROM session_storm_entries s WHERE s.customer_id = c.id AND s.is_voided = FALSE)
               OR EXISTS (SELECT 1 FROM session_accessory_sales s WHERE s.customer_id = c.id AND s.is_voided = FALSE AND s.returned_at IS NULL)
             )
         )::int AS clients_count
         FROM customers c
         LEFT JOIN customer_validations cv ON cv.customer_id = c.id
        WHERE c.created_by = cs.cashier_id
          AND (c.created_at AT TIME ZONE 'Africa/Algiers')::date = cs.session_date
          AND c.phone_number <> 'LEGACY-UNKNOWN'
          AND c.phone_number ~ '^\+?[0-9]{8,15}$'
     ) nc ON TRUE
     LEFT JOIN LATERAL (
       SELECT SUM(x.amount) AS amount
       FROM session_debts x
       WHERE x.session_id = cs.id AND x.is_voided = FALSE
     ) de ON TRUE
     LEFT JOIN LATERAL (
       SELECT SUM(x.amount) AS amount
       FROM session_debt_repayments x
       WHERE x.session_id = cs.id AND x.is_voided = FALSE
     ) dr ON TRUE
     LEFT JOIN LATERAL (
       SELECT SUM(x.amount) AS amount
       FROM register_expenses x
       WHERE x.session_id = cs.id AND x.is_voided = FALSE
         AND COALESCE(x.is_system_sweep, FALSE) = FALSE
         AND COALESCE(x.description, '') NOT LIKE '${SWEEP_DESC_PREFIX}'
     ) ex ON TRUE
     LEFT JOIN LATERAL (
       SELECT SUM(x.amount) AS amount
       FROM cashier_advances x
       WHERE x.session_id = cs.id AND x.direction = 'advance' AND x.is_voided = FALSE
     ) adv ON TRUE
     LEFT JOIN LATERAL (
       SELECT SUM(x.amount) AS amount
       FROM session_card_payments x
       WHERE x.session_id = cs.id AND x.is_voided = FALSE
     ) card ON TRUE
     LEFT JOIN LATERAL (
       SELECT SUM(x.refund_amount) AS amount
       FROM customer_returns x
       WHERE x.refund_session_id = cs.id
     ) ret ON TRUE
     ${where}
     ORDER BY cs.store_id, u.full_name`,
    params
  );

  return rows.map((r) => ({
    ...r,
    opening_cash: r2(r.opening_cash),
    sim_units_sold: parseInt(r.sim_units_sold, 10) || 0,
    sim_total_real_price: r2(r.sim_total_real_price),
    sim_total_selling_price: r2(r.sim_total_selling_price),
    sim_total_points: r2(r.sim_total_points),
    sim_total_commission: r2(r.sim_total_commission),
    app_installs_count: parseInt(r.app_installs_count, 10) || 0,
    sim_total_app_commission: r2(r.sim_total_app_commission),
    sim_total_profit: r2(r.sim_total_profit),
    sim_cash: r2(r.sim_cash),
    storm_total: r2(r.storm_total),
    storm_cash: r2(r.storm_cash),
    daily_storm_threshold: r2(r.daily_storm_threshold),
    daily_storm_target_met: Boolean(r.daily_storm_target_met),
    daily_storm_bonus: r2(r.daily_storm_bonus),
    new_clients_total_created: parseInt(r.new_clients_total_created, 10) || 0,
    new_clients_invalid_count: parseInt(r.new_clients_invalid_count, 10) || 0,
    new_client_commission_rate: r2(r.new_client_commission_rate),
    new_client_commission_deducted: r2(r.new_client_commission_deducted),
    new_clients_count: parseInt(r.new_clients_count, 10) || 0,
    new_client_commission: r2(r.new_client_commission),
    opened_on_time: Boolean(r.opened_on_time),
    closed_on_time: Boolean(r.closed_on_time),
    punctuality_bonus: r2(r.punctuality_bonus),
    punctuality_daily_rate: r2(r.punctuality_daily_rate),
    accessories_total: r2(r.accessories_total),
    accessories_total_real_price: r2(r.accessories_total_real_price),
    accessories_total_commission: r2(r.accessories_total_commission),
    accessories_total_profit: r2(r.accessories_total_profit),
    product_cash: r2(r.product_cash),
    loyalty_discount_total: r2(r.loyalty_discount_total),
    sales_cash: r2(r.sales_cash),
    debt_total: r2(r.debt_total),
    debt_repayment_total: r2(r.debt_repayment_total),
    register_expense_total: r2(r.register_expense_total),
    expense_total: r2(r.expense_total),
    advance_total: r2(r.advance_total),
    card_total: r2(r.card_total),
    refund_total: r2(r.refund_total),
    expected_register_cash: r2(r.expected_register_cash),
    total_cashier_benefit: r2(r.total_cashier_benefit),
  }));
};

/**
 * Cash available for a register expense or cashier advance.
 *   admin   (sessionId = null) → the store's ledger balance
 *   cashier (open session id)  → ledger balance + the net cash his open session holds so far
 * Call it after lockStore() when the result is used to approve a withdrawal.
 * Returns both backend keys (ledger_balance, session_cash, available) and the full
 * breakdown keys used by RegisterExpenseModal.jsx (session_net, session_sales,
 * session_debt_repayments, session_debts, session_card, session_advance,
 * session_expenses, store_balance).
 */
/**
 * Store-level cash available for an admin withdrawal / salary payment / store expense (HI-13):
 *   storeBalance(storeId) + SUM(LEAST(0, expected_register_cash)) across currently open sessions at storeId.
 * Call inside a transaction after lockStore(client, storeId).
 */
const getStoreAvailableCash = async (client, storeId) => {
  const balance = await storeBalance(client, storeId);
  const openSessions = await getLiveSessionTotals(client, { storeId, onlyOpen: true });
  const openDeficit = openSessions.reduce(
    (sum, s) => sum + Math.min(0, Number(s.expected_register_cash) || 0),
    0
  );
  return r2(balance + openDeficit);
};

/**
 * Cash available for a register expense or cashier advance.
 *   admin   (sessionId = null) → storeBalance minus any net deficits across open sessions (HI-13)
 *   cashier (open session id)  → storeBalance + net cash of this open session (onlyOpen: true, HI-12)
 *                                minus any net deficits of other open sessions at the same store
 * Call it after lockStore() when the result is used to approve a withdrawal.
 */
const getRegisterCash = async (client, storeId, sessionId = null) => {
  const balance = await storeBalance(client, storeId);

  let sessionCash = 0;
  let sessionSales = 0;
  let sessionDebtRepayments = 0;
  let sessionDebts = 0;
  let sessionCard = 0;
  let sessionAdvance = 0;
  let sessionExpenses = 0;
  let sessionRefunds = 0;

  if (sessionId) {
    const totals = await getLiveSessionTotals(client, { sessionId, onlyOpen: true });
    if (totals[0]) {
      const t = totals[0];
      sessionSales = r2(t.sales_cash);
      sessionDebtRepayments = r2(t.debt_repayment_total);
      sessionDebts = r2(t.debt_total);
      sessionCard = r2(t.card_total);
      sessionAdvance = r2(t.advance_total);
      sessionExpenses = r2(t.register_expense_total);
      sessionRefunds = r2(t.refund_total);
      sessionCash = r2(t.expected_register_cash);
    }
  }

  const allOpenAtStore = await getLiveSessionTotals(client, { storeId, onlyOpen: true });
  const otherOpenDeficit = allOpenAtStore.reduce((sum, s) => {
    if (sessionId && Number(s.session_id) === Number(sessionId)) return sum;
    return sum + Math.min(0, Number(s.expected_register_cash) || 0);
  }, 0);

  return {
    store_id: storeId,
    session_id: sessionId || null,
    ledger_balance: r2(balance),
    store_balance: r2(balance),
    session_cash: r2(sessionCash),
    session_net: r2(sessionCash),
    session_sales: r2(sessionSales),
    session_debt_repayments: r2(sessionDebtRepayments),
    session_debts: r2(sessionDebts),
    session_card: r2(sessionCard),
    session_advance: r2(sessionAdvance),
    session_expenses: r2(sessionExpenses),
    session_refunds: r2(sessionRefunds),
    open_sessions_deficit: r2(otherOpenDeficit),
    available: r2(balance + sessionCash + otherOpenDeficit),
  };
};

/**
 * Writes the "money collected" entry for a closed session.
 * Safe to call twice: a session can only have one ACTIVE collection entry.
 */
const recordSessionCollection = async (client, sessionId, createdBy) => {
  const { rows } = await client.query(
    `WITH ${SESSION_CALC_CTE}
     INSERT INTO register_ledger
       (store_id, user_id, session_id, source, direction, entry_date, description,
        total_amount, sim_amount, storm_amount, product_amount, debts_amount, expenses_amount,
        advances_amount, card_amount, created_by, created_at)
     SELECT f.store_id, f.cashier_id, f.session_id, 'session', 'in', f.session_date, f.description,
            f.net_amount, f.sim_amount, f.storm_amount, f.product_amount, f.debts_amount, f.expenses_amount,
            f.advances_amount, f.card_amount, $2, f.ledger_created_at
       FROM fin f
     ON CONFLICT (session_id) WHERE source = 'session' AND is_voided = FALSE DO NOTHING
     RETURNING *`,
    [sessionId, createdBy]
  );
  return rows[0] || null;
};

/**
 * Recomputes the ACTIVE closing entry of an already CLOSED session after something inside it
 * was voided (a sale, debt, debt repayment, expense, advance, card payment...).
 * Call it inside the same transaction as the void.
 *   - open session            → nothing to do (the live totals update themselves) → returns null
 *   - no active closing entry → nothing to do (never collected, or an admin voided it on purpose)
 *   - the new total is lower  → the register must not end up in the red (VOID_WOULD_OVERDRAW)
 * Lock order is store → ledger row, the same as voidEntry.
 */
const rebuildSessionCollection = async (client, sessionId, { allowOverdraw = false } = {}) => {
  if (!sessionId) return null;
  const { rows: s } = await client.query(
    `SELECT store_id, status FROM cashier_sessions WHERE id = $1`, [sessionId]
  );
  if (!s[0] || s[0].status !== 'closed') return null;

  await lockStore(client, s[0].store_id);

  const { rows: cur } = await client.query(
    `SELECT id, total_amount FROM register_ledger
      WHERE session_id = $1 AND source = 'session' AND is_voided = FALSE
        FOR UPDATE`,
    [sessionId]
  );
  if (!cur[0]) return null;
  const oldTotal = parseFloat(cur[0].total_amount) || 0;

  const { rows } = await client.query(
    `WITH ${SESSION_CALC_CTE}
     UPDATE register_ledger l
        SET total_amount    = f.net_amount,
            sim_amount      = f.sim_amount,
            storm_amount    = f.storm_amount,
            product_amount  = f.product_amount,
            debts_amount    = f.debts_amount,
            expenses_amount = f.expenses_amount,
            advances_amount = f.advances_amount,
            card_amount     = f.card_amount,
            description     = f.description
       FROM fin f
      WHERE l.id = $2
      RETURNING l.*`,
    [sessionId, cur[0].id]
  );
  const entry = rows[0];

  // Also keep cashier_sessions.cash_discrepancy in sync if closing_cash was recorded
  await client.query(
    `UPDATE cashier_sessions
        SET cash_discrepancy = CASE WHEN closing_cash IS NOT NULL THEN ROUND(closing_cash - $2, 2) ELSE NULL END
      WHERE id = $1`,
    [sessionId, parseFloat(entry.total_amount) || 0]
  );

  if (!allowOverdraw && (parseFloat(entry.total_amount) || 0) < oldTotal - 0.001) {
    const balance = await storeBalance(client, entry.store_id);
    if (balance < -0.001) {
      throw AppError.conflict(
        `Cannot void: this register would end up at ${fmt(balance)} because the money was already taken. Void the withdrawal first.`,
        'VOID_WOULD_OVERDRAW'
      );
    }
  }
  return entry;
};

/**
 * The ONE way to close a session (cashier close and admin force-close both use it):
 * closes it, stores the counted cash + discrepancy, and writes the register ledger entry.
 * Call inside a transaction. Returns the closed session row, or null if it was not open.
 * @param {number|null} closingCash cash really counted in the drawer (null = not counted)
 */
const closeSessionTx = async (client, sessionId, closedBy, { closingCash = null } = {}) => {
  const validatedClosingCash = (closingCash !== null && closingCash !== undefined && closingCash !== '')
    ? validateAmount(closingCash, {
        min: 0,
        max: 9999999999.99,
        decimals_allowed: 2,
        fieldName: 'closing_cash',
      })
    : null;

  // Lock the session row first, then acquire the store lock (HI-12) so session closing
  // serializes cleanly against expenses, advances, card payments, and manual withdrawals.
  const { rows: lockedSess } = await client.query(
    `SELECT store_id, status FROM cashier_sessions WHERE id = $1 FOR UPDATE`,
    [sessionId]
  );
  if (!lockedSess[0] || lockedSess[0].status !== 'open') return null;

  const storeId = lockedSess[0].store_id;
  await lockStore(client, storeId);

  const totals = await getLiveSessionTotals(client, { sessionId, onlyOpen: true });
  const expected = totals[0] ? parseFloat(totals[0].expected_register_cash) || 0 : 0;
  const discrepancy = validatedClosingCash !== null
    ? Math.round((validatedClosingCash - expected) * 100) / 100
    : null;

  const { rows } = await client.query(
    `UPDATE cashier_sessions
        SET status = 'closed', closed_at = NOW(), closing_cash = $1, cash_discrepancy = $2
      WHERE id = $3 AND status = 'open'
      RETURNING *`,
    [validatedClosingCash, discrepancy, sessionId]
  );
  if (!rows[0]) return null;

  await recordSessionCollection(client, sessionId, closedBy);

  // Verify the resulting store register balance never drops below zero (HI-13)
  const finalBalance = await storeBalance(client, storeId);
  if (finalBalance < -0.001) {
    throw AppError.conflict(
      `Cannot close session: the store register balance would drop to ${fmt(finalBalance)}. Reconcile register withdrawals or void invalid deductions first.`,
      'INSUFFICIENT_REGISTER_CASH'
    ).withDetails({ store_id: storeId, resulting_balance: r2(finalBalance) });
  }

  return rows[0];
};

const STATUS1 = ['all', 'active', 'void'];
const STATUS2 = ['all', 'in', 'out'];

const whereOf = (conds) => (conds.length ? `WHERE ${conds.join(' AND ')}` : '');

/**
 * Turns the query string into SQL conditions (table alias `l`).
 *   scopeWhere : store + user + date range            → used for the summary cards
 *   rowWhere   : scope + status1 (active/void) + status2 (in/out) → used for the table
 * Both share the same positional `params`.
 */
const buildFilters = (query = {}) => {
  const params = [];
  const scope = [];

  if (query.store_id) { params.push(parseId(query.store_id, 'store_id')); scope.push(`l.store_id = $${params.length}`); }
  if (query.user_id)  { params.push(parseId(query.user_id, 'user_id'));   scope.push(`l.user_id = $${params.length}`); }

  let from = null;
  let to = null;
  if (query.from) {
    from = parseDateTime(query.from, 'from');
    params.push(from);
    scope.push(`l.created_at >= $${params.length}`);
  }
  if (query.to) {
    to = parseDateTime(query.to, 'to');
    params.push(to);
    scope.push(`l.created_at <= $${params.length}`);
  }
  if (from && to && Date.parse(from) > Date.parse(to)) {
    throw AppError.badRequest('"from" must be on or before "to".', 'INVALID_DATE_RANGE');
  }

  const status1 = query.status1 || 'all';
  const status2 = query.status2 || 'all';
  if (!STATUS1.includes(status1)) throw AppError.badRequest('status1 must be all, active or void.', 'VALIDATION_ERROR');
  if (!STATUS2.includes(status2)) throw AppError.badRequest('status2 must be all, in or out.', 'VALIDATION_ERROR');

  const rows = [...scope];
  if (status1 === 'active') rows.push('l.is_voided = FALSE');
  if (status1 === 'void')   rows.push('l.is_voided = TRUE');
  if (status2 === 'in')     rows.push(`l.direction = 'in'`);
  if (status2 === 'out')    rows.push(`l.direction = 'out'`);

  return { params, scopeConds: scope, scopeWhere: whereOf(scope), rowWhere: whereOf(rows) };
};

/**
 * Live totals of an OPEN session, used to validate card payments.
 *   sales : SIM + Storm + Products actually paid (selling price minus loyalty points redeemed) + Debt Repayments
 *   card  : active card payments recorded so far
 * Sums are taken per table (never joined) so rows are not multiplied.
 */
const sessionLiveTakings = async (client, sessionId) => {
  const { rows } = await client.query(
    `WITH pt AS (
       SELECT COALESCE((SELECT value::numeric FROM loyalty_settings WHERE key = 'point_to_dzd_value'), 1) AS v
     )
     SELECT
       ROUND(
         COALESCE((SELECT SUM(x.selling_price_snapshot - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)
                     FROM session_sim_sales x
                    WHERE x.session_id = $1 AND x.is_voided = FALSE), 0)
       + COALESCE((SELECT SUM(x.amount - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)
                     FROM session_storm_entries x
                    WHERE x.session_id = $1 AND x.is_voided = FALSE), 0)
       + COALESCE((SELECT SUM(x.price_snapshot - COALESCE(x.loyalty_redeemed_snapshot, 0) * pt.v)
                     FROM session_accessory_sales x
                    WHERE x.session_id = $1 AND x.is_voided = FALSE AND x.returned_at IS NULL), 0)
       + COALESCE((SELECT SUM(x.amount)
                     FROM session_debt_repayments x
                    WHERE x.session_id = $1 AND x.is_voided = FALSE), 0)
       , 2) AS sales,
       ROUND(
         COALESCE((SELECT SUM(x.amount)
                     FROM session_debts x
                    WHERE x.session_id = $1 AND x.is_voided = FALSE), 0)
       , 2) AS debts,
       ROUND(
         COALESCE((SELECT SUM(x.refund_amount)
                     FROM customer_returns x
                    WHERE x.refund_session_id = $1), 0)
       , 2) AS refunds,
       ROUND(
         COALESCE((SELECT SUM(x.amount)
                     FROM session_card_payments x
                    WHERE x.session_id = $1 AND x.is_voided = FALSE), 0)
       , 2) AS card
     FROM pt`,
    [sessionId]
  );
  const sales = parseFloat(rows[0].sales) || 0;
  const debts = parseFloat(rows[0].debts) || 0;
  const refunds = parseFloat(rows[0].refunds) || 0;
  const card = parseFloat(rows[0].card) || 0;
  const netCashSales = r2(Math.max(0, sales - debts - refunds));

  return {
    sales,
    debts,
    refunds,
    card,
    netCashSales,
  };
};

module.exports = {
  NET_OF_DEBTS_AND_EXPENSES, SWEEP_DESC_PREFIX,
  recordSessionCollection, rebuildSessionCollection, closeSessionTx,
  getLiveSessionTotals,
  buildFilters, storeBalance, getStoreAvailableCash, lockStore, sessionLiveTakings, getRegisterCash,
};