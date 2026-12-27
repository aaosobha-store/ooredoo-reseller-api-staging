'use strict';

// Pure helpers for inventory money/cost maths and device identifiers. No DB, no I/O.
//
// MONEY RULES (no floating-point drift):
//   * Document amounts (prices, discounts, tax, totals) are INTEGER CENTS  (numeric(14,2) in the DB).
//   * Unit COSTS are INTEGER TEN-THOUSANDTHS "t4"                          (numeric(14,4) in the DB).
//   * All rounding is Math.round on integers; conversions to/from the DB go through strings.

const AppError = require('./AppError');

const MAX_CENTS = 99_999_999_999_999; // numeric(14,2) ceiling

// ── conversions ──────────────────────────────────────────────────────────────
/** "123.45" | 123.45 | 123 -> 12345. Rejects more than 2 decimals, negatives, NaN. */
function toCents(value, field = 'amount') {
  const s = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) {
    throw AppError.badRequest(`${field} must be a non-negative amount with at most 2 decimals.`, 'VALIDATION_ERROR');
  }
  const [i, f = ''] = s.split('.');
  const cents = Number(i) * 100 + Number((f + '00').slice(0, 2));
  if (cents > MAX_CENTS) throw AppError.badRequest(`${field} is too large.`, 'VALIDATION_ERROR');
  return cents;
}

/** 12345 -> "123.45" */
const centsToStr = (c) => {
  const n = Math.round(c);
  const sign = n < 0 ? '-' : '';
  const a = Math.abs(n);
  return `${sign}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
};

/** "123.4567" (pg numeric string) -> 1234567 */
function strToT4(v) {
  const s = String(v ?? '0').trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`Bad numeric: ${s}`);
  const frac = Math.round(Number(`0.${m[3] || '0'}`) * 10_000);
  const t4 = Number(m[2]) * 10_000 + frac;
  return m[1] ? -t4 : t4;
}
/** 1234567 -> "123.4567" */
const t4ToStr = (t) => {
  const n = Math.round(t);
  const sign = n < 0 ? '-' : '';
  const a = Math.abs(n);
  return `${sign}${Math.floor(a / 10_000)}.${String(a % 10_000).padStart(4, '0')}`;
};
/** cents -> t4 (a cents amount expressed in 1e-4 units) */
const centsToT4 = (c) => c * 100;
/** t4 -> cents, rounded */
const t4ToCents = (t) => Math.round(t / 100);

/** "19" | 19 | "19.5" -> basis points (1900 / 1950). Range 0..100 %. */
function ratePctToBp(rate, field = 'tax_rate') {
  const n = Number(rate ?? 0);
  if (!Number.isFinite(n) || n < 0 || n > 100 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    throw AppError.badRequest(`${field} must be between 0 and 100 with at most 2 decimals.`, 'VALIDATION_ERROR');
  }
  return Math.round(n * 100);
}

// ── purchase line / document maths ───────────────────────────────────────────
/**
 * One purchase line.
 *   gross = qty * unit price;  net = gross - discount;  tax = round(net * rate)
 *   line_total     = net + tax          (what the supplier invoices)
 *   capitalisedTax = tax when NOT recoverable (it then becomes part of the inventory cost)
 */
function computeLine({ qty, unitPriceC, discountC = 0, rateBp = 0, taxRecoverable = true }) {
  if (!Number.isInteger(qty) || qty <= 0) {
    throw AppError.badRequest('quantity must be a positive whole number.', 'VALIDATION_ERROR');
  }
  const grossC = qty * unitPriceC;
  if (discountC > grossC) throw AppError.badRequest('discount cannot exceed the line amount.', 'VALIDATION_ERROR');
  const netC = grossC - discountC;
  const taxC = Math.round((netC * rateBp) / 10_000);
  return { grossC, netC, taxC, lineTotalC: netC + taxC, capitalisedTaxC: taxRecoverable ? 0 : taxC };
}

/**
 * Spreads `totalC` (freight, customs...) over lines with the LARGEST-REMAINDER method so the
 * parts add up EXACTLY to the total. The rule is stored on the purchase (additional_cost_allocation):
 *   by_value    -> proportional to each line's net amount (falls back to by_quantity if every net is 0)
 *   by_quantity -> proportional to each line's quantity
 * Deterministic: ties go to the lowest index, so the result can always be reproduced.
 */
function allocateAdditionalCosts(lines, totalC, rule = 'by_value') {
  if (!lines.length || totalC === 0) return lines.map(() => 0);
  let weights = lines.map((l) => (rule === 'by_value' ? l.netC : l.qty));
  let sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) { weights = lines.map((l) => l.qty); sum = weights.reduce((a, b) => a + b, 0); }
  const exact = weights.map((w) => (totalC * w) / sum);
  const floors = exact.map(Math.floor);
  let remainder = totalC - floors.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => ({ i, frac: x - Math.floor(x) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; remainder > 0; k = (k + 1) % order.length, remainder -= 1) floors[order[k].i] += 1;
  return floors;
}

/** Landed cost per unit (t4) = (net + capitalised tax + allocated extra) / ordered qty. */
const unitLandedCostT4 = ({ netC, capitalisedTaxC, allocC, qty }) =>
  Math.round(((netC + capitalisedTaxC + allocC) * 100) / qty);

/**
 * Whole-document totals + per-line figures from validated input lines.
 * lines: [{ qty, unitPriceC, discountC, rateBp, taxRecoverable }]
 */
function computePurchase(lines, additionalCostsC = 0, rule = 'by_value') {
  const calc = lines.map((l) => ({ ...l, ...computeLine(l) }));
  const alloc = allocateAdditionalCosts(calc, additionalCostsC, rule);
  const items = calc.map((c, i) => ({
    ...c,
    allocC: alloc[i],
    unitLandedT4: unitLandedCostT4({ netC: c.netC, capitalisedTaxC: c.capitalisedTaxC, allocC: alloc[i], qty: c.qty }),
  }));
  const subtotalC = items.reduce((s, c) => s + c.grossC, 0);
  const discountTotalC = items.reduce((s, c) => s + (c.grossC - c.netC), 0);
  const taxTotalC = items.reduce((s, c) => s + c.taxC, 0);
  const grandTotalC = subtotalC - discountTotalC + taxTotalC + additionalCostsC;
  return { items, subtotalC, discountTotalC, taxTotalC, additionalCostsC, grandTotalC };
}

// ── weighted average cost (quantity-based products) ──────────────────────────
/**
 * New average (t4) after receiving `inQty` units at `inCostT4` on top of `oldQty` at `oldAvgT4`.
 * Outgoing quantities never change the average (they leave at the current average).
 */
function weightedAverageT4(oldQty, oldAvgT4, inQty, inCostT4) {
  if (!Number.isInteger(inQty) || inQty <= 0) throw new Error('inQty must be a positive integer');
  const q0 = Math.max(0, oldQty);
  return Math.round((q0 * oldAvgT4 + inQty * inCostT4) / (q0 + inQty));
}

// ── device identifiers ───────────────────────────────────────────────────────
/** Luhn check (IMEI check digit). */
function luhnValid(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** IMEI is a STRING of exactly 15 digits with a valid Luhn digit. Spaces/dashes are stripped. null if empty. */
function normalizeImei(value, field = 'imei') {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const s = String(value).replace(/[\s-]/g, '');
  if (!/^\d{15}$/.test(s)) throw AppError.badRequest(`${field} must be exactly 15 digits.`, 'INVALID_IMEI');
  if (!luhnValid(s)) {
    throw AppError.badRequest(`${field} "${s}" fails the IMEI check-digit test (typo or scan error).`, 'INVALID_IMEI');
  }
  return s;
}

/** Manufacturer serial: trimmed, upper-cased, 3-64 chars of A-Z 0-9 . _ / - . null if empty. */
function normalizeSerialNumber(value, field = 'serial_number') {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const s = String(value).trim().toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9][A-Z0-9._/-]{2,63}$/.test(s)) {
    throw AppError.badRequest(`${field} must be 3-64 characters (letters, digits, . _ / -).`, 'INVALID_SERIAL');
  }
  return s;
}

/** Validates one device entry. Dual-SIM = imei_1 + imei_2 on ONE entry (= one unit of stock). */
function normalizeDevice(entry, idx = 0) {
  const label = `serials[${idx}]`;
  const imei_1 = normalizeImei(entry?.imei_1 ?? entry?.imei, `${label}.imei_1`);
  const imei_2 = normalizeImei(entry?.imei_2, `${label}.imei_2`);
  const serial_number = normalizeSerialNumber(entry?.serial_number, `${label}.serial_number`);
  if (!imei_1 && !imei_2 && !serial_number) {
    throw AppError.badRequest(`${label}: an IMEI or a serial number is required.`, 'SERIAL_REQUIRED');
  }
  if (imei_2 && !imei_1) throw AppError.badRequest(`${label}: imei_2 requires imei_1.`, 'VALIDATION_ERROR');
  if (imei_1 && imei_2 && imei_1 === imei_2) {
    throw AppError.badRequest(`${label}: imei_1 and imei_2 must differ.`, 'VALIDATION_ERROR');
  }
  return { imei_1, imei_2, serial_number };
}

/** Normalises a SCANNED/typed code for lookup (digits-only IMEI, or upper-cased serial). */
const normalizeLookupCode = (code) => {
  const raw = String(code ?? '').trim();
  const stripped = raw.replace(/[\s-]/g, '');
  return /^\d{15}$/.test(stripped) ? stripped : raw.toUpperCase().replace(/\s+/g, '');
};

module.exports = {
  toCents, centsToStr, strToT4, t4ToStr, centsToT4, t4ToCents, ratePctToBp,
  computeLine, allocateAdditionalCosts, unitLandedCostT4, computePurchase,
  weightedAverageT4, luhnValid, normalizeImei, normalizeSerialNumber, normalizeDevice, normalizeLookupCode,
};
