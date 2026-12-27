'use strict';

const AppError = require('./AppError');

const MAX_INT32 = 2_147_483_647;
const DEFAULT_MAX_AMOUNT = 9_999_999_999.99;

// ─── Field presence (hardened against null body, whitespace, and prototype chain — MD-10) ───

const requireFields = (obj, fields) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw AppError.badRequest('Request body must be a JSON object.', 'VALIDATION_ERROR');
  }
  const missing = fields.filter((k) => {
    if (!Object.hasOwn(obj, k)) return true;
    const v = obj[k];
    if (v === undefined || v === null || v === '') return true;
    if (typeof v === 'string' && v.trim() === '') return true;
    return false;
  });
  if (missing.length) {
    throw AppError.badRequest(`Missing required field(s): ${missing.join(', ')}`, 'VALIDATION_ERROR');
  }
};

// ─── Strict Numeric & Integer Parsers (CT-05, MD-10) ─────────────────────────

const parsePositiveNumber = (value, fieldName, allowZero = false, opts = {}) => {
  const { max = DEFAULT_MAX_AMOUNT, decimals = 4 } = opts;

  if (typeof value !== 'number' && typeof value !== 'string') {
    throw AppError.badRequest(
      `"${fieldName}" must be a ${allowZero ? 'non-negative' : 'positive'} finite number.`,
      'VALIDATION_ERROR'
    );
  }
  const str = String(value).trim();
  if (!str || !/^-?\d+(\.\d+)?$/.test(str)) {
    throw AppError.badRequest(
      `"${fieldName}" must be a valid decimal number.`,
      'VALIDATION_ERROR'
    );
  }
  const dotIdx = str.indexOf('.');
  if (dotIdx !== -1 && str.length - dotIdx - 1 > decimals) {
    throw AppError.badRequest(
      `"${fieldName}" must have at most ${decimals} decimal place(s).`,
      'VALIDATION_ERROR'
    );
  }
  const n = Number(str);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0) || n > max) {
    throw AppError.badRequest(
      `"${fieldName}" must be a ${allowZero ? 'non-negative' : 'positive'} number <= ${max}.`,
      'VALIDATION_ERROR'
    );
  }
  return n;
};

const parsePositiveInt = (value, fieldName, allowZero = false, max = MAX_INT32) => {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw AppError.badRequest(
      `"${fieldName}" must be a ${allowZero ? 'non-negative' : 'positive'} integer.`,
      'VALIDATION_ERROR'
    );
  }
  const str = String(value).trim();
  if (!/^\d+$/.test(str)) {
    throw AppError.badRequest(
      `"${fieldName}" must be a ${allowZero ? 'non-negative' : 'positive'} whole integer.`,
      'VALIDATION_ERROR'
    );
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || (allowZero ? n < 0 : n <= 0) || n > max) {
    throw AppError.badRequest(
      `"${fieldName}" must be an integer between ${allowZero ? 0 : 1} and ${max}.`,
      'VALIDATION_ERROR'
    );
  }
  return n;
};

const parseId = (value, paramName = 'id') => {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw AppError.notFound(`Invalid ${paramName}.`);
  }
  const str = String(value).trim();
  if (!/^\d+$/.test(str)) {
    throw AppError.notFound(`Invalid ${paramName}.`);
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_INT32) {
    throw AppError.notFound(`Invalid ${paramName}.`);
  }
  return n;
};

// ─── Strict Calendar & ISO DateTime Parsers (MD-10) ──────────────────────────

const parseDateOnly = (value, fieldName = 'date') => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw AppError.badRequest(
      `"${fieldName}" must be a date in YYYY-MM-DD format.`,
      'VALIDATION_ERROR'
    );
  }
  const [y, m, d] = value.split('-').map(Number);
  if (y < 1970 || y > 2100) {
    throw AppError.badRequest(`"${fieldName}" year is out of supported range.`, 'VALIDATION_ERROR');
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw AppError.badRequest(
      `"${fieldName}" is not a valid calendar date.`,
      'VALIDATION_ERROR'
    );
  }
  return value;
};

// Alias parseDate to strict calendar validation so rollover dates like 2023-02-30 never reach PostgreSQL (MD-10)
const parseDate = (value, fieldName = 'date') => parseDateOnly(value, fieldName);

const parseDateTime = (value, fieldName = 'datetime') => {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?$/.test(value.trim())
  ) {
    throw AppError.badRequest(`"${fieldName}" must be a valid ISO-8601 date and time.`, 'VALIDATION_ERROR');
  }
  const datePart = value.trim().slice(0, 10);
  parseDateOnly(datePart, fieldName);
  if (Number.isNaN(Date.parse(value.trim()))) {
    throw AppError.badRequest(`"${fieldName}" must be a valid date and time.`, 'VALIDATION_ERROR');
  }
  return value.trim();
};

const parseString = (value, fieldName, maxLength = 200) => {
  if (typeof value !== 'string' || !value.trim()) {
    throw AppError.badRequest(`"${fieldName}" must be a non-empty string.`, 'VALIDATION_ERROR');
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw AppError.badRequest(`"${fieldName}" must be at most ${maxLength} characters.`, 'VALIDATION_ERROR');
  }
  return trimmed;
};

// ─── Bounded Pagination (fixes NaN propagation & unbounded offset — MD-10) ───

const parsePagination = (query = {}, maxOffset = 1_000_000) => {
  const rawLimit  = query && query.limit !== undefined ? parseInt(String(query.limit), 10) : 50;
  const rawOffset = query && query.offset !== undefined ? parseInt(String(query.offset), 10) : 0;

  const safeLimit  = Number.isNaN(rawLimit) ? 50 : rawLimit;
  const safeOffset = Number.isNaN(rawOffset) ? 0 : rawOffset;

  const limit  = Math.min(Math.max(safeLimit, 1), 200);
  const offset = Math.min(Math.max(safeOffset, 0), maxOffset);
  return { limit, offset };
};

// ─── SQL LIKE/ILIKE Wildcard Escaper (MD-11) ─────────────────────────────────

const escapeLike = (raw, maxLength = 100) => {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLength).replace(/[\\%_]/g, '\\$&');
};

// ─── Spreadsheet / CSV Formula-Injection Guards (MD-05) ──────────────────────

const FORMULA_TRIGGER_RE = /^[\s]*[=+\-@\t\r]/;

const sanitizeFormulaText = (raw) => {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  // Strip leading formula triggers on names/labels while preserving normal text
  return FORMULA_TRIGGER_RE.test(trimmed) ? trimmed.replace(/^[=+\-@\t\r]+/, '').trim() : trimmed;
};

const csvEscapeCell = (value, delimiter = ';') => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0';
  let str = String(value);
  // Neutralize Excel / Calc formula execution when non-numeric text starts with =, +, -, @, \t, \r
  if (FORMULA_TRIGGER_RE.test(str) && !/^-?\d+(\.\d+)?$/.test(str.trim())) {
    str = `'${str}`;
  }
  if (str.includes('"') || str.includes(delimiter) || str.includes('\n') || str.includes('\r') || str.startsWith("'")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

// ─── Unified Customer Phone Validator (fixes HI-08 5-digit +phone bypass) ────

const normalizeCustomerPhone = (raw, fieldName = 'phone_number') => {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw AppError.badRequest(`"${fieldName}" is required.`, 'VALIDATION_ERROR');
  }
  const cleaned = String(raw).trim().replace(/[\s\-().]/g, '');
  // Require optional '+' followed by 8..15 digits (never fewer than 8 actual digits!)
  const digitsOnly = cleaned.startsWith('+') ? cleaned.slice(1) : cleaned;
  if (!/^\d{8,15}$/.test(digitsOnly) || (cleaned.includes('+') && !cleaned.startsWith('+'))) {
    throw AppError.badRequest(
      `"${fieldName}" must contain 8 to 15 digits (with an optional leading "+").`,
      'VALIDATION_ERROR'
    );
  }
  return cleaned;
};

// ─── Timezone Helpers Standardized on Africa/Algiers (LO-05) ─────────────────

const algiersTodayStr = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Algiers',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year').value;
  const m = parts.find((p) => p.type === 'month').value;
  const d = parts.find((p) => p.type === 'day').value;
  return `${y}-${m}-${d}`;
};

const algiersMonthStr = (now = new Date()) => algiersTodayStr(now).slice(0, 7);

const safeTrim = (v) => (typeof v === 'string' ? v.trim() : '');

const validateCustomerFields = (fields = {}) => {
  if (!fields || typeof fields !== 'object') {
    throw AppError.badRequest('Customer fields must be an object.', 'VALIDATION_ERROR');
  }
  const rawPhone   = safeTrim(fields.phone_number);
  const first_name = sanitizeFormulaText(safeTrim(fields.first_name));
  const last_name  = sanitizeFormulaText(safeTrim(fields.last_name));
  const address    = sanitizeFormulaText(safeTrim(fields.address));
  const profession = sanitizeFormulaText(safeTrim(fields.profession));

  const errors = [];
  let phone_number = rawPhone;
  const digits = rawPhone.startsWith('+') ? rawPhone.slice(1) : rawPhone;
  if (!/^\d{8,15}$/.test(digits) || (rawPhone.includes('+') && !rawPhone.startsWith('+'))) {
    errors.push('phone_number must contain 8..15 digits with an optional leading "+"');
  }
  if (first_name.length < 1 || first_name.length > 100) {
    errors.push('first_name must be 1..100 characters after trimming');
  }
  if (last_name.length < 1 || last_name.length > 100) {
    errors.push('last_name must be 1..100 characters after trimming');
  }
  if (address.length < 1 || address.length > 1000) {
    errors.push('address must be 1..1000 characters after trimming');
  }
  if (profession.length < 1 || profession.length > 100) {
    errors.push('profession must be 1..100 characters after trimming');
  }

  if (errors.length) {
    throw AppError.badRequest(
      `Invalid customer fields: ${errors.join('; ')}.`,
      'VALIDATION_ERROR'
    );
  }

  return { phone_number, first_name, last_name, address, profession };
};

const validateAmount = (value, opts = {}) => {
  const {
    min,
    max = DEFAULT_MAX_AMOUNT,
    decimals_allowed = 2,
    fieldName = 'amount',
  } = opts;

  if (value === undefined || value === null || value === '') {
    throw AppError.badRequest(`"${fieldName}" is required.`, 'VALIDATION_ERROR');
  }
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw AppError.badRequest(`"${fieldName}" must be a finite number.`, 'VALIDATION_ERROR');
  }

  const str = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(str)) {
    throw AppError.badRequest(
      `"${fieldName}" must be a finite decimal number.`,
      'VALIDATION_ERROR'
    );
  }

  const dotIdx   = str.indexOf('.');
  const decimals = dotIdx === -1 ? 0 : str.length - dotIdx - 1;
  if (decimals > decimals_allowed) {
    throw AppError.badRequest(
      `"${fieldName}" must have at most ${decimals_allowed} decimal place(s).`,
      'VALIDATION_ERROR'
    );
  }

  const n = Number(str);
  if (!Number.isFinite(n)) {
    throw AppError.badRequest(`"${fieldName}" must be a finite number.`, 'VALIDATION_ERROR');
  }
  if (typeof min === 'number' && n < min) {
    throw AppError.badRequest(`"${fieldName}" must be >= ${min}.`, 'VALIDATION_ERROR');
  }
  if (typeof max === 'number' && n > max) {
    throw AppError.badRequest(`"${fieldName}" must be <= ${max}.`, 'VALIDATION_ERROR');
  }

  return n;
};

const validateVoidReason = (reason) => {
  if (reason === undefined || reason === null) {
    throw AppError.badRequest('void_reason is required.', 'MISSING_VOID_REASON');
  }
  if (typeof reason !== 'string') {
    throw AppError.badRequest(
      'void_reason must be a string of 1..500 characters after trimming.',
      'INVALID_VOID_REASON'
    );
  }
  const trimmed = reason.trim();
  if (trimmed.length < 1 || trimmed.length > 500) {
    throw AppError.badRequest(
      'void_reason must be 1..500 characters after trimming.',
      'INVALID_VOID_REASON'
    );
  }
  return trimmed;
};

const formatLocalDateOnly = (d) => algiersTodayStr(d);

const validateDateRange = (from, to, opts = {}) => {
  const now = opts.now instanceof Date ? opts.now : new Date();

  const f = parseDateOnly(from, 'from');
  const t = parseDateOnly(to,   'to');
  const today = formatLocalDateOnly(now);

  if (f > today || t > today) {
    throw AppError.badRequest('Date range cannot be in the future.', 'FUTURE_DATE');
  }
  if (t < f) {
    throw AppError.badRequest('"to" must be on or after "from".', 'INVALID_DATE_RANGE');
  }

  const dayMs  = 24 * 60 * 60 * 1000;
  const fromMs = (() => { const [y, m, d] = f.split('-').map(Number); return Date.UTC(y, m - 1, d); })();
  const toMs   = (() => { const [y, m, d] = t.split('-').map(Number); return Date.UTC(y, m - 1, d); })();
  const diff_days = Math.round((toMs - fromMs) / dayMs);

  if (diff_days > 366) {
    throw AppError.badRequest('Date range exceeds 366 days.', 'RANGE_TOO_LARGE');
  }

  return { from: f, to: t, diff_days };
};

module.exports = {
  MAX_INT32,
  DEFAULT_MAX_AMOUNT,
  requireFields,
  parsePositiveNumber,
  parsePositiveInt,
  parseId,
  parseDate,
  parseDateTime,
  parseString,
  parsePagination,
  escapeLike,
  sanitizeFormulaText,
  csvEscapeCell,
  normalizeCustomerPhone,
  algiersTodayStr,
  algiersMonthStr,
  validateCustomerFields,
  validateAmount,
  validateVoidReason,
  parseDateOnly,
  validateDateRange,
  formatLocalDateOnly,
};
