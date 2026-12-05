/* global describe, test, expect, __dirname, beforeEach */
// Private Charter: the patient's existing country IS the Origin Country (one selector, labelled "Origin Country"); Destination Country is independent. Each city is searched within its own country. Pure rules and the source of the screens (no renderer in this project).
const fs = require('fs');
const path = require('path');
const { citySearchPath, searchCountryOf, searchCitiesCached, clearCitySearchCache, resolveCharterCities } = require('../citySearch');
const { locationProblems, locationProblem } = require('../locationRules');
const { toCityChoice, toManualCity, destCountryPickPatch, originCityResetPatch, buildPrivateCharterPayload } = require('../privateCharter');
const { pickRequestCountry } = require('../requestForm');
const { reviewView, NOT_SHOWN } = require('../reviewView');
const { validateAnswers, pickAnswers, draftKeysFor } = require('../draftSchema');
const { draftForService } = require('../requestForm');
const SERVICES = require('../../data/services.json');
const i18n = JSON.parse(fs.readFileSync(path.join(__dirname, '../../data/i18n.json'), 'utf8'));

const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n');
const t = (key) => (i18n.EN && i18n.EN[key]) || key;

const DELHI = { geonameId: 1273294, name: 'Delhi', label: 'Delhi, Delhi, India', countryCode: 'IN' };
const DEYANG = { geonameId: 1811103, name: 'Deyang', label: 'Deyang, Sichuan, China', countryCode: 'CN' };

describe('city search with a country', () => {
  beforeEach(() => clearCitySearchCache());

  test('the path has no country unless one is given (every other service is unchanged), and a valid one is upper-cased', () => {
    expect(citySearchPath('pune')).toBe('/geo/cities?q=pune&limit=10');
    expect(citySearchPath('pune', '')).toBe('/geo/cities?q=pune&limit=10');
    expect(citySearchPath('pune', 'in')).toBe('/geo/cities?q=pune&limit=10&country=IN');
    expect(searchCountryOf('IND')).toBe('');
    expect(searchCountryOf(undefined)).toBe('');
  });

  test('the same letters in two countries are two searches, each remembered on its own', async () => {
    const seen = [];
    const fetcher = async (p) => { seen.push(p); return { cities: [{ geonameId: p.includes('CN') ? 1 : 2, name: 'San', label: 'San', countryCode: 'XX' }] }; };
    await searchCitiesCached(fetcher, 'san', { country: 'CN' });
    await searchCitiesCached(fetcher, 'san', { country: 'IN' });
    await searchCitiesCached(fetcher, 'san', { country: 'CN' }); // from memory
    await searchCitiesCached(fetcher, 'san');
    expect(seen).toEqual([
      '/geo/cities?q=san&limit=10&country=CN', '/geo/cities?q=san&limit=10&country=IN', '/geo/cities?q=san&limit=10',
    ]);
  });

  test('a typed city is matched within ITS OWN country, each searched on the server for that country', async () => {
    const seen = [];
    const fetcher = async (p) => {
      seen.push(p);
      return { cities: p.includes('country=CN') ? [DEYANG] : [DELHI] };
    };
    const patch = await resolveCharterCities(fetcher, {
      location: 'Delhi', originCity: null, dest: 'Deyang', destCity: null, destCountryIso: 'CN', countryIso: 'IN',
    }, toCityChoice);
    expect(patch).toEqual({ originCity: toCityChoice(DELHI), destCity: toCityChoice(DEYANG) });
    expect(seen.some((p) => p.includes('country=IN'))).toBe(true);
    expect(seen.some((p) => p.includes('country=CN'))).toBe(true);
  });

  test('an older draft (no Destination Country) is matched as before: the origin in the origin country, the destination anywhere', async () => {
    const seen = [];
    const fetcher = async (p) => { seen.push(p); return { cities: [DELHI] }; };
    await resolveCharterCities(fetcher, { location: 'Delhi', originCity: null, countryIso: 'IN', dest: 'Delhi', destCity: null }, toCityChoice);
    expect(seen.filter((p) => p.includes('country=')).every((p) => p.includes('country=IN'))).toBe(true); // origin only
    expect(seen.length).toBe(2);
  });
});

describe('Private Charter location rules: Origin City vs the country, Destination City vs Destination Country', () => {
  const draft = (over = {}) => ({ countryIso: 'IN', destCountryIso: 'CN', originCity: DELHI, location: DELHI.label, destCity: DEYANG, dest: DEYANG.label, ...over });

  test('origin in India and destination in China: no problem', () => {
    expect(locationProblems(draft(), true)).toEqual({ location: null, dest: null });
  });
  test('the Origin City is validated against the existing country', () => {
    expect(locationProblems(draft({ countryIso: 'CN' }), true)).toEqual({ location: 'wrong_country', dest: null });
  });
  test('the Destination City is validated independently against the Destination Country', () => {
    expect(locationProblems(draft({ destCountryIso: 'IN' }), true)).toEqual({ location: null, dest: 'wrong_country' });
  });
  test('changing one country never makes the other city wrong', () => {
    expect(locationProblems(draft({ destCountryIso: 'US' }), true).location).toBeNull();
    expect(locationProblems(draft({ countryIso: 'US' }), true).dest).toBeNull();
  });
  test('typed text with no verified city still needs a pick (or "Use ..."), per side', () => {
    expect(locationProblems(draft({ destCity: null }), true).dest).toBe('pick_city');
    expect(locationProblem({ text: '', city: null, structured: true })).toBe('required');
  });
  test('a typed (manual) city carries the country of its own side and is never a GeoNames city', () => {
    const manual = toManualCity('Smallville', 'IN');
    expect(manual).toMatchObject({ manual: true, countryCode: 'IN', name: 'Smallville' });
    expect(manual).not.toHaveProperty('geonameId');
    expect(locationProblems(draft({ originCity: manual }), true).location).toBeNull();
    expect(locationProblems(draft({ originCity: manual, countryIso: 'CN' }), true).location).toBe('wrong_country');
  });
  test('a draft from before Destination Country existed keeps the earlier rules', () => {
    const old = { countryIso: 'IN', originCity: DELHI, destCity: DEYANG, location: DELHI.label, dest: DEYANG.label };
    expect(locationProblems(old, true)).toEqual({ location: null, dest: null });
    expect(locationProblems({ ...old, countryIso: 'CN' }, true).location).toBe('wrong_country');
  });
  test('other services are judged exactly as before (destination never compared with a country)', () => {
    expect(locationProblems({ countryIso: 'IN', originCity: DELHI, destCity: DEYANG, destCountryIso: 'US', location: 'x', dest: 'y' }, false)).toEqual({ location: null, dest: null });
  });
});

describe('the payload: the existing country is the origin country', () => {
  const base = { service: 'privatecharter', name: 'Maria Fernandez', age: '61', gender: 'Female', cc: '+971', phone: '501234567', country: 'India', countryIso: 'IN', originCity: DELHI, destCity: DEYANG, destCountryIso: 'CN', date: '2099-01-01', travelType: 'patient_transfer', criticalLevel: ['icu'], oxygenRequired: false };
  test('country is sent as the origin country; there is no originCountry; destinationCountry is sent', () => {
    const p = buildPrivateCharterPayload(base);
    expect(p).toMatchObject({ country: 'IN', destinationCountry: 'CN', origin: { geonameId: 1273294 }, destination: { geonameId: 1811103 } });
    expect(p).not.toHaveProperty('originCountry');
  });
  test('typed cities are sent with the country of their own field', () => {
    const p = buildPrivateCharterPayload({ ...base, originCity: toManualCity('Smallville', 'IN'), destCity: toManualCity('Karachi', 'PK'), destCountryIso: 'PK' });
    expect(p.origin).toEqual({ name: 'Smallville', countryCode: 'IN' });
    expect(p.destination).toEqual({ name: 'Karachi', countryCode: 'PK' });
  });
  test('an older draft without a Destination Country sends no destinationCountry (earlier format)', () => {
    const p = buildPrivateCharterPayload({ ...base, destCountryIso: '', destCity: toManualCity('Karachi', null) });
    expect(p).not.toHaveProperty('destinationCountry');
  });
  test('an older draft whose destination city was picked supplies its country', () => {
    expect(buildPrivateCharterPayload({ ...base, destCountryIso: '' }).destinationCountry).toBe('CN');
  });
});

describe('the review screen', () => {
  const svc = { key: 'privatecharter', title: 'Private Charter Air Ambulance Service' };
  const base = {
    service: 'privatecharter', name: 'Ananya Sharma', age: '34', gender: 'Female', cc: '+91', phone: '9876543210', country: 'India', countryIso: 'IN',
    location: DELHI.label, originCity: DELHI, dest: DEYANG.label, destCity: DEYANG, destCountryIso: 'CN', date: '2099-01-01', travelType: 'patient_transfer',
    criticalLevel: ['icu'], oxygenRequired: false,
  };
  const rows = (v) => Object.fromEntries(v.trip.rows.map((r) => [r.key, r.value]));

  test('shows Origin Country and Destination Country as separate rows, with no second patient Country row', () => {
    const v = reviewView(base, svc, t);
    expect(rows(v)).toMatchObject({ originCountry: 'India', destinationCountry: 'China' });
    expect(v.patient.fields.map((f) => f.key)).not.toContain('country');
  });
  test('an older draft shows the destination country of its picked city', () => {
    const { destCountryIso, ...old } = base;
    expect(rows(reviewView(old, svc, t))).toMatchObject({ originCountry: 'India', destinationCountry: 'China' });
  });
  test('other services keep their patient Country row and show no origin / destination country rows for it', () => {
    const v = reviewView({ ...base, service: 'commercialair_stretcher' }, { key: 'commercialair_stretcher', title: 'Commercial Airline' }, t);
    expect(Object.keys(rows(v))).not.toContain('originCountry');
    expect(v.patient.fields.map((f) => f.key)).toContain('country');
  });
  test('the ISO answer is bookkeeping, not an extra review field', () => {
    expect(NOT_SHOWN).toContain('destCountryIso');
    expect(NOT_SHOWN).not.toContain('originCountryIso');
  });
});

describe('saved drafts', () => {
  test('only Destination Country is kept; the obsolete originCountryIso is gone from the schema', () => {
    expect(draftKeysFor('privatecharter')).toContain('destCountryIso');
    expect(draftKeysFor('privatecharter')).not.toContain('originCountryIso');
    expect(draftKeysFor('mortal')).not.toContain('destCountryIso');
    expect(pickAnswers('privatecharter', { originCountryIso: 'IN', destCountryIso: 'CN' })).toEqual({ destCountryIso: 'CN' });
  });
  test('an old draft without it still restores; one that held the short-lived originCountryIso has it stripped', () => {
    expect(validateAnswers('privatecharter', { name: 'A' }, { destCountryIso: '' }).ok).toBe(true);
    const restored = validateAnswers('privatecharter', { countryIso: 'AE', originCountryIso: 'IN', destCountryIso: 'CN' }, {});
    expect(restored.ok).toBe(true);
    expect(restored.values).toMatchObject({ countryIso: 'AE', destCountryIso: 'CN' });
    expect(restored.values).not.toHaveProperty('originCountryIso');
  });
});

describe('choosing a country', () => {
  const draft = { country: 'India', countryIso: 'IN', cc: '+91', phoneCountry: 'IN', originCity: DELHI, location: DELHI.label, destCountryIso: 'CN', destCity: DEYANG, dest: DEYANG.label };

  test('changing the origin country clears only the Origin City and its text', () => {
    expect(originCityResetPatch(draft, 'AE')).toEqual({ originCity: null, location: '' });
  });
  test('the origin country patch keeps the patient country and phone code correct', () => {
    const patch = { ...pickRequestCountry(draft, 'AE'), ...originCityResetPatch(draft, 'AE') };
    expect(patch).toMatchObject({ countryIso: 'AE', country: 'United Arab Emirates', originCity: null, location: '' });
    expect(patch).not.toHaveProperty('destCity');
    expect(patch).not.toHaveProperty('dest');
    expect(patch).not.toHaveProperty('destCountryIso');
    expect(patch.cc).toBe('+971');
    expect(patch.phoneCountry).toBe('AE');
  });
  test('picking the same origin country, or the first one, clears nothing', () => {
    expect(originCityResetPatch(draft, 'IN')).toEqual({});
    expect(originCityResetPatch({ countryIso: '', location: 'Pune' }, 'IN')).toEqual({});
  });
  test('changing the Destination Country clears only the Destination City and its text', () => {
    expect(destCountryPickPatch(draft, 'US')).toEqual({ destCountryIso: 'US', destCity: null, dest: '' });
  });
  test('the Destination Country patch never touches the patient country, phone code or origin', () => {
    for (const key of Object.keys(destCountryPickPatch(draft, 'US'))) expect(['country', 'countryIso', 'cc', 'phoneCountry', 'ccEdited', 'originCity', 'location']).not.toContain(key);
  });
  test('choosing the same Destination Country again changes nothing; the first choice keeps typed text', () => {
    expect(destCountryPickPatch(draft, 'CN')).toBeNull();
    expect(destCountryPickPatch({ dest: 'Lyon', destCountryIso: '' }, 'FR')).toEqual({ destCountryIso: 'FR' });
  });
});

describe('the screens', () => {
  const step1 = read('app/request/step1.js');
  const trip = read('components/request/CharterTripFields.js');

  test('Private Charter has exactly one Origin Country selector: the existing Country field, relabelled', () => {
    expect(step1).toContain("const countryLabel = t(ground || charter ? 'field_origin_country' : 'field_country');");
    expect(step1).toContain("setPicking('country')");
    expect(step1).toContain('pickRequestCountry(draft, code)');
    expect(step1).toContain('originCityResetPatch(draft, code)');
    expect(step1).not.toContain('originCountryIso');
    expect(trip).not.toContain("t('field_origin_country')"); // no second origin selector
    expect(trip).not.toContain('originCountryIso');
    expect((trip.match(/<CountryRow/g) || []).length).toBe(1); // the Destination Country only
    expect(step1).toContain("['destCountry', !d.destCountryIso]");
  });
  test('Step 1 shows the trip fields for Private Charter only; other services keep their fields', () => {
    expect(step1).toContain('{charter ? <CharterTripFields');
    expect(step1).toContain('{!charter && (<>');
    expect(step1).toContain("t(ground || charter ? 'field_origin_country' : 'field_country')"); // never "Country" -> other labels
  });
  test('the trip fields never write the patient country or phone code', () => {
    expect(trip).not.toMatch(/pickRequestCountry|pickRequestPhoneCountry|phoneCountry|\bcc:/);
    expect(trip).not.toMatch(/updateDraft\(\{[^}]*\bcountry:/);
    expect(trip).toContain('destCountryPickPatch(draft, code)');
  });
  test('each city field searches its own country: origin the existing country, destination its own', () => {
    expect(trip).toContain('searchCountry={origin}');
    expect(trip).toContain('const origin = draft.countryIso;');
    expect(trip).toContain('searchCountry={dest}');
    expect(trip).toContain("needsCountryHint={origin ? '' : t('city_select_country_first')}");
    expect(trip).toContain("needsCountryHint={dest ? '' : t('city_select_country_first')}");
    expect(trip).toContain('toManualCity(text, origin)');
    expect(trip).toContain('toManualCity(text, dest)');
  });
  test('the labels exist in all six languages, and "Country" stays "Country" for other services', () => {
    for (const lang of ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']) {
      for (const key of ['field_origin_country', 'field_destination_country', 'field_country', 'city_select_country_first']) {
        expect(typeof i18n[lang][key]).toBe('string');
        expect(i18n[lang][key].length).toBeGreaterThan(0);
      }
      expect(i18n[lang].field_country).not.toBe(i18n[lang].field_origin_country);
    }
    expect(SERVICES.privatecharter).toBeDefined();
  });
});

describe('swapping the service in and out of Private Charter (requestForm.js draftForService)', () => {
  const EMPTY = { service: 'air', destCountryIso: '', destCountry: '', countryIso: '', name: '' };
  const swap = (previous, service) => draftForService({ ...EMPTY, ...previous, changingService: true }, service, EMPTY);
  const charterDraft = { service: 'privatecharter', name: 'Asha', countryIso: 'AE', destCountryIso: 'CN' };

  test.each(['ground', 'medvalue', 'marine'])('Private Charter -> %s: its Destination Country is cleared, the patient and country are kept', (service) => {
    expect(swap(charterDraft, service)).toMatchObject({ service, name: 'Asha', countryIso: 'AE', destCountryIso: '', destCountry: '' });
  });
  test.each(['commercialair', 'mortal', 'tele', 'homecare', 'corporate', 'air'])('Private Charter -> %s: no destination country is carried', (service) => {
    expect(swap(charterDraft, service)).toMatchObject({ destCountryIso: '', destCountry: '' });
  });
  test.each(['ground', 'medvalue', 'marine'])('%s -> Private Charter: it does not inherit the destination country of the other service', (service) => {
    expect(swap({ service, countryIso: 'AE', destCountry: 'China', destCountryIso: 'CN' }, 'privatecharter')).toMatchObject({ service: 'privatecharter', destCountry: '', destCountryIso: '' });
  });
  test('services that share the destination country keep it between each other', () => {
    for (const [from, to] of [['ground', 'medvalue'], ['ground', 'marine'], ['medvalue', 'marine'], ['marine', 'ground'], ['medvalue', 'ground']]) {
      expect(swap({ service: from, destCountry: 'China', destCountryIso: 'CN' }, to)).toMatchObject({ service: to, destCountry: 'China', destCountryIso: 'CN' });
    }
  });
});
