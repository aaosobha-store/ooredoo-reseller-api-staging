'use strict';

const db = require('../config/db');

// Manual Side-Ledger items (RECHARGE / REWARD) in global_pool_state (HI-15, MD-02, LO-05):
//   - Respects COALESCE(g.is_voided, FALSE) = FALSE
//   - Prefers typed g.action_type & g.manual_amount columns
//   - Falls back to anchored LIKE '[RECHARGE] %' / '[REWARD] %' only for legacy rows where action_type IS NULL
const MANUAL_ITEMS_SQL = `
  SELECT g.id,
         g.updated_at AS created_at,
         (g.updated_at AT TIME ZONE 'Africa/Algiers')::date AS local_date,
         g.updated_by,
         COALESCE(
           g.action_type,
           CASE
             WHEN g.notes LIKE '[RECHARGE] %' THEN 'RECHARGE'
             WHEN g.notes LIKE '[REWARD] %'   THEN 'REWARD'
             ELSE NULL
           END
         ) AS type,
         COALESCE(
           g.manual_amount,
           CASE WHEN t.tok ~ '^-?[0-9]+([.][0-9]+)?$' THEN t.tok::numeric ELSE 0 END
         ) AS amount,
         CASE WHEN strpos(COALESCE(g.notes, ''), ' | ') > 0
              THEN btrim(substr(g.notes, strpos(g.notes, ' | ') + 3))
              ELSE '' END AS note
    FROM global_pool_state g
    CROSS JOIN LATERAL (
      SELECT split_part(split_part(COALESCE(g.notes, ''), '] ', 2), ' ', 1) AS tok
    ) t
   WHERE COALESCE(g.is_voided, FALSE) = FALSE
     AND (
       g.action_type IN ('RECHARGE', 'REWARD')
       OR (g.action_type IS NULL AND (g.notes LIKE '[RECHARGE] %' OR g.notes LIKE '[REWARD] %'))
     )`;

const pad = (n) => String(n).padStart(2, '0');

/** "YYYY-MM" key for a month value that may be a Date or a 'YYYY-MM-DD' string. */
const monthKey = (m) => {
  if (m instanceof Date) return `${m.getFullYear()}-${pad(m.getMonth() + 1)}`;
  return String(m).slice(0, 7);
};

/**
 * Manual recharges added in [from, to] (calendar days in Africa/Algiers), grouped by month.
 * wholeMonths = true widens the range to full calendar months (used by the monthly summary).
 * Returns { byMonth: Map('YYYY-MM' -> total), total }.
 */
const manualRechargesByMonth = async (from, to, { wholeMonths = false } = {}) => {
  const lower = wholeMonths ? `DATE_TRUNC('month', $1::date)::date` : `$1::date`;
  const upper = wholeMonths ? `(DATE_TRUNC('month', $2::date) + INTERVAL '1 month')::date` : `($2::date + 1)`;

  const { rows } = await db.query(
    `SELECT DATE_TRUNC('month', (m.created_at AT TIME ZONE 'Africa/Algiers')::date)::date AS month,
            COALESCE(SUM(m.amount), 0)                                                    AS total
       FROM (${MANUAL_ITEMS_SQL}) m
      WHERE m.type = 'RECHARGE'
        AND ($1::date IS NULL OR (m.created_at AT TIME ZONE 'Africa/Algiers')::date >= ${lower})
        AND ($2::date IS NULL OR (m.created_at AT TIME ZONE 'Africa/Algiers')::date <  ${upper})
      GROUP BY 1`,
    [from || null, to || null]
  );

  const byMonth = new Map();
  let total = 0;
  for (const r of rows) {
    const t = parseFloat(r.total) || 0;
    byMonth.set(monthKey(r.month), t);
    total += t;
  }
  return { byMonth, total };
};

module.exports = { MANUAL_ITEMS_SQL, manualRechargesByMonth, monthKey };
