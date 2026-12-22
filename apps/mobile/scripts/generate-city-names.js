/* global __dirname */
// Generates src/data/cityNames.json: the names of cities (and of the regions they are in) in the app's other languages, taken from GeoNames' language-tagged
// alternate names. Run once, offline, by a developer (like data/countryNames.json, which is generated from CLDR): the app never downloads anything for it, and
// nothing here touches the backend, the database or what a request stores and sends. The names are DISPLAY ONLY (lib/cityNames.js).
//
//   node scripts/generate-city-names.js --all <allCountries.txt> --admin1 <admin1CodesASCII.txt> --alt <alternateNamesV2.txt> [--min-population 15000]
//
// Files: https://download.geonames.org/export/dump/ (allCountries.zip, admin1CodesASCII.txt, alternateNamesV2.zip), Creative Commons Attribution 4.0. Download
// them into a folder outside the repository. A city is kept when it is a populated place (feature class P, not historical, abandoned or a part of a city)
// with at least --min-population people AND GeoNames has a name for it in at least one of the app's languages that differs from its English name.
//
// Output: { cities: { <country code>: { <plain English name>: [population, HI, AR, DE, JA, ZH-CN] } }, regions: { <country code>: { <plain name>: [HI, AR, DE, JA, ZH-CN] } } }
// "plain" = lower case, accents removed, spaces collapsed (the same key lib/cityNames.js looks up). '' where GeoNames has no name in that language.
// A city's English other names ("Bombay", "Calcutta") are keys too, so a request typed with an older name is found. Where two places in one country share a
// key, the bigger one wins.
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const LANGS = ['HI', 'AR', 'DE', 'JA', 'ZH-CN'];
// GeoNames language codes per app language, best first. ZH-CN is Simplified Chinese: the zh-CN / zh-Hans names first, then plain zh.
const GEONAMES_LANG = { hi: ['HI', 0], ar: ['AR', 0], de: ['DE', 0], ja: ['JA', 0], 'zh-CN': ['ZH-CN', 0], 'zh-Hans': ['ZH-CN', 1], zh: ['ZH-CN', 2] };
const EXCLUDED_CODES = new Set(['PPLX', 'PPLH', 'PPLCH', 'PPLQ', 'PPLW']);

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, '')] = argv[i + 1];
  return out;
}
const plain = (text) => String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const lines = (file) => readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });

async function main() {
  const a = args(process.argv.slice(2));
  if (!a.all || !a.admin1 || !a.alt) {
    console.error('Usage: node scripts/generate-city-names.js --all <allCountries.txt> --admin1 <admin1CodesASCII.txt> --alt <alternateNamesV2.txt> [--min-population 15000]');
    process.exit(2);
  }
  const minPopulation = Number(a['min-population'] || 15000);

  // 1. The cities: geonameId -> { name, cc, population }
  const places = new Map();
  for await (const line of lines(a.all)) {
    const f = line.split('\t');
    if (f[6] !== 'P' || EXCLUDED_CODES.has(f[7])) continue;
    const population = Number(f[14]) || 0;
    if (population < minPopulation) continue;
    places.set(Number(f[0]), { kind: 'city', name: f[1], ascii: f[2], cc: f[8], population, names: {}, english: new Set(), englishPreferred: '' });
  }
  // 2. The regions (first-level divisions): their geonameIds are in admin1CodesASCII.txt ("IN.16 <tab> Maharashtra <tab> Maharashtra <tab> 1264418").
  for await (const line of lines(a.admin1)) {
    const f = line.split('\t');
    if (f.length < 4) continue;
    places.set(Number(f[3]), { kind: 'region', name: f[1], ascii: f[2], cc: f[0].split('.')[0], population: 0, names: {}, english: new Set(), englishPreferred: '' });
  }
  // 3. Their names in the app's languages. Colloquial and historical names, and names that ENDED ("Bombay", until 1995), are left out; a name in use since a date
  // ("Mumbai", from 1995) is kept. A preferred name beats any other; between equals the newest entry wins (GeoNames adds a corrected spelling as a new entry:
  // Mumbai has बम्बई, मुम्बई and, newest, मुंबई).
  for await (const line of lines(a.alt)) {
    const f = line.split('\t');
    const place = places.get(Number(f[1]));
    if (!place) continue;
    const [isPreferred, isShort, isColloquial, isHistoric, to] = [f[4], f[5], f[6], f[7], f[9]];
    if (isColloquial === '1' || isHistoric === '1' || to) continue;
    const name = (f[3] || '').trim();
    if (!name || name.length > 80) continue;
    if (f[2] === 'en') {
      if (isShort !== '1') place.english.add(name);
      if (isPreferred === '1' && isShort !== '1') place.englishPreferred = name;
      continue;
    }
    const target = GEONAMES_LANG[f[2]];
    if (!target) continue;
    const [lang, rank] = target;
    const score = rank * 10 + (isPreferred === '1' ? 0 : 2) + (isShort === '1' ? 1 : 0); // lower is better
    const id = Number(f[0]);
    const current = place.names[lang];
    if (!current || score < current.score || (score === current.score && id > current.id)) place.names[lang] = { name, score, id };
  }

  // 4. The table. A name is kept only where it differs from the English one (German München for Munich, Köln for Cologne; the other languages are another script).
  // A region name that only wraps the English one ("Bundesstaat Maharashtra") is left out: in an address line it reads wrong.
  const cities = {};
  const regions = {};
  let cityCount = 0;
  let regionCount = 0;
  for (const place of places.values()) {
    const english = plain(place.englishPreferred || place.name);
    const row = LANGS.map((lang) => {
      const n = place.names[lang] ? place.names[lang].name : '';
      if (!n || plain(n) === english) return '';
      if (place.kind === 'region' && plain(n).includes(plain(place.name))) return '';
      return n;
    });
    if (!row.some(Boolean)) continue;
    const keys = new Set([plain(place.name), plain(place.ascii), ...[...place.english].map(plain)].filter(Boolean));
    const table = place.kind === 'city' ? cities : regions;
    table[place.cc] = table[place.cc] || {};
    for (const key of keys) {
      const existing = table[place.cc][key];
      if (place.kind === 'city') {
        if (existing && existing[0] >= place.population) continue;
        table[place.cc][key] = [place.population, ...row];
      } else if (!existing) {
        table[place.cc][key] = row;
      }
    }
    if (place.kind === 'city') cityCount += 1; else regionCount += 1;
  }
  const sortKeys = (object) => Object.fromEntries(Object.keys(object).sort().map((k) => [k, typeof object[k] === 'object' && !Array.isArray(object[k]) ? sortKeys(object[k]) : object[k]]));
  const out = {
    source: 'GeoNames (https://www.geonames.org), CC BY 4.0: alternateNamesV2, filtered (populated places with at least ' + minPopulation + ' people, and first-level regions)',
    languages: LANGS,
    minPopulation,
    cities: sortKeys(cities),
    regions: sortKeys(regions),
  };
  const file = path.join(__dirname, '..', 'src', 'data', 'cityNames.json');
  fs.writeFileSync(file, JSON.stringify(out));
  console.log(`${cityCount} cities and ${regionCount} regions with a name in at least one language; ${(fs.statSync(file).size / 1024).toFixed(0)} KB written to ${path.relative(process.cwd(), file)}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
