'use strict';

const axios    = require('axios');
const https    = require('https');
const db       = require('../config/db');
const env      = require('../config/env');
const logger   = require('../utils/logger');
const AppError = require('../utils/AppError');
const ussdLock = require('./ussdLock');
const { parseOoredooResponse } = require('./Ooredooparser');

// Holds the active Ooredoo session cookie in memory.
let ooredooCookie = null;
const httpsAgent = new https.Agent({ rejectUnauthorized: true, family: 4 });

// Allowlisted USSD service codes permitted for frontline cashiers (CT-02).
// Sensitive dealer/admin codes (*BalancePDV, *582#, PIN management) are blocked for cashiers.
const DEFAULT_CASHIER_CODES = ['*585#', '*500#', '*510#', '*580#', '*113#'];
const ALLOWED_CASHIER_CODES = new Set(
  (process.env.ALLOWED_CASHIER_USSD_CODES || DEFAULT_CASHIER_CODES.join(','))
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)
);

// Track which active Ooredoo nb_session_id is currently awaiting a PIN so the server
// can inject AHLA_CODE_PIN strictly on the backend without exposing it to browsers (CT-02).
const sessionMeta = new Map(); // nbSessionId -> { serviceCode, awaitingPin, createdAt }

const pruneStaleSessions = () => {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [sid, meta] of sessionMeta.entries()) {
    if (meta.createdAt < cutoff) sessionMeta.delete(sid);
  }
};

/**
 * Validate and sanitize incoming USSD payload, enforcing service-code allowlists for cashiers (CT-02).
 */
const sanitizeAndAuthorizeUssdPayload = (rawPayload, { isSystemOrAdmin = false } = {}) => {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw AppError.badRequest('Invalid USSD request payload.', 'VALIDATION_ERROR');
  }

  const rawServiceCode = rawPayload.service_code !== undefined && rawPayload.service_code !== null
    ? String(rawPayload.service_code).trim()
    : '';
  const rawSessionId = rawPayload.session_id !== undefined && rawPayload.session_id !== null
    ? String(rawPayload.session_id).trim()
    : '';
  let rawMsg = rawPayload.msg !== undefined && rawPayload.msg !== null
    ? String(rawPayload.msg).trim()
    : '';

  if (rawSessionId && !/^\d{1,32}$/.test(rawSessionId)) {
    throw AppError.badRequest('Invalid USSD session_id format.', 'VALIDATION_ERROR');
  }

  if (!rawSessionId) {
    if (!rawServiceCode || !/^\*[A-Za-z0-9*]{1,20}#?$/.test(rawServiceCode)) {
      throw AppError.badRequest('A valid USSD service_code is required to start a session.', 'VALIDATION_ERROR');
    }
    if (!isSystemOrAdmin && !ALLOWED_CASHIER_CODES.has(rawServiceCode)) {
      throw AppError.forbidden(
        `USSD code "${rawServiceCode}" is not permitted for cashier terminals.`,
        'USSD_CODE_FORBIDDEN'
      );
    }
  } else if (rawServiceCode !== '') {
    throw AppError.badRequest('service_code must be empty when continuing an existing USSD session.', 'VALIDATION_ERROR');
  }

  if (rawMsg.length > 64 || !/^[A-Za-z0-9+*#_.\s-]*$/.test(rawMsg)) {
    throw AppError.badRequest('Invalid USSD input message.', 'VALIDATION_ERROR');
  }

  // Server-side dealer PIN injection: cashiers send "__SERVER_PIN__" (or confirm trigger)
  // when prompted for the dealer PIN so AHLA_CODE_PIN never lives in client code (CT-02).
  const meta = rawSessionId ? sessionMeta.get(rawSessionId) : null;
  if (meta && meta.awaitingPin && env.AHLA_CODE_PIN) {
    if (rawMsg === '__SERVER_PIN__' || rawMsg === '') {
      rawMsg = env.AHLA_CODE_PIN;
    }
  }

  return {
    app_id: 'ussd_app',
    service_code: rawServiceCode,
    msg: rawMsg,
    session_id: rawSessionId,
    session_continue: '1',
    cache_enable: false,
  };
};

const recordUssdAudit = async ({ userId, storeId, serviceCode, sessionId, parsed }) => {
  try {
    const status = !parsed.ok ? 'error' : parsed.kind;
    const debitAmount = parsed.transaction?.amount ?? parsed.debit?.amount ?? null;
    const subscriber  = parsed.transaction?.subscriber ?? parsed.transfer?.target ?? null;
    const operationId = parsed.transaction?.operationId ?? null;

    await db.query(
      `INSERT INTO ussd_audit_logs
         (user_id, store_id, session_id, service_code, prompt_type, status, debit_amount, subscriber, operation_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        userId || null,
        storeId || null,
        sessionId || parsed.sessionId || null,
        serviceCode || null,
        parsed.promptType || null,
        status,
        Number.isFinite(debitAmount) ? debitAmount : null,
        subscriber || null,
        operationId || null,
      ]
    );
  } catch (err) {
    logger.warn({ err: err.message }, '[Ooredoo Service] Failed to write ussd_audit_logs entry');
  }
};

const performOoredooLogin = async () => {
  if (!env.AHLA_PHONE_NUMBER || !env.AHLA_PASSWORD) {
    throw new Error('Ooredoo credentials (AHLA_PHONE_NUMBER / AHLA_PASSWORD) are not configured.');
  }
  logger.info('[Ooredoo Service] Generating new dealer session cookie...');
  const loginPayload = {
    app_id: 'ussd_app',
    username: env.AHLA_PHONE_NUMBER,
    password: env.AHLA_PASSWORD,
    isdevice: false,
    device: false,
    lang: null,
    app_revision: null,
  };

  const response = await axios.post(
    'https://apps.ooredoo.dz/carrier-prod/api/login',
    loginPayload,
    {
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Linux; Android 11)' },
      httpsAgent,
      timeout: 15000,
      maxRedirects: 0,
    }
  );

  if (!response.data || response.data.code !== 0) {
    throw new Error('Ooredoo login failed: ' + (response.data?.message || 'Unknown error'));
  }

  const setCookieHeader = response.headers['set-cookie'];
  if (setCookieHeader && setCookieHeader.length > 0) {
    ooredooCookie = setCookieHeader.map((c) => c.split(';')[0]).join('; ');
  }
};

let loginPromise = null;
const ensureLogin = () => {
  if (!loginPromise) {
    loginPromise = performOoredooLogin().finally(() => { loginPromise = null; });
  }
  return loginPromise;
};

const sendToOoredoo = async (payload) => {
  if (!ooredooCookie) await ensureLogin();

  const makeRequest = () =>
    axios.post(
      'https://apps.ooredoo.dz/carrier-prod/api/nbservice',
      payload,
      {
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Cookie': ooredooCookie,
        },
        httpsAgent,
        timeout: 30000,
        maxRedirects: 0,
        validateStatus: () => true,
      }
    );

  let response = await makeRequest();

  const isExpired =
    response.status === 401 ||
    (response.data && response.data.code === 401) ||
    (response.data && response.data.auth === false) ||
    (response.data && /unauthor/i.test(String(response.data.message || ''))) ||
    (response.data && response.data.message && String(response.data.message).toLowerCase().includes('expire'));

  if (isExpired) {
    logger.info('[Ooredoo Service] Cookie expired. Re-authenticating...');
    ooredooCookie = null;
    await ensureLogin();
    response = await makeRequest();
  }

  return response;
};

const CASHIER_WAIT_MS = 10 * 1000;
const SYSTEM_WAIT_MS  = 120 * 1000;

const callOoredooApi = async (rawPayload, options = {}) => {
  pruneStaleSessions();
  const owner           = options.owner || ussdLock.SYSTEM_OWNER;
  const isSystemOrAdmin = owner === ussdLock.SYSTEM_OWNER || options.role === 'admin';
  const payload         = sanitizeAndAuthorizeUssdPayload(rawPayload, { isSystemOrAdmin });
  const sentId          = payload.session_id;

  if (sentId) {
    if (!ussdLock.touch(owner, sentId)) {
      return {
        status: 200,
        data: {
          code: 1,
          message: 'USSD session expired or replaced by another one. Please start again.',
          error: 'SESSION_LOST',
        },
      };
    }
  } else {
    await ussdLock.acquireStart(owner, owner === ussdLock.SYSTEM_OWNER ? SYSTEM_WAIT_MS : CASHIER_WAIT_MS);
  }

  try {
    const response = await sendToOoredoo(payload);
    const parsed   = parseOoredooResponse(response);
    const prevMeta = sentId ? sessionMeta.get(sentId) : null;
    const effectiveCode = payload.service_code || prevMeta?.serviceCode || null;

    if (sentId) sessionMeta.delete(sentId);
    if (parsed.ok && parsed.continues && parsed.sessionId) {
      sessionMeta.set(parsed.sessionId, {
        serviceCode: effectiveCode,
        awaitingPin: parsed.promptType === 'pin',
        createdAt: Date.now(),
      });
    }

    ussdLock.settle(owner, { alive: parsed.ok && parsed.continues, sessionId: parsed.sessionId });

    // Persist immutable database telecom audit record (CT-02)
    await recordUssdAudit({
      userId:      options.userId || null,
      storeId:     options.storeId || null,
      serviceCode: effectiveCode,
      sessionId:   sentId || parsed.sessionId,
      parsed,
    });

    return response;
  } catch (error) {
    ussdLock.abort(owner);
    throw error;
  }
};

module.exports = { callOoredooApi, ALLOWED_CASHIER_CODES };
