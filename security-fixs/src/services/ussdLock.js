'use strict';

/**
 * Fair FIFO USSD line mutex with anti-starvation cap and composite-operation lock support (MD-02).
 */

const SYSTEM_OWNER           = 'system';
const LEASE_MS               = 65 * 1000;
const MAX_CONSECUTIVE_STARTS = 1; // If others are waiting, an owner cannot re-start indefinitely ahead of FIFO

class OoredooLineBusyError extends Error {
  constructor(retryAfterSec) {
    super(`The Ooredoo line is being used by another cashier. Please try again in about ${retryAfterSec} seconds.`);
    this.name = 'OoredooLineBusyError';
    this.code = 'OOREDOO_LINE_BUSY';
    this.retryAfterSec = retryAfterSec;
  }
}

let lease = null;   // { owner, sessionId, expiresAt, timer, restarts, pinned }
const waiters = []; // FIFO of { owner, resolve, timer }

const grant = (owner, sessionId = null, restarts = 0, pinned = false) => {
  if (lease) clearTimeout(lease.timer);
  const timer = setTimeout(release, LEASE_MS);
  if (timer.unref) timer.unref();
  lease = { owner, sessionId, expiresAt: Date.now() + LEASE_MS, timer, restarts, pinned };
};

function release() {
  if (lease) clearTimeout(lease.timer);
  lease = null;
  const next = waiters.shift();
  if (next) {
    clearTimeout(next.timer);
    grant(next.owner, null, 0, false);
    next.resolve();
  }
}

const acquireStart = (owner, maxWaitMs) => new Promise((resolve, reject) => {
  if (!lease) {
    grant(owner, null, 0, false);
    return resolve();
  }

  // Allow a pinned composite operation (e.g. autoConvertPoints) to run sequential steps atomically
  if (lease.owner === owner && lease.pinned) {
    grant(owner, null, lease.restarts, true);
    return resolve();
  }

  // Prevent starvation: only allow immediate self-restart if nobody else is queued or under cap (MD-02)
  if (
    lease.owner === owner &&
    owner !== SYSTEM_OWNER &&
    (waiters.length === 0 || lease.restarts < MAX_CONSECUTIVE_STARTS)
  ) {
    grant(owner, null, lease.restarts + 1, false);
    return resolve();
  }

  const waiter = { owner, resolve };
  waiter.timer = setTimeout(() => {
    const i = waiters.indexOf(waiter);
    if (i !== -1) waiters.splice(i, 1);
    const retryAfter = lease ? Math.max(1, Math.ceil((lease.expiresAt - Date.now()) / 1000)) : 1;
    reject(new OoredooLineBusyError(retryAfter));
  }, maxWaitMs);
  waiters.push(waiter);
});

const touch = (owner, sessionId) => {
  if (!lease || lease.owner !== owner || lease.sessionId !== String(sessionId)) return false;
  grant(owner, lease.sessionId, lease.restarts, lease.pinned);
  return true;
};

const settle = (owner, { alive, sessionId }) => {
  if (!lease || lease.owner !== owner) return;
  if (alive && sessionId) {
    grant(owner, String(sessionId), lease.restarts, lease.pinned);
  } else if (lease.pinned) {
    // Keep composite lock held until withExclusiveLine finishes
    grant(owner, null, lease.restarts, true);
  } else {
    release();
  }
};

const abort = (owner) => {
  if (lease && lease.owner === owner && !lease.pinned) release();
};

/**
 * Hold the USSD line exclusively across a multi-step system sequence (e.g. before-balance -> *582# -> after-balance)
 * so no cashier sale can interleave and corrupt reconciliation deltas (MD-02).
 */
const withExclusiveLine = async (owner, maxWaitMs, fn) => {
  await acquireStart(owner, maxWaitMs);
  if (lease && lease.owner === owner) lease.pinned = true;
  try {
    return await fn();
  } finally {
    if (lease && lease.owner === owner) {
      lease.pinned = false;
      release();
    }
  }
};

module.exports = {
  acquireStart,
  touch,
  settle,
  abort,
  withExclusiveLine,
  OoredooLineBusyError,
  SYSTEM_OWNER,
};
