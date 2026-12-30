const { assertDisposableDatabase, adminPassword } = require('../../scripts/database-safety');
const safe = {NODE_ENV:'test',DB_HOST:'127.0.0.1',DB_NAME:'ooredoo_test',CONFIRM_DATABASE_RESET:'ooredoo_test'};
test('reset requires all explicit safeguards', () => {
  expect(() => assertDisposableDatabase(safe,['--confirm-reset'])).not.toThrow();
  for (const patch of [{NODE_ENV:'production'},{NODE_ENV:undefined},{DB_HOST:'remote.example'},
    {DB_NAME:'production'},{CONFIRM_DATABASE_RESET:undefined},{DATABASE_URL:'postgres://remote/db'}]) {
    expect(() => assertDisposableDatabase({...safe,...patch},['--confirm-reset'])).toThrow('Reset refused');
  }
  expect(() => assertDisposableDatabase(safe,[])).toThrow();
});
test('seeding never falls back to a default password', () => {
  expect(() => adminPassword({})).toThrow();
  expect(() => adminPassword({ADMIN_PASSWORD:'short'})).toThrow();
  expect(adminPassword({ADMIN_PASSWORD:'test-only-unique-password'})).toBe('test-only-unique-password');
});
