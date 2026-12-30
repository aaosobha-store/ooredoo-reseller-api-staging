'use strict';
const { validateAmount, parsePositiveNumber, parsePositiveInt, parseId } = require('../utils/validators');

describe('strict financial inputs', () => {
  test.each(['garbage', '12garbage', '', ' ', 'NaN', 'Infinity', Infinity, NaN, true, false, [], [12], {}, null, undefined, -1, 1e20, '1e3', '0x10', '1.001'])('rejects unsafe amount %p', value => {
    expect(() => validateAmount(value)).toThrow();
    expect(() => parsePositiveNumber(value, 'amount')).toThrow();
  });
  test.each([0, '0', 12.34, '12.34', 9999999999.99])('accepts bounded amount %p', value => {
    expect(validateAmount(value)).toBe(Number(value));
  });
  test.each(['1abc', '1.5', 1.5, [], true, Infinity, 2147483648])('rejects invalid integer %p', value => {
    expect(() => parsePositiveInt(value, 'quantity')).toThrow();
    expect(() => parseId(value)).toThrow();
  });
  test('zero is explicit and existing tighter limits remain effective', () => {
    expect(() => parsePositiveNumber(0, 'amount')).toThrow();
    expect(parsePositiveNumber(0, 'amount', true)).toBe(0);
    expect(() => validateAmount(101, { max: 100 })).toThrow();
  });
});
