import { getCountryCallingCode, isSupportedCountry, parsePhoneNumberFromString } from 'libphonenumber-js';

export function isValidName(value) {
  const v = (value || '').trim();
  return v.length >= 2 && /\p{L}/u.test(v);
}

// One of the two name fields (first name, last name): at least a letter, at most 50 characters,
// the same limits as the server.
export function isValidNamePart(value) {
  const v = (value || '').trim();
  return v.length >= 1 && v.length <= 50 && /\p{L}/u.test(v);
}

export function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((value || '').trim());
}

// Loose digit-range check kept only for legacy callers without a country selector.
export function isValidPhone(value) {
  const len = (value || '').replace(/\D/g, '').length;
  return len >= 7 && len <= 15;
}

export function isValidDateString(value) {
  const v = (value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v);
  return !Number.isNaN(d.getTime());
}

// Age is optional everywhere it's used, so empty is valid — only checked if filled in.
export function isValidAge(value) {
  if (!value) return true;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 130;
}

// Parse national or "+"-prefixed international input with libphonenumber-js without
// duplicating calling codes, respecting countryIso for shared calling codes (+1, +7).
export function parsePhoneInput(value, countryCode, countryIso) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (!digits) return null;

  if (raw.startsWith('+')) {
    return parsePhoneNumberFromString(`+${digits}`) || null;
  }

  const cc = String(countryCode || '').replace(/\D/g, '');
  const iso = typeof countryIso === 'string' ? countryIso.trim().toUpperCase() : '';
  if (iso && isSupportedCountry(iso) && (!cc || getCountryCallingCode(iso) === cc)) {
    const parsed = parsePhoneNumberFromString(raw, iso) || null;
    if (!parsed) return null;
    if ((parsed.countryCallingCode === '1' || parsed.countryCallingCode === '7') && parsed.country && parsed.country !== iso) {
      return null;
    }
    return parsed;
  }
  if (!cc) return null;
  return parsePhoneNumberFromString(`+${cc}${digits}`) || null;
}

// Account and request contact numbers: checked with libphonenumber's per-country rules.
export function isValidMobileNumber(value, countryCode, countryIso) {
  const parsed = parsePhoneInput(value, countryCode, countryIso);
  return Boolean(parsed && parsed.isValid());
}

// Canonical E.164 formatter ("+918123456789") for national or "+"-prefixed input; returns null when invalid.
export function formatContactE164(countryCode, value, countryIso) {
  const parsed = parsePhoneInput(value, countryCode, countryIso);
  return parsed && parsed.isValid() ? parsed.number : null;
}

// International spaced formatter ("+91 81234 56789") for endpoints storing formatInternational(); returns null when invalid.
export function formatContactInternational(countryCode, value, countryIso) {
  const parsed = parsePhoneInput(value, countryCode, countryIso);
  return parsed && parsed.isValid() ? parsed.formatInternational() : null;
}

export const PASSWORD_HINT = 'At least 8 characters, with a letter and a number.';

// The same check, as the dictionary key of the message (the screens show t(key); passwordProblem below keeps the English text).
export function passwordProblemKey(value) {
  const v = value || '';
  if (v.length < 8) return 'pwd_err_min';
  if (v.length > 72) return 'pwd_err_max';
  if (!/\p{L}/u.test(v) || !/\d/.test(v)) return 'pwd_err_mix';
  return null;
}

// Same rule as the backend's passwordProblem(): a message, or null when it's fine.
export function passwordProblem(value) {
  const v = value || '';
  if (v.length < 8) return 'Password must be at least 8 characters.';
  if (v.length > 72) return 'Password must be at most 72 characters.';
  if (!/\p{L}/u.test(v) || !/\d/.test(v)) return 'Password must include at least one letter and one number.';
  return null;
}
