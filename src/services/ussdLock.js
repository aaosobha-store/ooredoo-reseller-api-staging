'use strict';

/**
 * One Ooredoo account = ONE USSD (nb) session at a time.
 * If a second session is started while another one is open, Ooredoo kills the first one
 * and answers "ErrorMultipleNBSessions" to its next step.
 *
 * This lock makes every flow that starts a session (session_id empty) take the "line" first:
 *   - a flow keeps the line until Ooredoo ends the session, an error happens, or 65 s without activity
 *   - other starts wait in a FIFO queue, then fail with OOREDOO_LINE_BUSY
 *   - a step that carries a session id is only forwarded if that session belongs to the caller
 *
 * In-memory: valid for ONE server process (same as the cached Ooredoo cookie).
 */

const SYSTEM_OWNER = 'system';          // background jobs (reconciliation, balance checks...)
const LEASE_MS     = 65 * 1000;         // a bit above the 60 s timeout of the cashier terminal

class OoredooLineBusyError extends Error {
  constructor(retryAfterSec) {
    super(`The Ooredoo line is being used by another cashier. Please try again in about ${retryAfterSec} seconds.`);
    this.name = 'OoredooLineBusyError';
    this.code = 'OOREDOO_LINE_BUSY';
    this.retryAfterSec = retryAfterSec;
  }
}

let lease = null;        // { owner, sessionId, expiresAt, timer }
const waiters = [];      // FIFO of { owner, resolve, timer }

const grant = (owner, sessionId = null) => {
  if (lease) clearTimeout(lease.timer);
  const timer = setTimeout(release, LEASE_MS);
  if (timer.unref) timer.unref();
  lease = { owner, sessionId, expiresAt: Date.now() + LEASE_MS, timer };
};

function release() {
  if (lease) clearTimeout(lease.timer);
  lease = null;
  const next = waiters.shift();
  if (next) {
    clearTimeout(next.timer);
    grant(next.owner);
    next.resolve();
  }
}

/** Call before a request that STARTS a session. Resolves when the line is yours. */
const acquireStart = (owner, maxWaitMs) => new Promise((resolve, reject) => {
  if (!lease) { grant(owner); return resolve(); }
  // the same cashier starting over (reset / reopened terminal) takes over his own line
  if (lease.owner === owner && owner !== SYSTEM_OWNER) { grant(owner); return resolve(); }

  const waiter = { owner, resolve };
  waiter.timer = setTimeout(() => {
    const i = waiters.indexOf(waiter);
    if (i !== -1) waiters.splice(i, 1);
    const retryAfter = lease ? Math.max(1, Math.ceil((lease.expiresAt - Date.now()) / 1000)) : 1;
    reject(new OoredooLineBusyError(retryAfter));
  }, maxWaitMs);
  waiters.push(waiter);
});

/** Call before a request that CONTINUES a session. false = this session is not yours / not open anymore. */
const touch = (owner, sessionId) => {
  if (!lease || lease.owner !== owner || lease.sessionId !== String(sessionId)) return false;
  grant(owner, lease.sessionId);
  return true;
};

/** Call with the result of a request: keep the line while the session is open, release it otherwise. */
const settle = (owner, { alive, sessionId }) => {
  if (!lease || lease.owner !== owner) return;
  if (alive && sessionId) grant(owner, String(sessionId));
  else release();
};

/** Call when a request throws (network error, timeout...). */
const abort = (owner) => { if (lease && lease.owner === owner) release(); };

module.exports = { acquireStart, touch, settle, abort, OoredooLineBusyError, SYSTEM_OWNER };
