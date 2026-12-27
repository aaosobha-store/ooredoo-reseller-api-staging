'use strict';

/**
 * Wipes all transactional data and reseeds reference tables, while preserving
 * existing admin user(s). Cashiers and all transactional rows are removed.
 *
 * Safety guards (CT-08):
 *   - Aborts unconditionally when NODE_ENV === 'production'.
 *   - Aborts if DB_NAME does not end with _dev, _test, or _local unless BOTH
 *     --i-understand-data-loss AND --confirm-db=<DB_NAME> CLI flags are passed.
 *
 * Run with:
 *   node scripts/clear-keep-admin.js
 */

const fs       = require('fs');
const { Pool } = require('pg');

// Load .env only in non-production without overwriting pre-existing process.env keys (CT-08)
if (process.env.NODE_ENV !== 'production') {
  try {
    fs.readFileSync('.env', 'utf8')
      .split(/\r?\n/)
      .filter((l) => l && !l.trim().startsWith('#'))
      .forEach((l) => {
        const [k, ...r] = l.split('=');
        const key = k ? k.trim() : '';
        if (key && r.length && process.env[key] === undefined) {
          process.env[key] = r.join('=').trim();
        }
      });
  } catch { /* .env optional */ }
}

// ─── Destructive-operation safety guards (CT-08) ────────────────────────────
if (process.env.NODE_ENV === 'production') {
  console.error('✗ REFUSING TO RUN: scripts/clear-keep-admin.js is permanently disabled when NODE_ENV=production.');
  process.exit(1);
}

const DB_NAME = (process.env.DB_NAME || '').trim();
if (!DB_NAME) {
  console.error('✗ REFUSING TO RUN: DB_NAME environment variable is required.');
  process.exit(1);
}

const hasSafeDbSuffix = /_(dev|test|local)$/i.test(DB_NAME);
const hasLossAckFlag  = process.argv.includes('--i-understand-data-loss');
const hasConfirmFlag  = process.argv.includes(`--confirm-db=${DB_NAME}`);

if (!hasSafeDbSuffix && !(hasLossAckFlag && hasConfirmFlag)) {
  console.error(
    `✗ REFUSING TO WIPE DATABASE "${DB_NAME}": DB_NAME must end with _dev, _test, or _local.\n` +
    `  To override in non-production, pass BOTH flags explicitly:\n` +
    `    node scripts/clear-keep-admin.js --i-understand-data-loss --confirm-db=${DB_NAME}`
  );
  process.exit(1);
}

const ALL_RESET_TABLES = [
  'ussd_audit_logs',
  'auth_challenges',
  'audit_logs',
  'daily_reports',
  'loyalty_ledger',
  'loyalty_settings',
  'app_settings',
  'customer_visit_checkins',
  'customer_validations',
  'customer_corrections',
  'customer_feedback',
  'cashier_product_requests',
  'salary_payments',
  'salary_adjustments',
  'cashier_salary_history',
  'payroll_settings_history',
  'payroll_settings',
  'staff_members',
  'register_ledger',
  'store_register_state',
  'global_pool_state',
  'register_expenses',
  'cashier_advances',
  'session_card_payments',
  'session_debt_repayments',
  'session_debts',
  'customer_returns',
  'supplier_return_items',
  'supplier_returns',
  'supplier_payments',
  'goods_receipt_items',
  'goods_receipts',
  'purchase_items',
  'purchases',
  'product_suppliers',
  'suppliers',
  'inventory_adjustment_items',
  'inventory_adjustments',
  'stock_transfer_items',
  'stock_transfers',
  'stock_movements',
  'stock_balances',
  'serial_identifiers',
  'product_serials',
  'brands',
  'session_accessory_sales',
  'session_storm_entries',
  'session_sim_sales',
  'sim_cards',
  'sim_balances',
  'cashier_sessions',
  'refresh_tokens',
  'customers',
  'products',
  'offers',
  'users',
  'product_categories',
  'offer_categories',
  'stores',
];

const CUSTOM_SEQUENCES = [
  'adjustment_number_seq',
  'customer_return_number_seq',
  'goods_receipt_number_seq',
  'purchase_number_seq',
  'supplier_return_number_seq',
  'transfer_number_seq',
];

const ADMIN_PRESERVE_CANDIDATE_COLS = [
  'id',
  'username',
  'password_hash',
  'full_name',
  'role',
  'store_id',
  'is_active',
  'phone',
  'phone_verified_at',
  'mfa_sms_required',
  'mfa_totp_required',
  'totp_secret_enc',
  'totp_enabled_at',
  'totp_last_step',
  'created_at',
  'updated_at',
];

const pool = new Pool({
  host:     process.env.DB_HOST,
  port:     parseInt(process.env.DB_PORT || '5432', 10),
  database: DB_NAME,
  user:     process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Discover which admin columns exist on users so MFA & profile fields are preserved intact
    const { rows: userCols } = await client.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name   = 'users'
          AND column_name  = ANY($1::text[])`,
      [ADMIN_PRESERVE_CANDIDATE_COLS]
    );
    const colsToKeep = ADMIN_PRESERVE_CANDIDATE_COLS.filter((c) =>
      userCols.some((row) => row.column_name === c)
    );

    console.log('• Snapshotting admin user(s)…');
    const { rows: admins } = await client.query(
      `SELECT ${colsToKeep.join(', ')} FROM users WHERE role = 'admin'`
    );
    if (admins.length === 0) {
      throw new Error('No admin found in the database! Aborting to avoid an unusable system.');
    }
    console.log(`  Found ${admins.length} admin(s) to preserve: ${admins.map((a) => a.username).join(', ')}`);

    // Temporarily drop protective triggers (including LO-05 BEFORE TRUNCATE)
    console.log('• Temporarily dropping protective triggers…');
    await client.query(`DROP TRIGGER IF EXISTS trg_protect_daily_reports_delete   ON daily_reports`);
    await client.query(`DROP TRIGGER IF EXISTS trg_protect_daily_reports_update   ON daily_reports`);
    await client.query(`DROP TRIGGER IF EXISTS trg_protect_daily_reports_truncate ON daily_reports`);
    await client.query(`DROP TRIGGER IF EXISTS trg_protect_audit_logs             ON audit_logs`);
    await client.query(`DROP TRIGGER IF EXISTS trg_protect_audit_logs_truncate    ON audit_logs`);

    const { rows: smCheck } = await client.query(`SELECT to_regclass('public.stock_movements') AS reg`);
    const hasStockMovements = Boolean(smCheck[0]?.reg);
    if (hasStockMovements) {
      await client.query(`DROP TRIGGER IF EXISTS trg_stock_movements_no_update   ON stock_movements`);
      await client.query(`DROP TRIGGER IF EXISTS trg_stock_movements_no_truncate ON stock_movements`);
    }

    // Truncate all existing base tables in one CASCADE statement
    const { rows: existingTables } = await client.query(
      `SELECT quote_ident(c.relname) AS tbl
         FROM unnest($1::text[]) AS wanted(name)
         JOIN pg_class c      ON c.relname = wanted.name AND c.relkind = 'r'
         JOIN pg_namespace ns ON ns.oid = c.relnamespace AND ns.nspname = 'public'`,
      [ALL_RESET_TABLES]
    );

    if (existingTables.length > 0) {
      console.log(`• Truncating ${existingTables.length} tables…`);
      await client.query(
        `TRUNCATE TABLE ${existingTables.map((r) => r.tbl).join(', ')} RESTART IDENTITY CASCADE`
      );
    }

    for (const seq of CUSTOM_SEQUENCES) {
      const { rows: seqRows } = await client.query(`SELECT to_regclass($1) AS reg`, [`public.${seq}`]);
      if (seqRows[0]?.reg) {
        await client.query(`ALTER SEQUENCE ${seq} RESTART WITH 1`);
      }
    }

    // Restore protective triggers immediately
    console.log('• Restoring protective triggers…');
    await client.query(`
      CREATE TRIGGER trg_protect_daily_reports_delete
        BEFORE DELETE ON daily_reports
        FOR EACH ROW EXECUTE FUNCTION fn_protect_daily_reports()
    `);
    await client.query(`
      CREATE TRIGGER trg_protect_daily_reports_update
        BEFORE UPDATE ON daily_reports
        FOR EACH ROW EXECUTE FUNCTION fn_protect_daily_reports_update()
    `);
    await client.query(`
      CREATE TRIGGER trg_protect_daily_reports_truncate
        BEFORE TRUNCATE ON daily_reports
        FOR EACH STATEMENT EXECUTE FUNCTION fn_protect_daily_reports()
    `);
    await client.query(`
      CREATE TRIGGER trg_protect_audit_logs
        BEFORE UPDATE OR DELETE ON audit_logs
        FOR EACH ROW EXECUTE FUNCTION fn_protect_audit_logs()
    `);
    await client.query(`
      CREATE TRIGGER trg_protect_audit_logs_truncate
        BEFORE TRUNCATE ON audit_logs
        FOR EACH STATEMENT EXECUTE FUNCTION fn_protect_audit_logs()
    `);

    if (hasStockMovements) {
      await client.query(`
        CREATE TRIGGER trg_stock_movements_no_update
          BEFORE UPDATE OR DELETE ON stock_movements
          FOR EACH ROW EXECUTE FUNCTION fn_stock_movements_append_only()
      `);
      await client.query(`
        CREATE TRIGGER trg_stock_movements_no_truncate
          BEFORE TRUNCATE ON stock_movements
          FOR EACH STATEMENT EXECUTE FUNCTION fn_stock_movements_append_only()
      `);
    }

    // Reseed reference tables
    console.log('• Seeding stores…');
    await client.query(`
      INSERT INTO stores (name, location) VALUES
        ('AAO Sobha',           'Sobha, Algeria'),
        ('Kiosque Ain Meraine', 'Ain Meraine, Algeria')
    `);

    console.log('• Seeding product categories…');
    await client.query(`
      INSERT INTO product_categories (name, sort_order) VALUES
        ('Phones',       1),
        ('PC Laptops',   2),
        ('PC Desktops',  3),
        ('Accessories',  4)
    `);

    console.log('• Seeding offer categories…');
    await client.query(`
      INSERT INTO offer_categories (name, sort_order) VALUES
        ('Gold',             1),
        ('N''yooz',          2),
        ('Dima Ooredoo',     3),
        ('Ooredoo',          4),
        ('Ooredoo POP',      5),
        ('Ooredoo Internet', 6)
    `);

    const { rows: custCheck } = await client.query(`SELECT to_regclass('public.customers') AS reg`);
    if (custCheck[0]?.reg) {
      await client.query(`
        INSERT INTO customers (phone_number, first_name, last_name, address, profession, notes)
        VALUES ('LEGACY-UNKNOWN', 'Unknown', 'Customer (legacy)', '—', '—',
                'Auto-created placeholder for pre-customer-link debts.')
        ON CONFLICT (phone_number) DO NOTHING
      `);
    }

    // Restore admin(s) with original IDs and credentials preserved (never logged)
    console.log('• Restoring admin user(s)…');
    const placeholders = colsToKeep.map((_, idx) => `$${idx + 1}`).join(', ');
    for (const a of admins) {
      await client.query(
        `INSERT INTO users (${colsToKeep.join(', ')}) VALUES (${placeholders})`,
        colsToKeep.map((col) => a[col])
      );
    }

    await client.query(`SELECT setval('users_id_seq', GREATEST(MAX(id), 1)) FROM users`);

    await client.query('COMMIT');

    console.log('\n✓ Reset complete.');
    console.log(`  Admin(s) preserved: ${admins.map((a) => a.username).join(', ')}`);
    console.log('  Stores, product categories, and offer categories reseeded.');
    console.log('  All other data wiped.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

run()
  .then(() => pool.end())
  .catch((err) => {
    console.error('✗ Reset failed:', err.message);
    pool.end().catch(() => {});
    process.exit(1);
  });
