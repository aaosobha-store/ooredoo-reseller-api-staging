'use strict';

/**
 * Wipes all transactional and reference data, then seeds:
 *   - the two stores (AAO Sobha, Kiosque Ain Meraine)
 *   - the four product categories
 *   - the six offer categories
 *   - the LEGACY-UNKNOWN placeholder customer
 *   - one admin user (password from ADMIN_PASSWORD env or one-time CSPRNG secret)
 *
 * Safety guards (CT-08):
 *   - Aborts unconditionally when NODE_ENV === 'production'.
 *   - Aborts if DB_NAME does not end with _dev, _test, or _local unless BOTH
 *     --i-understand-data-loss AND --confirm-db=<DB_NAME> CLI flags are passed.
 *
 * Run with:
 *   node scripts/reset-database.js
 */

const crypto   = require('crypto');
const fs       = require('fs');
const bcryptjs = require('bcryptjs');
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
  console.error('✗ REFUSING TO RUN: scripts/reset-database.js is permanently disabled when NODE_ENV=production.');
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
    `    node scripts/reset-database.js --i-understand-data-loss --confirm-db=${DB_NAME}`
  );
  process.exit(1);
}

// Enforce bcrypt cost >= 12 even if env specifies lower (CT-08)
const BCRYPT_ROUNDS = Math.max(12, parseInt(process.env.BCRYPT_ROUNDS || '12', 10) || 12);
process.env.BCRYPT_ROUNDS = String(BCRYPT_ROUNDS);

const loadPasswordHelpers = () => {
  try {
    return require('../src/utils/password');
  } catch {
    const validatePasswordPolicy = (password, fieldName = 'password') => {
      if (typeof password !== 'string') {
        throw new Error(`"${fieldName}" must be a string.`);
      }
      if (password.length < 8) {
        throw new Error(`"${fieldName}" must be at least 8 characters.`);
      }
      if (Buffer.byteLength(password, 'utf8') > 72) {
        throw new Error(`"${fieldName}" must not exceed 72 UTF-8 bytes.`);
      }
      return password;
    };
    const hashPassword = async (password) => {
      validatePasswordPolicy(password);
      return bcryptjs.hash(password, BCRYPT_ROUNDS);
    };
    return { validatePasswordPolicy, hashPassword };
  }
};

const { validatePasswordPolicy, hashPassword } = loadPasswordHelpers();

const ADMIN_USERNAME  = (process.env.ADMIN_USERNAME || 'admin').trim();
const ADMIN_FULL_NAME = (process.env.ADMIN_FULL_NAME || 'System Administrator').trim();

// Require ADMIN_PASSWORD from env (validated >= 8 chars, <= 72 UTF-8 bytes) or generate one-time secret
const envAdminPassword = process.env.ADMIN_PASSWORD;
const isGeneratedOneTimePassword = envAdminPassword === undefined || envAdminPassword === '';
const adminPassword = isGeneratedOneTimePassword
  ? crypto.randomBytes(16).toString('base64url')
  : envAdminPassword;

try {
  validatePasswordPolicy(adminPassword, 'ADMIN_PASSWORD');
} catch (err) {
  console.error(`✗ Invalid ADMIN_PASSWORD: ${err.message}`);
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

    // 1. Temporarily drop immutability / append-only triggers (including LO-05 BEFORE TRUNCATE)
    console.log('• Dropping immutability triggers…');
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

    // 2. Resolve existing base tables and TRUNCATE in one CASCADE statement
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

    // Reset standalone document-number sequences if present
    for (const seq of CUSTOM_SEQUENCES) {
      const { rows: seqRows } = await client.query(`SELECT to_regclass($1) AS reg`, [`public.${seq}`]);
      if (seqRows[0]?.reg) {
        await client.query(`ALTER SEQUENCE ${seq} RESTART WITH 1`);
      }
    }

    // 3. Restore immutability triggers immediately (including LO-05 BEFORE TRUNCATE)
    console.log('• Restoring immutability triggers…');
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

    // 4. Seed stores
    console.log('• Seeding stores…');
    await client.query(`
      INSERT INTO stores (name, location) VALUES
        ('AAO Sobha',           'Sobha, Algeria'),
        ('Kiosque Ain Meraine', 'Ain Meraine, Algeria')
    `);

    // 5. Seed product categories
    console.log('• Seeding product categories…');
    await client.query(`
      INSERT INTO product_categories (name, sort_order) VALUES
        ('Phones',       1),
        ('PC Laptops',   2),
        ('PC Desktops',  3),
        ('Accessories',  4)
    `);

    // 6. Seed offer categories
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

    // 7. Restore LEGACY-UNKNOWN customer placeholder if customers table exists
    const { rows: custCheck } = await client.query(`SELECT to_regclass('public.customers') AS reg`);
    if (custCheck[0]?.reg) {
      await client.query(`
        INSERT INTO customers (phone_number, first_name, last_name, address, profession, notes)
        VALUES ('LEGACY-UNKNOWN', 'Unknown', 'Customer (legacy)', '—', '—',
                'Auto-created placeholder for pre-customer-link debts.')
        ON CONFLICT (phone_number) DO NOTHING
      `);
    }

    // 8. Create admin user (hashed at cost >= 12)
    console.log(`• Creating admin user "${ADMIN_USERNAME}"…`);
    const hash = await hashPassword(adminPassword);
    await client.query(
      `INSERT INTO users (username, password_hash, full_name, role, store_id)
       VALUES ($1, $2, $3, 'admin', NULL)`,
      [ADMIN_USERNAME.toLowerCase(), hash, ADMIN_FULL_NAME]
    );

    await client.query('COMMIT');

    console.log('\n✓ Database reset complete.');
    console.log(`  Admin username: ${ADMIN_USERNAME}`);
    if (isGeneratedOneTimePassword) {
      console.log(`  One-time generated password (rotate immediately): ${adminPassword}`);
    } else {
      console.log('  Admin password: [from ADMIN_PASSWORD environment variable — not logged]');
    }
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
