'use strict';

/**
 * Seed script — creates the initial admin user.
 *
 * Security hardening (CT-08):
 *   - No hardcoded fallback password; ADMIN_PASSWORD must be provided via env.
 *   - Validated with validatePasswordPolicy (8..72 UTF-8 bytes) and hashed via
 *     hashPassword at BCRYPT_ROUNDS >= 12.
 *   - Never logs plaintext passwords.
 *
 * Usage:
 *   ADMIN_PASSWORD="<strong-password>" node scripts/seed-admin.js
 */

const fs       = require('fs');
const bcryptjs = require('bcryptjs');
const { Pool } = require('pg');

// Load .env in non-production without overriding existing process.env vars (CT-08)
if (process.env.NODE_ENV !== 'production') {
  try {
    fs.readFileSync('.env', 'utf8')
      .split(/\r?\n/)
      .filter((line) => line && !line.trim().startsWith('#'))
      .forEach((line) => {
        const [key, ...rest] = line.split('=');
        const trimmedKey = key ? key.trim() : '';
        if (trimmedKey && rest.length && process.env[trimmedKey] === undefined) {
          process.env[trimmedKey] = rest.join('=').trim();
        }
      });
  } catch { /* .env optional */ }
}

const ADMIN_USERNAME  = (process.env.ADMIN_USERNAME || 'admin').trim();
const ADMIN_PASSWORD  = process.env.ADMIN_PASSWORD;
const ADMIN_FULL_NAME = (process.env.ADMIN_FULL_NAME || 'System Administrator').trim();

if (!ADMIN_PASSWORD) {
  console.error('✗ Missing required environment variable: ADMIN_PASSWORD (refusing to use a default password).');
  process.exit(1);
}

// Enforce BCRYPT_ROUNDS >= 12 (CT-08)
const BCRYPT_ROUNDS = Math.max(12, parseInt(process.env.BCRYPT_ROUNDS || '12', 10) || 12);
process.env.BCRYPT_ROUNDS = String(BCRYPT_ROUNDS);

const loadPasswordHelpers = () => {
  try {
    return require('../src/utils/password');
  } catch {
    const validatePasswordPolicy = (password, fieldName = 'password') => {
      if (typeof password !== 'string') {
        throw new Error(`"${fieldName}" must be a string.`);
      }
      if (password.length < 8) {
        throw new Error(`"${fieldName}" must be at least 8 characters.`);
      }
      if (Buffer.byteLength(password, 'utf8') > 72) {
        throw new Error(`"${fieldName}" must not exceed 72 UTF-8 bytes.`);
      }
      return password;
    };
    const hashPassword = async (password) => {
      validatePasswordPolicy(password);
      return bcryptjs.hash(password, BCRYPT_ROUNDS);
    };
    return { validatePasswordPolicy, hashPassword };
  }
};

const { validatePasswordPolicy, hashPassword } = loadPasswordHelpers();

try {
  validatePasswordPolicy(ADMIN_PASSWORD, 'ADMIN_PASSWORD');
} catch (err) {
  console.error(`✗ Invalid ADMIN_PASSWORD: ${err.message}`);
  process.exit(1);
}

const pool = new Pool({
  host:     process.env.DB_HOST,
  port:     parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME,
  user:     process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

async function seed() {
  try {
    console.log(`Seeding admin user: "${ADMIN_USERNAME}"...`);

    const passwordHash = await hashPassword(ADMIN_PASSWORD);

    const { rows } = await pool.query(
      `INSERT INTO users (username, password_hash, full_name, role, store_id)
       VALUES ($1, $2, $3, 'admin', NULL)
       ON CONFLICT (username) DO NOTHING
       RETURNING id, username, role`,
      [ADMIN_USERNAME.toLowerCase(), passwordHash, ADMIN_FULL_NAME]
    );

    if (rows.length === 0) {
      console.log(`Admin user "${ADMIN_USERNAME}" already exists. Skipping.`);
    } else {
      console.log('Admin user created:', rows[0]);
    }

    console.log('Done.');
  } finally {
    await pool.end().catch(() => {});
  }
}

seed().catch((err) => {
  console.error('Seed failed:', err.message);
  process.exit(1);
});
