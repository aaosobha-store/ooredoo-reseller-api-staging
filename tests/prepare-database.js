'use strict';

const { join } = require('node:path');
const { runner } = require('node-pg-migrate');
const { withTestClient } = require('./test-database');

withTestClient(async client => {
  const { rows } = await client.query("SELECT 1 FROM pg_tables WHERE schemaname = 'public' LIMIT 1");
  if (rows.length) throw new Error('Use an empty, disposable ooredoo_test database. No tables were reset.');

  await runner({
    dbClient: client, dir: join(__dirname, '..', 'migrations'),
    migrationsTable: 'pgmigrations', direction: 'up',
  });
  await client.query(`
    INSERT INTO stores (name) VALUES ('Inventory test store');
    INSERT INTO product_categories (name) VALUES ('Inventory test category');
    INSERT INTO users (username, password_hash, full_name, role, store_id)
      VALUES ('inventory_admin', 'disabled', 'Test admin', 'admin', NULL),
             ('inventory_cashier', 'disabled', 'Test cashier', 'cashier',
              (SELECT id FROM stores WHERE name = 'Inventory test store'));
  `);
  console.log('Prepared a fresh ooredoo_test database with synthetic inventory fixtures.');
}).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
