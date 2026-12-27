'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const storeAhla = require('./storeAhla');

async function sync(storeId, userId = null) {
  const live = await storeAhla.readBalance(storeId);
  return db.withTransaction(async client => {
    const store = await client.query(`SELECT id FROM stores
      WHERE id=$1 AND is_active AND ahla_revision=$2 FOR SHARE`,[storeId,live.revision]);
    if (!store.rowCount) throw AppError.conflict('Store credentials changed during sync. Sync again.', 'AHLA_CREDENTIALS_CHANGED');
    const { rows:[snapshot] } = await client.query(`INSERT INTO store_ahla_balances
      (store_id,credential_revision,balance,bonus,points,observed_at,created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,balance,bonus,points,observed_at`,
    [storeId,live.revision,live.balance,live.bonus,live.points,live.observed_at,userId]);
    if (userId) await client.query(`INSERT INTO audit_logs(user_id,action,table_name,record_id,store_id,description)
      VALUES($1,'INSERT','store_ahla_balances',$2,$3,'Synced store Ahla balances')`,[userId,snapshot.id,storeId]);
    return snapshot;
  });
}

const latest = async (storeId) => {
  const { rows:[value] } = await db.query(`SELECT b.id,b.balance,b.bonus,b.points,b.observed_at
    FROM store_ahla_balances b JOIN stores s ON s.id=b.store_id AND s.ahla_revision=b.credential_revision
    WHERE b.store_id=$1 ORDER BY b.observed_at DESC,b.id DESC LIMIT 1`,[storeId]);
  return value || null;
};

async function reconcile(storeId) {
  // Pin the reporting window to Algeria's 06:00 business-day boundary.
  const { rows:[r] } = await db.query(`
    WITH window_start AS (
      SELECT (date_trunc('day',now() AT TIME ZONE 'Africa/Algiers' - interval '6 hours') + interval '6 hours')
        AT TIME ZONE 'Africa/Algiers' AS starts_at
    ), snapshots AS (
      SELECT b.* FROM store_ahla_balances b JOIN stores s ON s.id=b.store_id AND s.ahla_revision=b.credential_revision
      CROSS JOIN window_start w WHERE b.store_id=$1 AND b.observed_at>=w.starts_at
    ), opening AS (
      SELECT * FROM snapshots ORDER BY observed_at,id LIMIT 1
    ), closing AS (
      SELECT * FROM snapshots ORDER BY observed_at DESC,id DESC LIMIT 1
    ), sim AS (
      SELECT COALESCE(sum(s.real_price_snapshot),0) AS cost,
        COALESCE(sum(s.commission_points_snapshot),0) AS earned
      FROM session_sim_sales s JOIN cashier_sessions cs ON cs.id=s.session_id
      CROSS JOIN opening o CROSS JOIN closing c
      WHERE cs.store_id=$1 AND NOT s.is_voided AND s.sold_at>o.observed_at AND s.sold_at<=c.observed_at
    ), storm AS (
      SELECT COALESCE(sum(COALESCE(substring(s.note FROM '\\(Orig: ([0-9]+(?:\\.[0-9]+)?)\\)')::numeric,s.amount)),0) AS sold
      FROM session_storm_entries s JOIN cashier_sessions cs ON cs.id=s.session_id
      CROSS JOIN opening o CROSS JOIN closing c
      WHERE cs.store_id=$1 AND NOT s.is_voided AND NOT COALESCE(s.is_sim_swap,FALSE)
        AND s.entered_at>o.observed_at AND s.entered_at<=c.observed_at
    )
    SELECT w.starts_at,o.observed_at AS opening_at,c.observed_at AS latest_at,
      CASE WHEN o.id IS NULL THEN 'no_snapshot' WHEN o.id=c.id THEN 'awaiting_comparison' ELSE 'compared' END AS status,
      o.balance+o.bonus AS opening_balance,o.points AS opening_points,
      c.balance+c.bonus AS actual_balance,c.points AS actual_points,
      o.balance+o.bonus-sim.cost-storm.sold AS expected_balance,o.points+sim.earned AS expected_points,
      c.balance+c.bonus-o.balance-o.bonus+sim.cost+storm.sold AS balance_difference,
      c.points-o.points-sim.earned AS points_difference,
      sim.cost AS sim_cost,sim.earned AS sim_points,storm.sold AS storm_sold
    FROM window_start w LEFT JOIN opening o ON TRUE LEFT JOIN closing c ON TRUE CROSS JOIN sim CROSS JOIN storm
  `,[storeId]);
  return {
    status:r.status, startsAt:r.starts_at, openingAt:r.opening_at, latestAt:r.latest_at,
    opening:r.opening_at ? { balance:r.opening_balance,points:r.opening_points } : null,
    actual:r.latest_at ? { balance:r.actual_balance,points:r.actual_points } : null,
    expected:r.status==='compared' ? { balance:r.expected_balance,points:r.expected_points } : null,
    difference:r.status==='compared' ? { balance:r.balance_difference,points:r.points_difference } : null,
    activity:{ simCost:r.sim_cost,simPoints:r.sim_points,stormSold:r.storm_sold },
  };
}

module.exports = { sync, latest, reconcile };
