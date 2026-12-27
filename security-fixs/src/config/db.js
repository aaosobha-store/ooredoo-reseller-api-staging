'use strict';

const pg       = require('pg');
const { Pool } = pg;
const env      = require('./env');

// Safe NUMERIC (OID 1700) and INT8 (OID 20) parsers (CT-05, MD-14)
pg.types.setTypeParser(1700, (val) => {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid non-finite NUMERIC value read from PostgreSQL: "${val}"`);
  }
  return n;
});

pg.types.setTypeParser(20, (val) => {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isSafeInteger(n)) {
    // Return exact string representation rather than silently corrupting >53-bit integers
    return String(val);
  }
  return n;
});

// ─── Connection pool (with configurable TLS — HI-19) ────────────────────────

const pool = new Pool({
  host:                    env.DB_HOST,
  port:                    env.DB_PORT,
  database:                env.DB_NAME,
  user:                    env.DB_USER,
  password:                env.DB_PASSWORD,
  max:                     env.DB_POOL_MAX,
  idleTimeoutMillis:       30_000,
  connectionTimeoutMillis: 5_000,
  ssl: env.DB_SSL
    ? { rejectUnauthorized: env.DB_SSL_REJECT_UNAUTHORIZED }
    : false,
});

pool.on('error', (err) => {
  const logger = require('../utils/logger');
  logger.error({ err }, 'Unexpected pool error');
});

const query = (text, params) => pool.query(text, params);

// ─── Transaction wrapper ────────────────────────────────────────────────────

const withTransaction = async (callback) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

// ─── RLS-scoped transaction (parameterized set_config — HI-19) ──────────────

const withRLS = (userId, role, callback) => {
  const safeId = Number(userId);
  if (!Number.isSafeInteger(safeId) || safeId <= 0) {
    return Promise.reject(new Error('Invalid userId supplied to withRLS.'));
  }
  const safeRole = role === 'admin' ? 'admin' : 'cashier';

  return withTransaction(async (client) => {
    await client.query(
      `SELECT set_config('app.current_user_id', $1, true),
              set_config('app.current_user_role', $2, true)`,
      [String(safeId), safeRole]
    );
    return callback(client);
  });
};

// ─── Health check ───────────────────────────────────────────────────────────

const healthCheck = async () => {
  await pool.query('SELECT 1');
  return true;
};

module.exports = { pool, query, withTransaction, withRLS, healthCheck };
