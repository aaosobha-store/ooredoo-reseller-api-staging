'use strict';
// Read-only preflight. Does not repair rows, print monetary values or customer data.
const { pool } = require('../src/config/db');
async function main() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const { rows } = await client.query(`SELECT table_name,column_name FROM information_schema.columns
      WHERE table_schema='public' AND data_type IN ('numeric','integer','bigint')
      AND table_name IN ('cashier_sessions','session_sim_sales','session_storm_entries','session_accessory_sales',
        'session_debts','session_debt_repayments','register_expenses','cashier_advances','session_card_payments','supplier_payments')
      AND column_name IN ('amount','opening_cash','closing_cash','discount_snapshot','selling_price_snapshot',
        'real_price_snapshot','price_snapshot','loyalty_earned_snapshot','loyalty_redeemed_snapshot')
      ORDER BY table_name,column_name`);
    let invalid = 0;
    for (const { table_name, column_name } of rows) {
      const identifier = name => '"'+name.replaceAll('"','""')+'"';
      const {rows:[result]} = await client.query(`SELECT count(*)::int AS invalid_count FROM ${identifier(table_name)}
        WHERE NOT (${identifier(column_name)} >= 0 AND ${identifier(column_name)} <= 9999999999.99)`);
      if (result.invalid_count) { console.log(JSON.stringify({table:table_name,column:column_name,...result})); invalid += result.invalid_count; }
    }
    await client.query('COMMIT');
    console.log(invalid ? 'Invalid historical values need reviewed repairs before constraint validation.' : 'No invalid values found in checked financial fields.');
    if (invalid) process.exitCode=1;
  } finally { client.release(); await pool.end(); }
}
main().catch(() => { console.error('Financial preflight failed. Check database access privately.'); process.exitCode=1; });
