'use strict';

const net      = require('net');
const { pool } = require('../config/db');
const logger   = require('./logger');

/**
 * Normalize and validate a client IP so PostgreSQL `$8::inet` casts can NEVER
 * fail or silently drop audit rows when malformed headers are sent (CT-04).
 */
const sanitizeIp = (rawIp) => {
  if (!rawIp || typeof rawIp !== 'string') return null;
  let trimmed = rawIp.trim();
  if (trimmed.startsWith('::ffff:')) {
    const v4 = trimmed.slice(7);
    if (net.isIPv4(v4)) trimmed = v4;
  }
  return net.isIP(trimmed) ? trimmed : null;
};

const AUDIT_INSERT_SQL = `
  INSERT INTO audit_logs
    (user_id, action, table_name, record_id,
     old_values, new_values, description, ip_address)
  VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8::inet)
`;

const buildAuditParams = ({ userId, action, table, recordId, oldValues, newValues, description, ip }) => [
  userId || null,
  action,
  table       || null,
  recordId    ?? null,
  oldValues   ? JSON.stringify(oldValues)  : null,
  newValues   ? JSON.stringify(newValues)  : null,
  description || null,
  sanitizeIp(ip),
];

/**
 * Transactional audit helper — executes inside an existing DB transaction so
 * critical financial/security actions roll back if auditing fails (CT-04).
 */
const auditWithin = async (client, params) => {
  await client.query(AUDIT_INSERT_SQL, buildAuditParams(params));
};

/**
 * Fire-and-forget audit helper for non-transactional endpoints.
 */
const audit = (params) => {
  pool.query(AUDIT_INSERT_SQL, buildAuditParams(params)).catch((err) => {
    logger.error({ err }, 'Failed to write audit log');
  });
};

module.exports = { audit, auditWithin, sanitizeIp };
