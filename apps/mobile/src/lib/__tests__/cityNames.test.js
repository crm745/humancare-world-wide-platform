/* global describe, test, expect, afterEach, __dirname */
// City names in the person's language (lib/cityNames.js, data/cityNames.json generated from GeoNames by scripts/generate-city-names.js): DISPLAY ONLY. The stored
// request, the GeoNames id and what is sent never change. All six languages, the screens that show a city, switching language, search, and the fallback to the
// stored English name. Made-up requests only (no real patient data).
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const TABLE = require('../../data/cityNames.json');
const { translate } = require('../translate');
const { setCountryLanguage } = require('../countryNames');
const { cityKey, localCityName, placeDisplay, regionName } = require('../cityNames');
const { toListItem } = require('../requestShape');
const { activeCardView, matchesTrackingQuery, trackingCardView } = require('../activeRequests');
const { cardView } = require('../myRequestsView');
const { buildTrackingDetails } = require('../trackingDetailsView');
const { detailsView } = require('../requestDetailsView');
const { routeEnds } = require('../tracking/privateCharterTrackingView');
const { cityRef, toCityChoice } = require('../privateCharter');

const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const tOf = (lang) => (key, values) => translate(I18N, lang, key, values);
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8');

// What GeoNames names Mumbai and Delhi in each language (the generated table; English shows the stored name).
const MUMBAI = { EN: 'Mumbai', HI: 'मुंबई', AR: 'مومباي', DE: 'Mumbai', JA: 'ムンバイ', 'ZH-CN': '孟买' };
const DELHI = { EN: 'Delhi', HI: 'दिल्ली', AR: 'دلهي', DE: 'Delhi', JA: 'デリー', 'ZH-CN': '德里' };

const charter = (extra = {}) => ({
  id: 7, referenceNumber: 'REQ-1001', serviceType: 'Private Charter Air Ambulance Service', serviceKey: 'privatecharter', status: 'submitted', reviewStatus: null,
  origin: 'Mumbai, Maharashtra, India', destination: 'Delhi, Delhi, India', originCityName: 'Mumbai', destinationCityName: 'Delhi', originCountryCode: 'IN', destinationCountryCode: 'IN',
  createdAt: '2026-12-08T09:00:00.000Z', updatedAt: '2026-12-08T09:00:00.000Z', case: null, ...extra,
});
// Another service: the cities as the patient typed them, lower case, with no city fields.
const typed = (extra = {}) => charter({ serviceType: 'Commercial Airlines', serviceKey: 'commercialair', origin: 'mumbai', destination: 'delhi', originCityName: null, destinationCityName: null, originCountryCode: null, destinationCountryCode: null, ...extra });

afterEach(() => setCountryLanguage('EN'));

describe('the generated table', () => {
  test('comes from GeoNames, has the five other languages in a fixed order, and no hand-written names in the code', () => {
    expect(TABLE.source).toMatch(/GeoNames.*CC BY 4\.0/);
    expect(TABLE.languages).toEqual(['HI', 'AR', 'DE', 'JA', 'ZH-CN']);
    expect(Object.keys(TABLE.cities.IN).length).toBeGreaterThan(50);
    const lib = read('lib', 'cityNames.js');
    const code = lib.replace(/\/\/.*$/gm, ''); // the comments show examples; the code itself has no city name in any script
    expect(code).not.toMatch(/[ऀ-ॿ؀-ۿ぀-ヿ一-鿿]/);
    expect(read('..', 'scripts', 'generate-city-names.js')).toContain('alternateNamesV2');
  });
});

describe('a city in each of the six languages', () => {
  test.each(LANGS)('%s: Mumbai and Delhi', (lang) => {
    expect(placeDisplay('Mumbai', { countryCode: 'IN', lang })).toBe(MUMBAI[lang]);
    expect(placeDisplay('Delhi', { countryCode: 'IN', lang })).toBe(DELHI[lang]);
  });
  test('German has its own name where it differs (München, Köln); otherwise the English name', () => {
    expect(placeDisplay('Munich', { countryCode: 'DE', lang: 'DE' })).toBe('München');
    expect(placeDisplay('Cologne', { countryCode: 'DE', lang: 'DE' })).toBe('Köln');
    expect(placeDisplay('Mumbai', { countryCode: 'IN', lang: 'DE' })).toBe('Mumbai');
  });
  test('a full label: the city, its region and the country', () => {
    expect(placeDisplay('Mumbai, Maharashtra, India', { lang: 'HI' })).toBe('मुंबई, महाराष्ट्र, भारत');
    expect(placeDisplay('Mumbai, Maharashtra, India', { lang: 'EN' })).toBe('Mumbai, Maharashtra, India');
    expect(regionName('Maharashtra', 'IN', 'JA')).toBe('マハーラーシュトラ州');
  });
  test('typed by hand: case, accents and extra spaces do not matter', () => {
    for (const text of ['mumbai', 'MUMBAI', '  Mumbai ']) expect(placeDisplay(text, { lang: 'HI' }).trim()).toBe('मुंबई');
    expect(cityKey('  São   Paulo ')).toBe('sao paulo');
  });
});

describe('the fallback: anything not known is shown exactly as stored', () => {
  test('English, an address, a small place, an empty value', () => {
    expect(placeDisplay('mumbai', { lang: 'EN' })).toBe('mumbai');
    for (const text of ['Andheri West, Mumbai', 'Nahur West', 'near India Gate', 'Somewhere Small']) expect(placeDisplay(text, { lang: 'HI' })).toBe(text);
    for (const empty of ['', null, undefined]) expect(placeDisplay(empty, { lang: 'HI' })).toBe(empty == null ? '' : empty);
    expect(localCityName('Nowhereville', { lang: 'HI' })).toBe('');
  });
  test('the country code picks the country: no Delhi of 100,000+ people in the US, so nothing is translated there', () => {
    expect(localCityName('Delhi', { lang: 'HI' })).toBe('दिल्ली');
    expect(localCityName('Delhi', { countryCode: 'US', lang: 'HI' })).toBe('');
  });
});

describe('the screens that show a city', () => {
  test('Tracking Details (the banner)', () => {
    setCountryLanguage('HI');
    const d = buildTrackingDetails(charter(), tOf('HI'));
    expect([d.from, d.to]).toEqual(['मुंबई', 'दिल्ली']);
  });
  test('the Tracking tab card and the Home card', () => {
    setCountryLanguage('HI');
    const item = toListItem(typed());
    expect(activeCardView(item, tOf('HI')).route).toEqual({ from: 'मुंबई', to: 'दिल्ली' });
    expect(trackingCardView(item, tOf('HI')).route).toEqual({ from: 'मुंबई', to: 'दिल्ली' });
  });
  test('My Requests (the route and the screen-reader label)', () => {
    setCountryLanguage('AR');
    const v = cardView(toListItem(charter()), tOf('AR'));
    expect(v.route).toEqual({ from: 'مومباي', to: 'دلهي' });
    expect(v.label).toContain('مومباي');
  });
  test('Private Charter tracking (origin and destination, with their country codes)', () => {
    setCountryLanguage('JA');
    const model = { origin: { city: 'Mumbai', countryCode: 'IN' }, destination: { city: 'Delhi', countryCode: 'IN' } };
    expect(routeEnds(model)).toEqual({ origin: 'ムンバイ', destination: 'デリー' });
    expect(routeEnds({})).toEqual({ origin: null, destination: null });
  });
  test('Request Details (From / To)', () => {
    setCountryLanguage('ZH-CN');
    const view = detailsView(charter(), tOf('ZH-CN'));
    expect(view.trip.from.startsWith('孟买')).toBe(true);
    expect(view.trip.to.startsWith('德里')).toBe(true);
  });
  test('the city search list and the corporate case screen show the label in the language; the input keeps the picked English label', () => {
    const field = read('components', 'request', 'CityField.js');
    expect(field).toContain('{placeDisplay(result.label, { countryCode: result.countryCode })}</Text>');
    expect(field).toContain('onPress={() => pick(result)}');
    expect(field).toContain('shown.current = normaliseCityText(choice.label);');
    expect(read('app', 'tracking.js')).toContain("label={t('lbl_from')} value={placeDisplay(item.origin)}");
  });
});

describe('switching language changes the names at once (the language is set before the screens draw again)', () => {
  test('HI, then AR, then EN', () => {
    const request = charter();
    for (const lang of ['HI', 'AR', 'JA', 'EN']) {
      setCountryLanguage(lang);
      expect(buildTrackingDetails(request, tOf(lang)).from).toBe(MUMBAI[lang]);
    }
  });
});

describe('nothing that is stored or sent changes', () => {
  test('the request is the same object, with the same English names, after every screen has read it', () => {
    setCountryLanguage('HI');
    const request = charter();
    const before = JSON.stringify(request);
    buildTrackingDetails(request, tOf('HI'));
    activeCardView(toListItem(request), tOf('HI'));
    cardView(toListItem(request), tOf('HI'));
    detailsView(request, tOf('HI'));
    expect(JSON.stringify(request)).toBe(before);
    expect(toListItem(request).origin).toBe('Mumbai, Maharashtra, India');
  });
  test('a picked city is sent as its GeoNames id only, whatever the language', () => {
    setCountryLanguage('HI');
    const picked = toCityChoice({ geonameId: 1275339, name: 'Mumbai', label: 'Mumbai, Maharashtra, India', countryCode: 'IN' });
    expect(cityRef(picked)).toEqual({ geonameId: 1275339 });
    expect(picked.label).toBe('Mumbai, Maharashtra, India');
  });
});

describe('search still finds the request', () => {
  test('by the English name as stored, and by the name shown', () => {
    setCountryLanguage('HI');
    const item = toListItem(typed());
    expect(matchesTrackingQuery(item, 'mumbai', tOf('HI'))).toBe(true);
    expect(matchesTrackingQuery(item, 'मुंबई', tOf('HI'))).toBe(true);
    expect(matchesTrackingQuery(item, 'दिल्ली', tOf('HI'))).toBe(true);
  });
});
