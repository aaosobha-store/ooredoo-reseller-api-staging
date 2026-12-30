'use strict';
const { verifyAccessToken } = require('./jwt');
function rateLimitKey(req) {
  if (!/^\/auth(?:\/|$)/.test(req.path)) {
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) {
      try {
        const actor = verifyAccessToken(header.slice(7).trim());
        if (Number.isSafeInteger(Number(actor.sub)) && Number(actor.sub) > 0) return 'user:' + actor.sub;
      } catch { /* Invalid tokens retain the unauthenticated IP limit. */ }
    }
  }
  return 'ip:' + req.ip;
}
module.exports = { rateLimitKey };
