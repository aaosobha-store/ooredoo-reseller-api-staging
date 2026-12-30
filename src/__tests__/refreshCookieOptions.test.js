const options = require('../utils/refreshCookieOptions');
const { serialize } = require('cookie');

test('HTTPS cross-site refresh cookie is secure, HttpOnly and partitioned', () => {
  const value = options({ protocol: 'https' }, { IS_PROD: true, REFRESH_COOKIE_SAME_SITE: 'none' });
  const header = serialize('refreshToken', 'synthetic', value);
  for (const flag of ['HttpOnly', 'Secure', 'Partitioned', 'SameSite=None', 'Path=/api/auth']) expect(header).toContain(flag);
});
test('same-site strict deployments retain strict cookie policy', () => {
  expect(options({}, { IS_PROD: true, REFRESH_COOKIE_SAME_SITE: 'strict' })).toMatchObject({ secure: true, sameSite: 'strict' });
  expect(options({}, { IS_PROD: true, REFRESH_COOKIE_SAME_SITE: 'strict' }).partitioned).toBeUndefined();
});
test('local HTTP development uses an unpartitioned lax cookie', () => {
  expect(options({ protocol: 'http' }, { IS_PROD: false, REFRESH_COOKIE_SAME_SITE: 'none' })).toEqual({
    httpOnly: true, secure: false, sameSite: 'lax', path: '/api/auth',
  });
});
test('clearing uses the same partition and path without setting expiration', () => {
  const env = { IS_PROD: true, REFRESH_COOKIE_SAME_SITE: 'none' };
  const expires = new Date('2030-01-01');
  expect(options({}, env, expires)).toEqual({ ...options({}, env), expires });
});
