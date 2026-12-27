'use strict';

/**
 * Automates the creation of 500 test products to verify database scaling,
 * frontend table performance, and barcode uniqueness.
 *
 * Safety guards (CT-08):
 *   - Aborts immediately when NODE_ENV === 'production' or when invoked
 *     without the explicit --allow-dev-seed CLI flag.
 *
 * Run with:
 *   node scripts/test-add-products.js --allow-dev-seed
 */

const fs       = require('fs');
const { Pool } = require('pg');

// Load .env only in non-production without overwriting existing process.env keys (CT-08)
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

if (process.env.NODE_ENV === 'production' || !process.argv.includes('--allow-dev-seed')) {
  console.error(
    '✗ REFUSING TO RUN: scripts/test-add-products.js cannot run in production and requires --allow-dev-seed.\n' +
    '  Usage: node scripts/test-add-products.js --allow-dev-seed'
  );
  process.exit(1);
}

const pool = new Pool({
  host:     process.env.DB_HOST,
  port:     parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME,
  user:     process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    console.log('• Looking for an active product category...');
    const { rows: categories } = await client.query('SELECT id, name FROM product_categories LIMIT 1');

    if (categories.length === 0) {
      throw new Error('No product categories found! Please create at least one category in the Admin Dashboard first.');
    }

    const categoryId = categories[0].id;
    console.log(`  Found category: "${categories[0].name}"`);

    const { rows: skuColCheck } = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'sku'`
    );
    const hasSkuColumn = skuColCheck.length > 0;

    console.log('• Generating 500 test products...');
    const timestamp = Date.now();

    for (let i = 1; i <= 500; i++) {
      const name       = `Test Product ${i} (Batch ${timestamp})`;
      const barcode    = `BARCODE-${timestamp}-${i}`;
      const sku        = `SKU-TEST-${timestamp}-${i}`;
      const real_price = Math.floor(Math.random() * 2000) + 500;
      const price      = real_price + Math.floor(Math.random() * 1000);
      const commission = 50;
      const threshold  = 5;

      if (hasSkuColumn) {
        await client.query(
          `INSERT INTO products (name, sku, category_id, price, real_price, commission_amount, low_stock_threshold, barcode)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [name, sku, categoryId, price, real_price, commission, threshold, barcode]
        );
      } else {
        await client.query(
          `INSERT INTO products (name, category_id, price, real_price, commission_amount, low_stock_threshold, barcode)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [name, categoryId, price, real_price, commission, threshold, barcode]
        );
      }

      if (i % 100 === 0) {
        console.log(`  ✓ Inserted ${i} / 500...`);
      }
    }

    await client.query('COMMIT');
    console.log('\n✅ Success! 500 test products have been added to your database.');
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
    console.error('\n❌ Script failed:', err.message);
    pool.end().catch(() => {});
    process.exit(1);
  });
