/* global describe, test, expect */
const { formatMoney, formatMoneyWithCode } = require('../money');

describe('formatMoney', () => {
  test('known currencies get their symbol and thousands grouping', () => {
    expect(formatMoney('1500.00', 'INR')).toBe('₹1,500.00');
    expect(formatMoney('250', 'JPY')).toBe('¥250');
    expect(formatMoney('1234567.89', 'USD')).toBe('$1,234,567.89');
  });
  test('a currency with no known symbol falls back to its ISO code', () => {
    expect(formatMoney('100.00', 'XYZ')).toBe('XYZ\u00A0100.00');
  });
  test('a zero amount is still shown, not treated as missing', () => {
    expect(formatMoney('0.00', 'INR')).toBe('₹0.00');
  });
  test('never reparses the exact decimal text as a float (no rounding)', () => {
    expect(formatMoney('1250.001', 'INR')).toBe('₹1,250.001');
  });
  test('a value that is not a plain decimal string is returned as-is', () => {
    expect(formatMoney('', 'INR')).toBe('');
    expect(formatMoney(undefined, 'INR')).toBe('');
    expect(formatMoney('not-a-number', 'INR')).toBe('not-a-number');
  });
  test('a negative amount keeps its sign before the symbol', () => {
    expect(formatMoney('-50.00', 'INR')).toBe('-₹50.00');
  });
});

describe('formatMoneyWithCode (quotation display: symbol, the currency\'s own decimals, and the ISO code)', () => {
  test('INR, USD and EUR read "symbol amount CODE" with two decimals, from the backend\'s three-decimal text', () => {
    expect(formatMoneyWithCode('1000.000', 'INR')).toBe('₹1,000.00 INR');
    expect(formatMoneyWithCode('1000.000', 'USD')).toBe('$1,000.00 USD');
    expect(formatMoneyWithCode('1000.000', 'EUR')).toBe('€1,000.00 EUR');
    expect(formatMoneyWithCode('1000', 'INR')).toBe('₹1,000.00 INR');
    expect(formatMoneyWithCode('1250.500', 'GBP')).toBe('£1,250.50 GBP');
  });

  test('the currency comes from the argument, never a default: nothing is assumed to be rupees', () => {
    expect(formatMoneyWithCode('99.000', 'USD')).not.toContain('INR');
    expect(formatMoneyWithCode('99.000', 'USD')).not.toContain('₹');
  });

  test('zero-decimal currencies show no decimals and three-decimal currencies show three', () => {
    expect(formatMoneyWithCode('250.000', 'JPY')).toBe('¥250 JPY');
    expect(formatMoneyWithCode('250', 'KRW')).toBe('₩250 KRW');
    expect(formatMoneyWithCode('500', 'VND')).toBe('₫500 VND');
    expect(formatMoneyWithCode('10.500', 'BHD')).toBe('BHD\u00A010.500');
    expect(formatMoneyWithCode('10.5', 'BHD')).toBe('BHD\u00A010.500');
    expect(formatMoneyWithCode('10', 'KWD')).toBe('KWD\u00A010.000');
    expect(formatMoneyWithCode('10.125', 'OMR')).toBe('OMR\u00A010.125');
  });

  test('excess trailing zeroes are stripped without rounding or rejecting valid amounts', () => {
    expect(formatMoneyWithCode('1000.000', 'INR')).toBe('₹1,000.00 INR');
    expect(formatMoneyWithCode('1000.0000', 'JPY')).toBe('¥1,000 JPY');
    expect(formatMoneyWithCode('10.5000', 'BHD')).toBe('BHD\u00A010.500');
    expect(formatMoneyWithCode('10.1250', 'KWD')).toBe('KWD\u00A010.125');
    expect(formatMoneyWithCode('100', 'AED')).toBe('AED\u00A0100.00');
  });

  test('excess non-zero precision returns an empty string (never rounds, truncates, or silently displays)', () => {
    expect(formatMoneyWithCode('1250.125', 'INR')).toBe('');
    expect(formatMoneyWithCode('1250.001', 'INR')).toBe('');
    expect(formatMoneyWithCode('0.999', 'INR')).toBe('');
    expect(formatMoneyWithCode('0.999', 'USD')).toBe('');
    expect(formatMoneyWithCode('250.5', 'JPY')).toBe('');
    expect(formatMoneyWithCode('250.01', 'KRW')).toBe('');
    expect(formatMoneyWithCode('10.1234', 'BHD')).toBe('');
    expect(formatMoneyWithCode('10.0001', 'OMR')).toBe('');
  });

  test('large values keep every digit (the integer part is grouped as text, never a float)', () => {
    expect(formatMoneyWithCode('1234567890123456.780', 'INR')).toBe('₹1,234,567,890,123,456.78 INR'); // beyond Number.MAX_SAFE_INTEGER
    expect(formatMoneyWithCode('99999999999999.999', 'BHD')).toBe('BHD\u00A099,999,999,999,999.999');
    expect(formatMoneyWithCode('99999999999999.990', 'USD')).toBe('$99,999,999,999,999.99 USD');
    expect(formatMoneyWithCode('99999999999999.999', 'USD')).toBe('');
    expect(formatMoneyWithCode('1000000', 'EUR')).toBe('€1,000,000.00 EUR');
  });

  test('zero is shown as zero, a negative keeps its sign', () => {
    expect(formatMoneyWithCode('0.000', 'INR')).toBe('₹0.00 INR');
    expect(formatMoneyWithCode('-50.000', 'INR')).toBe('-₹50.00 INR');
  });

  test('a missing, non-text or non-decimal amount gives an empty string, never zero', () => {
    for (const bad of [undefined, null, 1000, {}, '', ' ', 'abc', '1,000.00', '1e3', '12.', '.5', '--1']) expect(formatMoneyWithCode(bad, 'INR')).toBe('');
  });

  test('an unsupported or invalid currency gives an empty string: money is never shown without a supported currency', () => {
    for (const bad of [undefined, null, '', 'inr', 'Inr', 'RUPEE', 'IN', 'INR ', 'CHF', 'XYZ', 'QAR', 'SAR', 'CLF', 'constructor', 5, {}]) {
      expect(formatMoneyWithCode('1000.000', bad)).toBe('');
    }
  });

  test('formatMoney (invoices, payments) is unchanged by this', () => {
    expect(formatMoney('1500.00', 'INR')).toBe('₹1,500.00');
    expect(formatMoney('1250.500', 'INR')).toBe('₹1,250.500');
  });
});
