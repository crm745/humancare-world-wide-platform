// A file's size as the person reads it: "42 KB", "1.4 MB" (German "1,4 MB", Hindi "42 केबी", Arabic "42 ك.ب"). The numbers are the same in every language (KB below one megabyte,
// never less than 1 KB; MB with one decimal); only the unit and the decimal mark follow the language. Pure: the language is the one the app shows (set with the language,
// lib/countryNames.js), or the one passed in. Nothing for a size that is unknown, zero or not a number.
import I18N from '../data/i18n.json';
import { translate } from './translate';
import { countryLanguage } from './countryNames';

const MB = 1024 * 1024;
const DECIMAL_COMMA = new Set(['DE']);

export function formatFileSizeText(bytes, lang = countryLanguage()) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const big = bytes >= MB;
  let n = big ? (bytes / MB).toFixed(1) : String(Math.max(1, Math.round(bytes / 1024)));
  if (DECIMAL_COMMA.has(lang)) n = n.replace('.', ',');
  return translate(I18N, lang, big ? 'size_mb' : 'size_kb', { n });
}
