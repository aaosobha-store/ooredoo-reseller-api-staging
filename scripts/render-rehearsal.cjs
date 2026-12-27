'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createCipheriv, createDecipheriv, randomBytes, randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { Client } = require('pg');

const url = new URL(process.env.STAGING_ADMIN_DATABASE_URL);
if (process.env.RENDER_SERVICE_NAME !== 'ooredoo-staging-rehearsal' ||
    url.pathname !== '/ooredoo_staging_db' || !/^dpg-/.test(url.hostname) ||
    !process.env.DB_PASSWORD) throw new Error('Unexpected Render database or service identity');

function databaseUrl(name) {
  const next = new URL(url);
  next.pathname = '/' + name;
  return next.toString();
}
const main = 'ooredoo_staging_db';
const command = (bin, args, extra = {}) => execFileSync(bin, args, {
  env: { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: main },
  maxBuffer: 16 * 1024 * 1024, ...extra,
});
async function withDb(name, work, runtime = false) {
  const conn = new URL(databaseUrl(name));
  if (runtime) {
    conn.username = 'pos_runtime';
    conn.password = process.env.DB_PASSWORD;
  }
  const pg = new Client({ connectionString: conn.toString(), connectionTimeoutMillis: 5000 });
  await pg.connect();
  try { return await work(pg); } finally { await pg.end(); }
}
function migrate(database, count, store) {
  const args = ['./node_modules/node-pg-migrate/bin/node-pg-migrate.js', '-d', 'DATABASE_URL', 'up'];
  if (count) args.push(String(count));
  command(process.execPath, args, { env: {
    ...process.env, DATABASE_URL: databaseUrl(database),
    PGOPTIONS: store ? '-c ooredoo.legacy_store_id=' + store : '',
  } });
}
function snapshot(name) {
  const bytes = command('pg_dump', ['-Fc','--no-owner','--no-privileges','-d',name]);
  const key = randomBytes(32), nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const data = Buffer.concat([cipher.update(bytes), cipher.final()]);
  bytes.fill(0);
  return { key, nonce, data, tag: cipher.getAuthTag() };
}
function restore(saved, name) {
  command('createdb',[name]);
  const decipher = createDecipheriv('aes-256-gcm', saved.key, saved.nonce);
  decipher.setAuthTag(saved.tag);
  const bytes = Buffer.concat([decipher.update(saved.data),decipher.final()]);
  try { command('pg_restore',['-e','--no-owner','--no-privileges','-d',name],{input:bytes}); }
  finally { bytes.fill(0); saved.key.fill(0); }
}
const one = async (pg, sql, args = []) => (await pg.query(sql, args)).rows[0];

let state = 'running';
const server = createServer((req, res) => {
  if (req.url !== '/health') return res.writeHead(404).end();
  res.writeHead(state === 'passed' ? 200 : 503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: state }));
});
server.listen(Number(process.env.PORT || 10000), '0.0.0.0');

(async () => {
  const { present } = await withDb(main, pg => one(pg,"SELECT to_regclass('public.pgmigrations') IS NOT NULL AS present"));
  if (present) throw new Error('Refusing to repeat the rehearsal on an initialized database');
  migrate(main, 6);
  const { store } = await withDb(main, async pg => {
    const s = await one(pg,"INSERT INTO stores(name) VALUES('Render staging synthetic store') RETURNING id");
    const c = await one(pg,"INSERT INTO product_categories(name) VALUES('Render staging synthetic accessories') RETURNING id");
    await pg.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_quantity integer DEFAULT 0');
    await pg.query("INSERT INTO products(name,category_id,price,real_price,stock_quantity) VALUES('Synthetic cable',$1,200,100,11)",[c.id]);
    return { store:s.id };
  });
  const pre = snapshot(main);
  let rejected = false;
  try { migrate(main); } catch (e) {
    rejected = String(e.stderr).includes('Cannot allocate legacy stock');
    if (!rejected) throw new Error('Unexpected migration failure; migration stopped safely');
  }
  assert(rejected, 'Ambiguous inventory should stop migration');
  migrate(main, null, store);
  migrate(main);
  const upgraded = await withDb(main, async pg => {
    const cashier = await one(pg,"INSERT INTO users(username,full_name,role,password_hash,store_id) VALUES('synthetic-rehearsal','Synthetic Operator','cashier','not-a-login-hash',$1) RETURNING id",[store]);
    await pg.query("INSERT INTO pos_operations(cashier_id,operation_id,kind,fingerprint) VALUES($1,$2,'ussd','synthetic-render-rehearsal')",[cashier.id,randomUUID()]);
    return one(pg,"SELECT (SELECT COUNT(*)::int FROM pgmigrations) AS migrations, (SELECT COALESCE(SUM(quantity),0)::int FROM stock_balances WHERE store_id=$1) AS units, (SELECT COUNT(*)::int FROM stock_movements WHERE movement_type='opening_balance') AS opening",[store]);
  });
  assert.deepEqual(upgraded,{ migrations:15, units:11, opening:1 });
  const start = Date.now();
  restore(pre,'ooredoo_staging_pre_restore');
  const rolledBack = await withDb('ooredoo_staging_pre_restore', pg=>one(pg,"SELECT (SELECT count(*)::int FROM pgmigrations) AS migrations, (SELECT stock_quantity FROM products WHERE name='Synthetic cable') AS units, to_regclass('public.stock_movements') IS NULL AS legacy"));
  assert.deepEqual(rolledBack,{ migrations:6, units:11, legacy:true });
  const rollbackMs = Date.now()-start;
  const after = snapshot(main);
  const recoverStart = Date.now();
  restore(after,'ooredoo_staging_post_restore');
  const inventory = pg=>one(pg,"SELECT (SELECT COALESCE(SUM(quantity),0)::int FROM stock_balances) AS stock, (SELECT COUNT(*)::int FROM product_imports) AS imports, (SELECT COALESCE(SUM(opening_cash),0)::int FROM cashier_sessions) AS cash, (SELECT COALESCE(SUM(amount),0)::int FROM session_storm_entries) AS sales");
  const operation = pg=>one(pg,"SELECT operation_id,cashier_id,kind,finished_at,response FROM pos_operations WHERE fingerprint='synthetic-render-rehearsal'");
  assert.deepEqual(await withDb(main, inventory),await withDb('ooredoo_staging_post_restore', inventory));
  const unresolved = await withDb('ooredoo_staging_post_restore', operation);
  assert.deepEqual(unresolved,await withDb(main, operation));
  assert.equal(unresolved.finished_at,null);
  await withDb(main, async pg => {
    const { statement } = await one(pg,"SELECT format('ALTER ROLE pos_runtime LOGIN PASSWORD %L',$1::text) AS statement",[process.env.DB_PASSWORD]);
    await pg.query(require('node:fs').readFileSync('scripts/runtime-grants.sql','utf8'));
    await pg.query(statement);
  });
  command('psql',['-X','-q','-v','ON_ERROR_STOP=1','-d','ooredoo_staging_post_restore','-f','scripts/runtime-grants.sql']);
  const check = await withDb('ooredoo_staging_post_restore', pg=>one(pg,"SELECT current_user AS role, has_table_privilege(current_user,'pgmigrations','UPDATE') AS migrate, has_table_privilege(current_user,'stock_movements','DELETE') AS alter_ledger"),true);
  assert.deepEqual(check,{ role:'pos_runtime', migrate:false, alter_ledger:false });
  state = 'passed';
  console.log(JSON.stringify({ rehearsal: state, upgraded, rolledBack, rollbackMs, restoreMs: Date.now()-recoverStart, unresolvedReferencePreserved:true, runtimeGrantsVerified:true }));
})().catch(error => {
  state = 'failed';
  console.error('Rehearsal stopped: ' + (error.code || error.message).replace(/[\x00-\x1f]/g,' ').slice(0,180));
  server.close(() => { process.exitCode = 1; });
});

