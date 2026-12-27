'use strict';

const { randomBytes } = require('node:crypto');
const { Client } = require('pg');

// All three runners use the same explicit, local, disposable database.
// Never infer the target from the application .env or a developer's defaults.
function configure() {
  const env = process.env;
  if (!env.TEST_DATABASE_URL || env.NODE_ENV === 'production') {
    throw new Error('Set TEST_DATABASE_URL for a disposable local ooredoo_test database.');
  }
  const url = new URL(env.TEST_DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1'].includes(url.hostname) ||
      url.pathname !== '/ooredoo_test' || url.search || url.hash ||
      !url.username || !url.password) {
    throw new Error('Expected a local PostgreSQL URL with credentials and database ooredoo_test.');
  }
  const options = {
    host: url.hostname, port: Number(url.port || 5432), database: 'ooredoo_test',
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    connectionTimeoutMillis: 5000,
  };
  if (env.DATABASE_URL && env.DATABASE_URL !== env.TEST_DATABASE_URL) {
    throw new Error('DATABASE_URL conflicts with TEST_DATABASE_URL.');
  }
  for (const [key, value] of Object.entries({
    HOST: options.host, PORT: options.port, NAME: options.database,
    USER: options.user, PASSWORD: options.password,
  })) {
    for (const name of ['DB_' + key, 'TEST_DB_' + key]) {
      if (env[name] && env[name] !== String(value)) {
        throw new Error(name + ' conflicts with TEST_DATABASE_URL.');
      }
      env[name] = String(value);
    }
  }
  env.DATABASE_URL = env.TEST_DATABASE_URL;
  env.NODE_ENV = 'test';
  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'MFA_SECRET', 'MFA_ENCRYPTION_KEY']) {
    env[key] = randomBytes(32).toString('hex');
  }
  return options;
}

async function verify(client) {
  const { rows } = await client.query('SELECT current_database() AS name');
  if (rows[0].name !== 'ooredoo_test') {
    throw new Error('Refusing to modify a database other than ooredoo_test.');
  }
}

async function withTestClient(work) {
  const client = new Client(configure());
  await client.connect();
  try {
    await verify(client);
    return await work(client);
  } finally {
    await client.end();
  }
}

module.exports = { configure, verify, withTestClient };
