'use strict';

const axios = require('axios');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const env   = require('../config/env');
const ussdLock = require('./ussdLock');
const { parseOoredooResponse } = require('./Ooredooparser');

const ahla_phone_number = process.env.AHLA_PHONE_NUMBER;
const ahla_password = process.env.AHLA_PASSWORD;

// Holds the active Ooredoo session cookie in memory.
let ooredooCookie = null;
const httpsAgent = new https.Agent({ rejectUnauthorized: true, family: 4 });

// ─────────────────────────────────────────────────────────────
// Markdown API log (disabled in production unless OOREDOO_ENABLE_FILE_LOG === 'true',
// and always masks customer phone numbers & PINs before writing)
// ─────────────────────────────────────────────────────────────
const LOG_FILE = process.env.OOREDOO_API_LOG_FILE
  || path.join(__dirname, '..', 'logs', 'ooredoo-api-log.md');
const ENABLE_FILE_LOG =
  process.env.OOREDOO_ENABLE_FILE_LOG === 'true' ||
  (process.env.NODE_ENV !== 'production' && process.env.OOREDOO_ENABLE_FILE_LOG !== 'false');

// Keys whose values must never be written to disk.
const SENSITIVE_KEYS = new Set([
  'password', 'pin', 'code_pin', 'codepin', 'cookie', 'set-cookie', 'authorization', 'username',
]);

// Masks Algerian phone numbers (05/06/07XXXXXXXX or +213...) in strings so PII is never logged to disk.
const maskPhoneNumbersInString = (str) =>
  String(str).replace(/\b(\+?213|0)([567]\d)\d{4}(\d{3})\b/g, '$1$2****$3');

const redact = (value) => {
  if (typeof value === 'string') return maskPhoneNumbersInString(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : redact(v);
    }
    return out;
  }
  return value;
};

const toJson = (v) => {
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
};

let logDirReady = false;

// A PIN is sent as a plain `msg`, so key-based redaction can't see it.
// Remember which sessions were just asked for a PIN and mask the next request of that session.
const pinPending = new Set();
const maskPinStep = (requestBody, response) => {
  let body = requestBody;
  const sid = requestBody && requestBody.session_id ? String(requestBody.session_id) : '';
  if (sid && pinPending.has(sid)) {
    body = { ...requestBody, msg: '[REDACTED]' };
    pinPending.delete(sid);
  }
  const parsed = parseOoredooResponse(response && response.data);
  if (parsed.promptType === 'pin' && parsed.sessionId) pinPending.add(parsed.sessionId);
  return body;
};

// Never throws: a logging failure must not break the actual API call.
const logApiCall = async ({ label, requestBody, response, error }) => {
  if (!ENABLE_FILE_LOG) return;
  try {
    if (!logDirReady) {
      await fs.promises.mkdir(path.dirname(LOG_FILE), { recursive: true });
      logDirReady = true;
    }

    const lines = [
      `## ${new Date().toISOString()} — ${label}`,
      '',
      '### Request body',
      '```json',
      toJson(redact(maskPinStep(requestBody, response))),
      '```',
      '',
      '### Response body',
      '```json',
      response ? toJson(redact(response.data)) : '(no response)',
      '```',
    ];
    if (error) {
      lines.push('**Error**', '```', maskPhoneNumbersInString(error.message || error), '```');
    }
    lines.push('', '---', '', '');

    await fs.promises.appendFile(LOG_FILE, lines.join('\n'), 'utf8');
  } catch (logErr) {
    console.error('[Ooredoo Service] Failed to write API log:', logErr.message);
  }
};

// axios.post wrapper that records the call + response (or error) to the md file.
const postAndLog = async (label, url, body, config) => {
  const started = Date.now();
  try {
    const response = await axios.post(url, body, config);
    await logApiCall({
      label, url,
      requestHeaders: config.headers, requestBody: body,
      response, durationMs: Date.now() - started,
    });
    return response;
  } catch (error) {
    await logApiCall({
      label, url,
      requestHeaders: config.headers, requestBody: body,
      response: error.response, error, durationMs: Date.now() - started,
    });
    throw error;
  }
};

// ─────────────────────────────────────────────────────────────
// Ooredoo API
// ─────────────────────────────────────────────────────────────
const performOoredooLogin = async () => {
  if (!ahla_phone_number || !ahla_password) {
    throw new Error('Ooredoo credentials (AHLA_PHONE_NUMBER / AHLA_PASSWORD) are not configured.');
  }
  console.log('[Ooredoo Service] Generating new session cookie...');
  const loginPayload = {
    app_id: "ussd_app", username: ahla_phone_number, password: ahla_password,
    isdevice: false, device: false, lang: null, app_revision: null,
  };

  const response = await postAndLog(
    'Login',
    'https://apps.ooredoo.dz/carrier-prod/api/login',
    loginPayload,
    {
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Linux; Android 11)' },
      httpsAgent, timeout: 15000,
    }
  );

  if (response.data.code !== 0) {
    throw new Error('Ooredoo login failed: ' + (response.data.message || 'Unknown error'));
  }

  const setCookieHeader = response.headers['set-cookie'];
  if (setCookieHeader && setCookieHeader.length > 0) {
    ooredooCookie = setCookieHeader.map(c => c.split(';')[0]).join('; ');
  }
};

let loginPromise = null;
const ensureLogin = () => {
  if (!loginPromise) loginPromise = performOoredooLogin().finally(() => { loginPromise = null; });
  return loginPromise;
};

const sendToOoredoo = async (payload) => {
  if (!ooredooCookie) await ensureLogin();

  const makeRequest = (label) => postAndLog(
    label,
    'https://apps.ooredoo.dz/carrier-prod/api/nbservice',
    payload,
    {
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Cookie': ooredooCookie },
      httpsAgent, timeout: 30000, validateStatus: () => true,
    }
  );

  let response = await makeRequest('nbservice');

  const isExpired =
    response.status === 401 ||
    (response.data && response.data.code === 401) ||
    (response.data && response.data.auth === false) ||
    (response.data && /unauthor/i.test(String(response.data.message || ''))) ||
    (response.data && response.data.message && String(response.data.message).toLowerCase().includes('expire'));

  if (isExpired) {
    console.log('[Ooredoo Service] Cookie expired. Re-authenticating silently in background...');
    ooredooCookie = null;
    await ensureLogin();
    response = await makeRequest('nbservice (retry after re-login)');
  }

  return response;
};

const CASHIER_WAIT_MS = 10 * 1000;
const SYSTEM_WAIT_MS  = 120 * 1000;

const callOoredooApi = async (payload, options = {}) => {
  const owner  = options.owner || ussdLock.SYSTEM_OWNER;
  const sentId = payload && payload.session_id ? String(payload.session_id) : '';

  if (sentId) {
    if (!ussdLock.touch(owner, sentId)) {
      return {
        status: 200,
        data: { code: 1, message: 'USSD session expired or replaced by another one. Please start again.', error: 'SESSION_LOST' },
      };
    }
  } else {
    await ussdLock.acquireStart(owner, owner === ussdLock.SYSTEM_OWNER ? SYSTEM_WAIT_MS : CASHIER_WAIT_MS);
  }

  try {
    const response = await sendToOoredoo(payload);
    const parsed = parseOoredooResponse(response);
    ussdLock.settle(owner, { alive: parsed.ok && parsed.continues, sessionId: parsed.sessionId });
    return response;
  } catch (error) {
    ussdLock.abort(owner);
    throw error;
  }
};

module.exports = { callOoredooApi };