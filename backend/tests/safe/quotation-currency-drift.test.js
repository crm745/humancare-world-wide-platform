/* global describe, test, expect, __dirname */
// Drift guard: the backend and the mobile app must support exactly the same quotation currencies, with the same number of decimals.
//
// WHY: the backend (payments/payment-money.js CURRENCY_EXPONENT) decides which currencies can reach a published quotation, and the mobile formatter
// (apps/mobile/src/lib/money.js CURRENCY_DECIMALS, a hand-kept copy) refuses to show a currency it does not know. If the two drift apart, a patient's
// Accept button is disabled with an empty amount. This test fails the moment either table gains, loses or changes a currency.
//
// Pure: it reads two source files. No database, no network. The mobile file is ES-module source that cannot be required from here, so its table is
// read as text. When the mobile app is not in this checkout (a backend-only deployment) the comparison is reported as SKIPPED, never as passed.
const fs = require('fs');
const path = require('path');
const { CURRENCY_EXPONENT } = require('../../src/modules/payments/payment-money');

const MOBILE_MONEY = path.resolve(__dirname, '../../../apps/mobile/src/lib/money.js');
const mobileAvailable = fs.existsSync(MOBILE_MONEY);

// The currencies in force today. Changing this list is a deliberate act: change BOTH tables first, then this list.
const EXPECTED = Object.freeze({
  INR: 2, USD: 2, EUR: 2, GBP: 2, AED: 2, SGD: 2, AUD: 2, CAD: 2,
  JPY: 0, KRW: 0, VND: 0,
  BHD: 3, KWD: 3, OMR: 3,
});

/** The mobile table as { CODE: exponent }, read from the source text of `const CURRENCY_DECIMALS = Object.freeze({ ... });`. Throws if it cannot be read exactly. */
function readMobileTable(source) {
  const start = source.indexOf('const CURRENCY_DECIMALS');
  if (start < 0) throw new Error('money.js no longer defines CURRENCY_DECIMALS: update this drift guard.');
  const open = source.indexOf('{', start);
  const close = source.indexOf('})', open);
  if (open < 0 || close < 0) throw new Error('CURRENCY_DECIMALS is not an Object.freeze({ ... }) literal any more: update this drift guard.');
  const body = source.slice(open + 1, close).replace(/\/\/[^\n]*/g, ''); // comments are not entries
  const table = {};
  for (const [, code, digits] of body.matchAll(/\b([A-Z]{3})\s*:\s*(\d+)/g)) {
    if (Object.prototype.hasOwnProperty.call(table, code)) throw new Error(`CURRENCY_DECIMALS lists ${code} twice.`);
    table[code] = Number(digits);
  }
  const leftover = body.replace(/\b[A-Z]{3}\s*:\s*\d+/g, '').replace(/[\s,]/g, '');
  if (leftover !== '') throw new Error(`CURRENCY_DECIMALS has an entry this guard cannot read: "${leftover.slice(0, 40)}"`);
  return table;
}

/** Every difference between two tables, as readable lines. An empty list means they match. */
function differences(backend, mobile) {
  const problems = [];
  const codes = [...new Set([...Object.keys(backend), ...Object.keys(mobile)])].sort();
  for (const code of codes) {
    if (!(code in mobile)) problems.push(`${code}: in the backend but missing from the mobile table`);
    else if (!(code in backend)) problems.push(`${code}: in the mobile table but not supported by the backend`);
    else if (backend[code] !== mobile[code]) problems.push(`${code}: backend has ${backend[code]} decimals, mobile has ${mobile[code]}`);
  }
  return problems;
}

describe('the guard itself detects every kind of drift (no files involved)', () => {
  const same = { INR: 2, JPY: 0, KWD: 3 };

  test('identical tables have no differences', () => {
    expect(differences(same, { ...same })).toEqual([]);
  });

  test('a currency removed from either side fails', () => {
    expect(differences(same, { INR: 2, JPY: 0 })).toEqual(['KWD: in the backend but missing from the mobile table']);
    expect(differences({ INR: 2, JPY: 0 }, same)).toEqual(['KWD: in the mobile table but not supported by the backend']);
  });

  test('a currency added to either side fails', () => {
    expect(differences({ ...same, CHF: 2 }, same)).toEqual(['CHF: in the backend but missing from the mobile table']);
    expect(differences(same, { ...same, CHF: 2 })).toEqual(['CHF: in the mobile table but not supported by the backend']);
  });

  test('a different number of decimals fails', () => {
    expect(differences(same, { ...same, JPY: 2 })).toEqual(['JPY: backend has 0 decimals, mobile has 2']);
    expect(differences({ ...same, KWD: 2 }, same)).toEqual(['KWD: backend has 2 decimals, mobile has 3']);
  });

  test('the mobile table reader refuses a table it cannot read exactly', () => {
    const wrap = (inner) => `const CURRENCY_DECIMALS = Object.freeze({\n${inner}\n});\n`;
    expect(readMobileTable(wrap('  INR: 2, USD: 2,\n  JPY: 0, // no decimals'))).toEqual({ INR: 2, USD: 2, JPY: 0 });
    expect(() => readMobileTable('const OTHER = {};')).toThrow(/no longer defines CURRENCY_DECIMALS/);
    expect(() => readMobileTable(wrap('  INR: 2, INR: 3'))).toThrow(/lists INR twice/);
    expect(() => readMobileTable(wrap('  INR: 2, ...EXTRA'))).toThrow(/cannot read/);
    expect(() => readMobileTable(wrap('  INR: two'))).toThrow(/cannot read/);
  });

  test('a mutated copy of the REAL mobile source is caught (remove, add, change)', () => {
    if (!mobileAvailable) return; // reported by the comparison tests below as skipped
    const source = fs.readFileSync(MOBILE_MONEY, 'utf8');
    expect(source).toContain('KWD: 3'); // the mutations below assume this entry exists
    expect(differences(CURRENCY_EXPONENT, readMobileTable(source.replace('KWD: 3', '')))).toEqual(['KWD: in the backend but missing from the mobile table']);
    expect(differences(CURRENCY_EXPONENT, readMobileTable(source.replace('KWD: 3', 'KWD: 3, CHF: 2')))).toEqual(['CHF: in the mobile table but not supported by the backend']);
    expect(differences(CURRENCY_EXPONENT, readMobileTable(source.replace('KWD: 3', 'KWD: 2')))).toEqual(['KWD: backend has 3 decimals, mobile has 2']);
  });
});

describe('backend payments/payment-money.js vs mobile src/lib/money.js', () => {
  const compare = mobileAvailable ? test : test.skip; // never silently "passes" when the mobile app is not in this checkout

  compare('both sides support exactly the same currency codes', () => {
    const mobile = readMobileTable(fs.readFileSync(MOBILE_MONEY, 'utf8'));
    expect(Object.keys(mobile).sort()).toEqual(Object.keys(CURRENCY_EXPONENT).sort());
  });

  compare('every currency has the same number of decimals on both sides', () => {
    const mobile = readMobileTable(fs.readFileSync(MOBILE_MONEY, 'utf8'));
    expect(differences(CURRENCY_EXPONENT, mobile)).toEqual([]);
  });

  compare('the tables are exactly the 14 currencies in force today (a deliberate change must update this list too)', () => {
    const mobile = readMobileTable(fs.readFileSync(MOBILE_MONEY, 'utf8'));
    expect(Object.keys(EXPECTED)).toHaveLength(14);
    expect(CURRENCY_EXPONENT).toEqual(EXPECTED);
    expect(mobile).toEqual(EXPECTED);
  });
});
