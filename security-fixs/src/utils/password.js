'use strict';

const { Worker } = require('worker_threads');
const bcryptjs   = require('bcryptjs');
const env        = require('../config/env');
const AppError   = require('./AppError');

const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_BYTES  = 72; // bcrypt silently truncates past 72 UTF-8 bytes

// Prefer native C++ bcrypt (runs on libuv threadpool off the main event loop).
// Fall back to worker_threads + bcryptjs if native addon is unavailable.
let nativeBcrypt = null;
try {
  nativeBcrypt = require('bcrypt');
} catch {
  nativeBcrypt = null;
}

// Generate a genuine 60-character bcrypt hash at startup so missing-user timing
// checks execute full key-stretching rounds instead of short-circuiting (HI-01).
const DUMMY_BCRYPT_HASH = bcryptjs.hashSync(
  'dummy-timing-mitigation-secret-do-not-use',
  env.BCRYPT_ROUNDS
);

const runBcryptWorker = (op, plain, target) =>
  new Promise((resolve, reject) => {
    const workerCode = `
      const { parentPort, workerData } = require('worker_threads');
      const bcrypt = require('bcryptjs');
      (async () => {
        try {
          if (workerData.op === 'hash') {
            parentPort.postMessage({ ok: true, res: await bcrypt.hash(workerData.plain, workerData.target) });
          } else {
            parentPort.postMessage({ ok: true, res: await bcrypt.compare(workerData.plain, workerData.target) });
          }
        } catch (err) {
          parentPort.postMessage({ ok: false, err: err.message });
        }
      })();
    `;
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { op, plain, target },
    });
    worker.once('message', (msg) => {
      if (msg.ok) resolve(msg.res);
      else reject(new Error(msg.err));
    });
    worker.once('error', reject);
  });

/**
 * Enforce strict password type, minimum character length, and 72-byte UTF-8 ceiling (HI-01, HI-04).
 */
const validatePasswordPolicy = (password, fieldName = 'password') => {
  if (typeof password !== 'string') {
    throw AppError.badRequest(`"${fieldName}" must be a string.`, 'VALIDATION_ERROR');
  }
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw AppError.badRequest(
      `"${fieldName}" must be at least ${PASSWORD_MIN_LENGTH} characters.`,
      'VALIDATION_ERROR'
    );
  }
  if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
    throw AppError.badRequest(
      `"${fieldName}" must not exceed ${PASSWORD_MAX_BYTES} UTF-8 bytes.`,
      'VALIDATION_ERROR'
    );
  }
  return password;
};

const hashPassword = async (password) => {
  validatePasswordPolicy(password);
  if (nativeBcrypt) {
    return nativeBcrypt.hash(password, env.BCRYPT_ROUNDS);
  }
  return runBcryptWorker('hash', password, env.BCRYPT_ROUNDS);
};

const verifyPassword = async (password, passwordHash) => {
  if (typeof password !== 'string' || password.length === 0) return false;
  // Bound input bytes to prevent CPU abuse on oversized strings before hashing (HI-01)
  if (Buffer.byteLength(password, 'utf8') > 1024) return false;
  const safeCandidate = password.slice(0, PASSWORD_MAX_BYTES);
  const hashToCheck =
    typeof passwordHash === 'string' && passwordHash.length === 60
      ? passwordHash
      : DUMMY_BCRYPT_HASH;

  if (nativeBcrypt) {
    return nativeBcrypt.compare(safeCandidate, hashToCheck);
  }
  return runBcryptWorker('compare', safeCandidate, hashToCheck);
};

module.exports = {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_BYTES,
  DUMMY_BCRYPT_HASH,
  validatePasswordPolicy,
  hashPassword,
  verifyPassword,
};
