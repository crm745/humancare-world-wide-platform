// City (and region) names in the person's language: "Mumbai" -> "मुंबई" in Hindi, "Munich, Bavaria, Germany" -> "München, Bayern, Deutschland" in German. DISPLAY ONLY.
// What a request stores and sends (the GeoNames id, the English city name, origin / destination text) never changes: these functions only make the text that is SHOWN.
//
// The names come from data/cityNames.json, generated once from GeoNames' language-tagged alternate names (scripts/generate-city-names.js; CC BY 4.0), the same way
// data/countryNames.json is generated from CLDR: no per-city translation is written by hand, and nothing is downloaded at run time. It has the cities of 100,000+ people
// and the first-level regions that GeoNames names in at least one of the app's languages. Anything else, and English, is shown exactly as stored.
import { countryLanguage, placeText } from './countryNames';
import { COUNTRY_NAME_BY_ISO } from '../data/countries';

let table = null;
// Loaded the first time a language other than English needs it: an English session never reads it.
const data = () => {
  if (!table) table = require('../data/cityNames.json'); // loaded on first use
  return table;
};

const own = (object, key) => (object && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);
// The key the table uses: lower case, accents removed, spaces collapsed ("  São   Paulo " -> "sao paulo").
export const cityKey = (text) => String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

// The column of a language in the table's rows, or -1 (English, or a language the table has no names for).
const column = (lang) => (lang === 'EN' ? -1 : data().languages.indexOf(lang));

// Country code from a country's English name ("India" -> "IN"), for a stored "City, Region, Country" text that does not carry the code.
let codeByName = null;
const countryCodeOf = (name) => {
  if (!codeByName) codeByName = Object.fromEntries(Object.entries(COUNTRY_NAME_BY_ISO).map(([iso, n]) => [cityKey(n), iso]));
  return own(codeByName, cityKey(name)) || '';
};

// The biggest city with this key in any country, for a name typed without a country ("delhi"). Built once, on first use.
let biggest = null;
const biggestCity = (key) => {
  if (!biggest) {
    biggest = {};
    for (const [cc, cities] of Object.entries(data().cities)) {
      for (const [k, row] of Object.entries(cities)) if (!biggest[k] || biggest[k].row[0] < row[0]) biggest[k] = { cc, row };
    }
  }
  return own(biggest, key);
};

// A city's name in `lang`, or '' when the table has none (then the caller shows the stored name). `countryCode` (ISO, "IN") picks the right city when two countries
// have one of the same name; without it the biggest city of that name is meant.
export function localCityName(name, { countryCode = '', lang = countryLanguage() } = {}) {
  if (!name || lang === 'EN') return '';
  const col = column(lang);
  if (col < 0) return '';
  const key = cityKey(name);
  const cc = String(countryCode || '').toUpperCase();
  const row = cc ? own(own(data().cities, cc), key) : (biggestCity(key) || {}).row;
  return (row && row[col + 1]) || '';
}

// A first-level region's name in `lang` ("Maharashtra" -> "महाराष्ट्र"), or ''. Regions are only looked up within a known country.
export function regionName(name, countryCode, lang = countryLanguage()) {
  if (!name || !countryCode || lang === 'EN') return '';
  const col = column(lang);
  if (col < 0) return '';
  const row = own(own(data().regions, String(countryCode).toUpperCase()), cityKey(name));
  return (row && row[col]) || '';
}

// What to SHOW for a stored place, in the person's language:
//   "Mumbai"                          -> "मुंबई"                      (a city on its own: the tracking banner, a card's route)
//   "Mumbai, Maharashtra, India"      -> "मुंबई, महाराष्ट्र, भारत"       (the label of a picked city)
//   "mumbai"                          -> "मुंबई"                      (typed by hand: matched without case or accents)
//   "Andheri West, Mumbai"            -> as stored                   (an address: its first part is not a city)
// Only the FIRST part is ever read as a city and, in a three-part label, the middle one as its region; the country is shown by countryNames.js placeText (as before).
// Anything not found stays exactly as stored (English is the fallback). `countryCode` helps when the text has no country ("Dubai" with "AE").
export function placeDisplay(place, { countryCode = '', lang = countryLanguage() } = {}) {
  const text = String(place == null ? '' : place);
  if (!text.trim() || lang === 'EN') return text;
  const parts = text.split(',');
  const cc = String(countryCode || '').toUpperCase() || (parts.length > 1 ? countryCodeOf(parts[parts.length - 1]) : '');
  const swap = (part, shown) => (shown ? part.replace(part.trim(), () => shown) : part);
  parts[0] = swap(parts[0], localCityName(parts[0], { countryCode: cc, lang }));
  if (parts.length === 3 && cc) parts[1] = swap(parts[1], regionName(parts[1], cc, lang));
  return placeText(parts.join(','), lang);
}
