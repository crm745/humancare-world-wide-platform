// Display-only money formatting. The backend (payments/payment-money.js) is the only place that does money
// ARITHMETIC, and it always sends amounts as exact decimal strings (e.g. "1500.00", "250", never a number) —
// this never reparses them as a float, it only adds a currency symbol and groups the integer part with commas.

const CURRENCY_SYMBOLS = {
  INR: '₹', USD: '$', EUR: '€', GBP: '£', AED: 'AED\u00A0', SGD: 'S$', AUD: 'A$', CAD: 'C$',
  JPY: '¥', KRW: '₩', VND: '₫', BHD: 'BHD\u00A0', KWD: 'KWD\u00A0', OMR: 'OMR\u00A0',
};

// "1500" -> "1,500" (never touches the fractional part).
const grouped = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * `amountText` is the backend's exact decimal string for `currency`. Returns e.g. "₹1,500.00"; a currency with no
 * known symbol falls back to its ISO code ("AED 100.00"). An amount that isn't a plain decimal string (missing,
 * not text, not digits) is returned as-is, so nothing is ever silently hidden from the screen.
 */
export function formatMoney(amountText, currency) {
  if (typeof amountText !== 'string') return '';
  const match = /^(-?)(\d+)(\.(\d+))?$/.exec(amountText.trim());
  if (!match) return amountText;
  const [, sign, intPart, , fraction] = match;
  const symbol = CURRENCY_SYMBOLS[currency] || (currency ? `${currency}\u00A0` : '');
  return `${sign}${symbol}${grouped(intPart)}${fraction ? `.${fraction}` : ''}`;
}

// ---- Quotation display: symbol, grouped amount with the currency's own number of decimals, and the ISO code ("₹1,000.00 INR") ----------------------------
// Supported quotation currencies and their ISO 4217 minor-unit exponents, matching backend/src/modules/payments/payment-money.js.
const CURRENCY_DECIMALS = Object.freeze({
  INR: 2, USD: 2, EUR: 2, GBP: 2, AED: 2, SGD: 2, AUD: 2, CAD: 2,
  JPY: 0, KRW: 0, VND: 0,
  BHD: 3, KWD: 3, OMR: 3,
});
const ISO_CODE = /^[A-Z]{3}$/;

/**
 * Display-only, like formatMoney, and the same rule: the backend's exact decimal text is never parsed as a float, never converted and never rounded.
 * Only trailing zeroes are dropped from the fraction, then padded with zeroes to the currency's permitted minor units:
 *   "1000.000" INR -> "₹1,000.00 INR"; "1000.0000" JPY -> "¥1,000 JPY"; "10.500" BHD -> "BHD 10.500".
 * Any remaining non-zero fraction digit beyond the currency's permitted minor units ("1250.125" INR, "0.999" INR, "250.5" JPY), an unsupported
 * currency code, or a missing / non-decimal amount returns "" (never rounds, truncates, or silently shows excess precision or zero).
 */
export function formatMoneyWithCode(amountText, currency) {
  if (typeof amountText !== 'string' || typeof currency !== 'string' || !ISO_CODE.test(currency)) return '';
  if (!Object.prototype.hasOwnProperty.call(CURRENCY_DECIMALS, currency)) return '';
  const match = /^(-?)(\d+)(\.(\d+))?$/.exec(amountText.trim());
  if (!match) return '';
  const [, sign, intPart, , fraction = ''] = match;
  const decimals = CURRENCY_DECIMALS[currency];
  const significant = fraction.replace(/0+$/, '');
  if (significant.length > decimals) return '';
  const digits = significant.padEnd(decimals, '0');
  const number = `${grouped(intPart)}${digits ? `.${digits}` : ''}`;
  const symbol = CURRENCY_SYMBOLS[currency];
  const glyph = symbol && symbol.trim() !== currency ? symbol : null; // 'AED ' is only the code again
  return glyph ? `${sign}${glyph}${number} ${currency}` : `${sign}${currency}\u00A0${number}`;
}
