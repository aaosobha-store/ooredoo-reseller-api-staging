'use strict';

// Pure helpers for inventory money/cost maths and device identifiers. No DB, no I/O.
//
// MONEY RULES (no floating-point drift & no Number.MAX_SAFE_INTEGER overflow — MD-14):
//   * Document amounts (prices, discounts, tax, totals) are INTEGER CENTS  (numeric(14,2) in the DB).
//   * Unit COSTS are INTEGER TEN-THOUSANDTHS "t4"                          (numeric(14,4) in the DB).
//   * Intermediate multiplications/divisions use BigInt; outputs are bounded safe integers.

const AppError = require('./AppError');

const MAX_CENTS = 99_999_999_999_99;    // <= 99,999,999,999.99 (fits PostgreSQL numeric(14,2))
const MAX_CENTS_BIG = BigInt(MAX_CENTS);
const MAX_T4 = 99_999_999_999_999;      // <= 9,999,999,999.9999 (fits PostgreSQL numeric(14,4))
const MAX_T4_BIG = BigInt(MAX_T4);

/** Half-away-from-zero integer division for non-negative BigInts: round(num / den). */
const roundDivBig = (num, den) => (num * 2n + den) / (2n * den);

// ── conversions ──────────────────────────────────────────────────────────────
/** "123.45" | 123.45 | 123 -> 12345. Rejects > 2 decimals, negatives, NaN, Infinity, scientific notation. */
function toCents(value, field = 'amount') {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw AppError.badRequest(`${field} must be a non-negative amount with at most 2 decimals.`, 'VALIDATION_ERROR');
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw AppError.badRequest(`${field} must be a finite non-negative amount.`, 'VALIDATION_ERROR');
  }
  const s = typeof value === 'number' ? String(value) : value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) {
    throw AppError.badRequest(`${field} must be a non-negative amount with at most 2 decimals.`, 'VALIDATION_ERROR');
  }
  const [i, f = ''] = s.split('.');
  const centsBig = BigInt(i) * 100n + BigInt((f + '00').slice(0, 2));
  if (centsBig > MAX_CENTS_BIG) {
    throw AppError.badRequest(`${field} is too large.`, 'VALIDATION_ERROR');
  }
  return Number(centsBig);
}

/** 12345 -> "123.45" */
const centsToStr = (c) => {
  if (!Number.isFinite(c)) {
    throw AppError.badRequest('Invalid cent amount.', 'VALIDATION_ERROR');
  }
  const n = BigInt(Math.round(c));
  const sign = n < 0n ? '-' : '';
  const a = n < 0n ? -n : n;
  return `${sign}${(a / 100n).toString()}.${(a % 100n).toString().padStart(2, '0')}`;
};

/** "123.4567" | 123.4567 (pg numeric string or finite number) -> 1234567 */
function strToT4(v, field = 'cost') {
  if (v === undefined || v === null || v === '') return 0;
  let s;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) {
      throw AppError.badRequest(`${field} must be a finite number.`, 'VALIDATION_ERROR');
    }
    if (Math.abs(v) > 9_999_999_999.9999) {
      throw AppError.badRequest(`${field} exceeds maximum supported cost.`, 'VALIDATION_ERROR');
    }
    const raw = String(v);
    s = /[eE]/.test(raw) ? v.toFixed(6) : raw;
  } else if (typeof v === 'string') {
    s = v.trim();
    if (!s) return 0;
  } else {
    throw AppError.badRequest(`${field} must be a valid numeric value.`, 'VALIDATION_ERROR');
  }

  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) {
    throw AppError.badRequest(`${field} must be a valid decimal number without scientific notation.`, 'VALIDATION_ERROR');
  }

  const intBig = BigInt(m[2]);
  const fracPadded = (m[3] || '').padEnd(5, '0').slice(0, 5);
  const frac4Big = BigInt(fracPadded.slice(0, 4));
  const fifthDigit = Number(fracPadded[4]);
  const roundedFrac = fifthDigit >= 5 ? frac4Big + 1n : frac4Big;

  const absT4 = intBig * 10_000n + roundedFrac;
  if (absT4 > MAX_T4_BIG) {
    throw AppError.badRequest(`${field} exceeds maximum supported cost.`, 'VALIDATION_ERROR');
  }
  if (absT4 === 0n) return 0;
  return m[1] ? -Number(absT4) : Number(absT4);
}

/** 1234567 -> "123.4567" */
const t4ToStr = (t) => {
  if (!Number.isFinite(t)) {
    throw AppError.badRequest('Invalid unit cost.', 'VALIDATION_ERROR');
  }
  const n = BigInt(Math.round(t));
  const sign = n < 0n ? '-' : '';
  const a = n < 0n ? -n : n;
  return `${sign}${(a / 10_000n).toString()}.${(a % 10_000n).toString().padStart(4, '0')}`;
};

/** cents -> t4 (a cents amount expressed in 1e-4 units) */
const centsToT4 = (c) => {
  const res = BigInt(Math.round(c)) * 100n;
  if (res > MAX_T4_BIG || res < -MAX_T4_BIG) {
    throw AppError.badRequest('Cost exceeds maximum supported precision.', 'VALIDATION_ERROR');
  }
  return Number(res);
};

/** t4 -> cents, rounded */
const t4ToCents = (t) => Math.round(t / 100);

/** "19" | 19 | "19.5" -> basis points (1900 / 1950). Range 0..100 %. */
function ratePctToBp(rate, field = 'tax_rate') {
  if (rate === undefined || rate === null || rate === '') return 0;
  if (typeof rate !== 'number' && typeof rate !== 'string') {
    throw AppError.badRequest(`${field} must be between 0 and 100 with at most 2 decimals.`, 'VALIDATION_ERROR');
  }
  const s = String(rate).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) {
    throw AppError.badRequest(`${field} must be between 0 and 100 with at most 2 decimals.`, 'VALIDATION_ERROR');
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw AppError.badRequest(`${field} must be between 0 and 100 with at most 2 decimals.`, 'VALIDATION_ERROR');
  }
  return Math.round(n * 100);
}

// ── purchase line / document maths ───────────────────────────────────────────
/**
 * One purchase line using BigInt intermediate arithmetic (MD-14).
 *   gross = qty * unit price;  net = gross - discount;  tax = round(net * rate)
 *   line_total     = net + tax          (what the supplier invoices)
 *   capitalisedTax = tax when NOT recoverable (it then becomes part of the inventory cost)
 */
function computeLine({ qty, unitPriceC, discountC = 0, rateBp = 0, taxRecoverable = true }) {
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    throw AppError.badRequest('quantity must be a positive whole number.', 'VALIDATION_ERROR');
  }
  if (!Number.isSafeInteger(unitPriceC) || unitPriceC < 0) {
    throw AppError.badRequest('unit_purchase_price must be a valid non-negative cent integer.', 'VALIDATION_ERROR');
  }
  if (!Number.isSafeInteger(discountC) || discountC < 0) {
    throw AppError.badRequest('discount_amount must be a valid non-negative cent integer.', 'VALIDATION_ERROR');
  }
  if (!Number.isSafeInteger(rateBp) || rateBp < 0 || rateBp > 10_000) {
    throw AppError.badRequest('tax_rate basis points must be between 0 and 10000.', 'VALIDATION_ERROR');
  }

  const grossBig = BigInt(qty) * BigInt(unitPriceC);
  if (grossBig > MAX_CENTS_BIG) {
    throw AppError.badRequest('Line gross amount exceeds maximum allowed total.', 'VALIDATION_ERROR');
  }

  const discBig = BigInt(discountC);
  if (discBig > grossBig) {
    throw AppError.badRequest('discount cannot exceed the line amount.', 'VALIDATION_ERROR');
  }

  const netBig = grossBig - discBig;
  const taxBig = roundDivBig(netBig * BigInt(rateBp), 10_000n);
  const lineTotalBig = netBig + taxBig;
  if (lineTotalBig > MAX_CENTS_BIG) {
    throw AppError.badRequest('Line total exceeds maximum allowed total.', 'VALIDATION_ERROR');
  }

  const grossC = Number(grossBig);
  const netC = Number(netBig);
  const taxC = Number(taxBig);
  const lineTotalC = Number(lineTotalBig);
  return { grossC, netC, taxC, lineTotalC, capitalisedTaxC: taxRecoverable ? 0 : taxC };
}

/**
 * Spreads `totalC` (freight, customs...) over lines with the LARGEST-REMAINDER method using BigInt
 * so parts add up EXACTLY to `totalC` without overflow (MD-14).
 */
function allocateAdditionalCosts(lines, totalC, rule = 'by_value') {
  if (!lines.length || totalC === 0) return lines.map(() => 0);
  if (!Number.isSafeInteger(totalC) || totalC < 0 || BigInt(totalC) > MAX_CENTS_BIG) {
    throw AppError.badRequest('additional_costs must be a valid non-negative amount.', 'VALIDATION_ERROR');
  }

  const totalBig = BigInt(totalC);
  let weights = lines.map((l) => BigInt(rule === 'by_value' ? l.netC : l.qty));
  let sumBig = weights.reduce((a, b) => a + b, 0n);
  if (sumBig === 0n) {
    weights = lines.map((l) => BigInt(l.qty));
    sumBig = weights.reduce((a, b) => a + b, 0n);
  }
  if (sumBig <= 0n) {
    throw AppError.badRequest('Cannot allocate additional costs across zero-quantity lines.', 'VALIDATION_ERROR');
  }

  const floorsBig = [];
  const remainders = [];
  let sumFloors = 0n;

  for (let i = 0; i < weights.length; i += 1) {
    const prod = totalBig * weights[i];
    const fl = prod / sumBig;
    const rem = prod % sumBig;
    floorsBig.push(fl);
    remainders.push({ i, rem });
    sumFloors += fl;
  }

  remainders.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i));
  let leftover = Number(totalBig - sumFloors);
  for (let k = 0; leftover > 0; k = (k + 1) % remainders.length, leftover -= 1) {
    floorsBig[remainders[k].i] += 1n;
  }

  return floorsBig.map((f) => {
    if (f > MAX_CENTS_BIG) {
      throw AppError.badRequest('Allocated cost exceeds maximum allowed line total.', 'VALIDATION_ERROR');
    }
    return Number(f);
  });
}

/** Landed cost per unit (t4) = (net + capitalised tax + allocated extra) / ordered qty. */
const unitLandedCostT4 = ({ netC, capitalisedTaxC, allocC, qty }) => {
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    throw AppError.badRequest('quantity must be a positive whole number.', 'VALIDATION_ERROR');
  }
  const numBig = (BigInt(netC) + BigInt(capitalisedTaxC) + BigInt(allocC)) * 100n;
  const landedBig = roundDivBig(numBig, BigInt(qty));
  if (landedBig > MAX_T4_BIG) {
    throw AppError.badRequest('Unit landed cost exceeds maximum supported value.', 'VALIDATION_ERROR');
  }
  return Number(landedBig);
};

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
    unitLandedT4: unitLandedCostT4({
      netC: c.netC,
      capitalisedTaxC: c.capitalisedTaxC,
      allocC: alloc[i],
      qty: c.qty,
    }),
  }));

  const subtotalBig = items.reduce((s, c) => s + BigInt(c.grossC), 0n);
  const discountTotalBig = items.reduce((s, c) => s + BigInt(c.grossC - c.netC), 0n);
  const taxTotalBig = items.reduce((s, c) => s + BigInt(c.taxC), 0n);
  const grandTotalBig = subtotalBig - discountTotalBig + taxTotalBig + BigInt(additionalCostsC);

  if (subtotalBig > MAX_CENTS_BIG || grandTotalBig > MAX_CENTS_BIG) {
    throw AppError.badRequest('Purchase total exceeds maximum allowed document amount.', 'VALIDATION_ERROR');
  }

  return {
    items,
    subtotalC: Number(subtotalBig),
    discountTotalC: Number(discountTotalBig),
    taxTotalC: Number(taxTotalBig),
    additionalCostsC,
    grandTotalC: Number(grandTotalBig),
  };
}

// ── weighted average cost (quantity-based products) ──────────────────────────
/**
 * New average (t4) after receiving `inQty` units at `inCostT4` on top of `oldQty` at `oldAvgT4`.
 * Uses BigInt intermediate products so large quantities x unit costs never overflow (MD-14).
 */
function weightedAverageT4(oldQty, oldAvgT4, inQty, inCostT4) {
  if (!Number.isSafeInteger(inQty) || inQty <= 0) {
    throw AppError.badRequest('inQty must be a positive integer.', 'VALIDATION_ERROR');
  }
  const q0 = BigInt(Math.max(0, Math.trunc(Number(oldQty) || 0)));
  const avg0 = BigInt(Math.max(0, Math.round(Number(oldAvgT4) || 0)));
  const qIn = BigInt(inQty);
  const costIn = BigInt(Math.max(0, Math.round(Number(inCostT4) || 0)));

  const totalCostBig = q0 * avg0 + qIn * costIn;
  const totalQtyBig = q0 + qIn;
  const newAvgBig = roundDivBig(totalCostBig, totalQtyBig);

  if (newAvgBig > MAX_T4_BIG) {
    throw AppError.badRequest('Weighted average cost exceeds maximum supported precision.', 'VALIDATION_ERROR');
  }
  return Number(newAvgBig);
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
  MAX_CENTS, MAX_T4,
  toCents, centsToStr, strToT4, t4ToStr, centsToT4, t4ToCents, ratePctToBp,
  computeLine, allocateAdditionalCosts, unitLandedCostT4, computePurchase,
  weightedAverageT4, luhnValid, normalizeImei, normalizeSerialNumber, normalizeDevice, normalizeLookupCode,
};
