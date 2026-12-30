'use strict';

function assertDisposableDatabase(env = process.env, argv = process.argv) {
  if (!['development', 'test'].includes(env.NODE_ENV) || env.DATABASE_URL ||
      !['127.0.0.1', 'localhost', '::1'].includes(env.DB_HOST) ||
      !/^ooredoo_(test|dev)(_[a-z0-9_]+)?$/.test(env.DB_NAME || '') ||
      env.CONFIRM_DATABASE_RESET !== env.DB_NAME || !argv.includes('--confirm-reset')) {
    throw new Error('Reset refused: use an explicit local ooredoo_test/ooredoo_dev database, NODE_ENV=test/development, CONFIRM_DATABASE_RESET matching DB_NAME and --confirm-reset. DATABASE_URL must be unset.');
  }
}

function adminPassword(env = process.env) {
  if (typeof env.ADMIN_PASSWORD !== 'string' || env.ADMIN_PASSWORD.length < 12) {
    throw new Error('Set ADMIN_PASSWORD to a unique password of at least 12 characters.');
  }
  return env.ADMIN_PASSWORD;
}
module.exports = { assertDisposableDatabase, adminPassword };
