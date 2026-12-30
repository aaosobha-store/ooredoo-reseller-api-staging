jest.mock('../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
const { verifyAccessToken } = require('../utils/jwt');
const { rateLimitKey } = require('../utils/rateLimitKey');
test('shared-IP staff receive independent limits only with verified identities', () => {
  const req={path:'/sales/batch',headers:{authorization:'Bearer fixture'},ip:'127.0.0.1'};
  verifyAccessToken.mockReturnValueOnce({sub:1}).mockReturnValueOnce({sub:2});
  expect(rateLimitKey(req)).toBe('user:1');expect(rateLimitKey(req)).toBe('user:2');
  verifyAccessToken.mockImplementation(()=>{throw Error('Invalid');});
  expect(rateLimitKey(req)).toBe('ip:127.0.0.1');
});
test('login keeps its IP limit even when a valid access token is supplied', () => {
  verifyAccessToken.mockReturnValue({sub:1});
  expect(rateLimitKey({path:'/auth/login',headers:{authorization:'Bearer fixture'},ip:'127.0.0.1'})).toBe('ip:127.0.0.1');
});
