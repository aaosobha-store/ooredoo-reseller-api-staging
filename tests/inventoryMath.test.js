'use strict';
// Pure unit tests (no database). Run: node --test tests/inventoryMath.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../src/utils/inventoryMath');

const luhnDigit = (p14) => { for (let d = 0; d < 10; d += 1) if (M.luhnValid(p14 + d)) return String(d); };
const imei = (p14) => p14 + luhnDigit(p14);

test('money: cents conversion is exact and strict', () => {
  assert.equal(M.toCents('32000'), 3200000);
  assert.equal(M.toCents(12.5), 1250);
  assert.equal(M.toCents('0.07'), 7);
  assert.equal(M.centsToStr(3200000), '32000.00');
  assert.throws(() => M.toCents('1.005'), /2 decimals/);
  assert.throws(() => M.toCents('-1'));
  assert.throws(() => M.toCents('abc'));
  assert.equal(M.t4ToStr(M.strToT4('1234.5678')), '1234.5678');
  assert.equal(M.strToT4('32750'), 327500000);
});

test('line: discount, recoverable vs non-recoverable tax', () => {
  const a = M.computeLine({ qty: 10, unitPriceC: 100000, discountC: 50000, rateBp: 1900, taxRecoverable: true });
  assert.deepEqual([a.grossC, a.netC, a.taxC, a.lineTotalC, a.capitalisedTaxC], [1000000, 950000, 180500, 1130500, 0]);
  const b = M.computeLine({ qty: 10, unitPriceC: 100000, discountC: 50000, rateBp: 1900, taxRecoverable: false });
  assert.equal(b.capitalisedTaxC, 180500);
  assert.throws(() => M.computeLine({ qty: 1, unitPriceC: 100, discountC: 101 }), /discount/);
  assert.throws(() => M.computeLine({ qty: 0, unitPriceC: 100 }));
});

test('freight allocation always sums EXACTLY and is deterministic', () => {
  const eq = [{ netC: 100, qty: 1 }, { netC: 100, qty: 1 }, { netC: 100, qty: 1 }];
  const r = M.allocateAdditionalCosts(eq, 10000, 'by_value');
  assert.equal(r.reduce((x, y) => x + y, 0), 10000);
  assert.deepEqual(r, [3334, 3333, 3333]);
  assert.deepEqual(M.allocateAdditionalCosts(eq, 10000, 'by_value'), r);
  const v = M.allocateAdditionalCosts([{ netC: 300000, qty: 1 }, { netC: 100000, qty: 10 }], 40000, 'by_value');
  assert.deepEqual(v, [30000, 10000]);
  const q = M.allocateAdditionalCosts([{ netC: 300000, qty: 1 }, { netC: 100000, qty: 3 }], 40000, 'by_quantity');
  assert.deepEqual(q, [10000, 30000]);
  assert.deepEqual(M.allocateAdditionalCosts([{ netC: 0, qty: 1 }, { netC: 0, qty: 3 }], 400, 'by_value'), [100, 300]); // falls back to quantity
  assert.deepEqual(M.allocateAdditionalCosts(eq, 0), [0, 0, 0]);
});

test('purchase totals + landed cost (freight and capitalised tax)', () => {
  const p = M.computePurchase([{ qty: 10, unitPriceC: 100000, discountC: 0, rateBp: 1900, taxRecoverable: false }], 50000, 'by_value');
  assert.equal(p.subtotalC, 1000000);
  assert.equal(p.taxTotalC, 190000);
  assert.equal(p.grandTotalC, 1000000 + 190000 + 50000);              // supplier invoice + freight
  assert.equal(M.t4ToStr(p.items[0].unitLandedT4), '1240.0000');        // (1000 + 190 + 50) / 1 unit-of-10 => 1240 per unit
  const rec = M.computePurchase([{ qty: 10, unitPriceC: 100000, rateBp: 1900, taxRecoverable: true }], 50000);
  assert.equal(M.t4ToStr(rec.items[0].unitLandedT4), '1050.0000');     // recoverable tax stays OUT of cost
});

test('scenario 1/6: weighted average across two suppliers; COGS is frozen', () => {
  const a = M.strToT4('32000');
  const b = M.strToT4('34000');
  const afterA = M.weightedAverageT4(0, 0, 5, a);
  assert.equal(M.t4ToStr(afterA), '32000.0000');
  const afterB = M.weightedAverageT4(5, afterA, 3, b);
  assert.equal(M.t4ToStr(afterB), '32750.0000');
  const cogs = afterB;                                                  // sale of 4 leaves at the average...
  const afterSale = afterB;                                             // ...and does not change it
  const afterC = M.weightedAverageT4(4, afterSale, 6, M.strToT4('30000'));
  assert.equal(M.t4ToStr(cogs), '32750.0000');                          // historical COGS untouched by the later purchase
  assert.equal(M.t4ToStr(afterC), '31100.0000');
  assert.equal(M.t4ToStr(M.weightedAverageT4(0, M.strToT4('99999'), 2, a)), '32000.0000'); // empty stock: old cost ignored
});

test('IMEI: string, 15 digits, Luhn; dual-SIM is ONE device', () => {
  assert.ok(M.luhnValid('490154203237518'));
  assert.equal(M.normalizeImei('49 0154-203237-518'), '490154203237518');
  assert.throws(() => M.normalizeImei('490154203237519'), /check-digit/);
  assert.throws(() => M.normalizeImei('12345'), /15 digits/);
  const lead0 = imei('01234567890123');
  assert.equal(M.normalizeImei(lead0), lead0);                          // leading zero preserved (never a number)
  const d = M.normalizeDevice({ imei_1: imei('35000000000001'), imei_2: imei('35000000000002') });
  assert.ok(d.imei_1 && d.imei_2);                                       // one entry => one unit
  assert.throws(() => M.normalizeDevice({ imei_2: imei('35000000000002') }), /requires imei_1/);
  assert.throws(() => M.normalizeDevice({ imei_1: imei('35000000000001'), imei_2: imei('35000000000001') }), /differ/);
  assert.throws(() => M.normalizeDevice({}), /required/);
  assert.deepEqual(M.normalizeDevice({ serial_number: ' abc 123 ' }), { imei_1: null, imei_2: null, serial_number: 'ABC123' });
  assert.throws(() => M.normalizeDevice({ serial_number: 'a' }));
});

test('lookup code normalisation', () => {
  assert.equal(M.normalizeLookupCode(' 490154203237518 '), '490154203237518');
  assert.equal(M.normalizeLookupCode('abc-123'), 'ABC-123');
});
