/* global describe, test, expect, __dirname */
// Destination Country (Origin Country / Destination Location): three services only (Ground Ambulance, Medical Value Travel, Marine). In those forms the existing Country is called Origin Country,
// a required Destination Country sits immediately above the destination place (now "Destination Location"), and both place inputs say "City". Every other service (Private Charter, Commercial
// Airline, Mortal Remains, Teleconsultation, Home Healthcare, Corporate Medical Solutions, Hospitalization, the older Air key) keeps its labels, fields, placeholders, drafts and payloads.
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const { translate } = require('../translate');
const { LANGUAGE_REGISTRY, isSupportedLanguage } = require('../../data/languages');
const D = require('../destinationCountry');
const { draftForService } = require('../requestForm');
const { draftKeysFor, pickAnswers, validateAnswers, FIELD_VALIDATORS } = require('../draftSchema');
const { reviewView, fieldsFor } = require('../reviewView');
const { detailsView } = require('../requestDetailsView');
const { FIELD_LABEL_KEYS } = require('../serverErrors');
const { buildMvtPayload, mvtStep1Problems } = require('../medicalValueTravel');
const { buildMarinePayload, marineStep1Problems } = require('../marineMedicalSafety');
const { buildTelePayload } = require('../teleConsultation');
const { buildHomePayload } = require('../homeHealthcare');
const { buildMortalPayload } = require('../mortalRemains');
const { buildCorporatePayload } = require('../corporateMedical');
const { buildPrivateCharterPayload } = require('../privateCharter');

const SRC = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
const t = (lang = 'EN') => (key, values) => translate(I18N, lang, key, values);
const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']; // SDK 58's six languages (Marathi, Gujarati and Telugu were retired)
const THREE = ['ground', 'medvalue', 'marine'];
const EXCLUDED = ['privatecharter', 'commercialair', 'commercialair_stretcher', 'commercialair_wheelchair', 'mortal', 'tele', 'homecare', 'corporate', 'hospital', 'air'];

const PUNE = { geonameId: 1, name: 'Pune', label: 'Pune, Maharashtra, India', countryCode: 'IN', timezone: 'Asia/Kolkata' };
const DUBAI = { geonameId: 3, name: 'Dubai', label: 'Dubai, Dubai, United Arab Emirates', countryCode: 'AE', timezone: 'Asia/Dubai' };
const person = { patientRelationship: 'Self', name: 'Asha Nair', age: '61', gender: 'Female', country: 'India', countryIso: 'IN', cc: '+91', phone: '9876543210', phoneCountry: 'IN' };
const DEST = { destCountry: 'United Arab Emirates', destCountryIso: 'AE' };
const MVT = { ...person, ...DEST, service: 'medvalue', treatmentScope: 'international', location: PUNE.label, originCity: PUNE, dest: DUBAI.label, destCity: DUBAI, date: '', specialty: 'Oncology', otherSpecialty: '', desc: '', files: [] };
const MARINE = { ...person, ...DEST, service: 'marine', serviceScope: 'international', location: PUNE.label, originCity: PUNE, dest: DUBAI.label, destCity: DUBAI, date: '', desc: '', marineCare: [], marineOxygen: 'no', oxygenLpm: '', files: [] };
const GROUND = { ...person, ...DEST, service: 'ground', location: 'Pune, India', dest: 'Dubai, UAE', care: [], date: '2035-06-15', urgency: '', desc: '', files: [], mobility: '', equipOxygen: false, oxygenLpm: '', equipCardiac: false, equipVentilator: false };

describe('the helper: three exact service keys, a required answer, no link to any other rule', () => {
  test('exactly the three keys ask it', () => {
    expect([...D.DESTINATION_COUNTRY_SERVICES]).toEqual(THREE);
    for (const key of THREE) expect(D.asksDestinationCountry(key)).toBe(true);
    for (const key of [...EXCLUDED, undefined, null, '', 'ground_ambulance']) expect(D.asksDestinationCountry(key)).toBe(false);
  });
  test('the answer is a country of the app\'s list; missing, empty and unknown are problems', () => {
    expect(D.destinationCountryProblem(MVT)).toBe(false);
    for (const bad of [{}, { destCountryIso: '' }, { destCountryIso: 'ZZ' }, { destCountryIso: 'ae' }, { destCountryIso: 5 }, { destCountryIso: null }, undefined]) expect(D.destinationCountryProblem(bad)).toBe(true);
  });
  test('picking sets the name and the code and nothing else (not the contact number\'s calling code)', () => {
    expect(D.pickDestinationCountry('AE')).toEqual({ destCountry: 'United Arab Emirates', destCountryIso: 'AE' });
    expect(D.pickDestinationCountry('IN')).toEqual({ destCountry: 'India', destCountryIso: 'IN' });
    expect(read('components/request/DestinationCountryField.js')).not.toMatch(/pickRequestCountry|phoneCountry|cc:/);
  });
  test('the payload: Ground sends the country\'s NAME, Medical Value Travel and Marine the ISO CODE; an empty or invalid answer sends nothing', () => {
    expect(D.destinationCountryPayload(GROUND, 'ground')).toEqual({ destinationCountry: 'United Arab Emirates' });
    expect(D.destinationCountryPayload(MVT, 'medvalue')).toEqual({ destinationCountry: 'AE' });
    expect(D.destinationCountryPayload(MARINE, 'marine')).toEqual({ destinationCountry: 'AE' });
    for (const bad of [{}, { destCountryIso: '' }, { destCountryIso: 'ZZ' }]) for (const key of THREE) expect(D.destinationCountryPayload(bad, key)).toEqual({});
    for (const key of EXCLUDED) expect(D.destinationCountryPayload(GROUND, key)).toEqual({}); // never for another service, whatever the draft holds
  });
  test('no domestic / international rule: the country rules are not touched, and no rule links the two countries', () => {
    expect(read('lib/locationRules.js')).not.toMatch(/destinationCountry|destCountry(?!Iso)/); // (Private Charter's own destCountryIso is the only mention: it holds that charter city to its own country)
    const domestic = { ...MVT, treatmentScope: 'domestic', dest: 'Mumbai, Maharashtra, India', destCity: { geonameId: 2, name: 'Mumbai', label: 'Mumbai, Maharashtra, India', countryCode: 'IN', timezone: 'Asia/Kolkata' }, destCountry: 'United States', destCountryIso: 'US' };
    expect(mvtStep1Problems(domestic).filter(([, bad]) => bad)).toEqual([]); // a different destination country is not compared with the origin country or with the cities
    expect(marineStep1Problems({ ...MARINE, serviceScope: 'domestic', dest: 'Mumbai, Maharashtra, India', destCity: domestic.destCity, destCountry: 'United States', destCountryIso: 'US' }).filter(([, bad]) => bad)).toEqual([]);
  });
});

describe('required validation, in page order', () => {
  test.each([['medvalue', MVT, mvtStep1Problems], ['marine', MARINE, marineStep1Problems]])('%s: without it Step 1 has exactly that one problem, listed right before the destination place', (_k, draft, problems) => {
    expect(problems(draft).filter(([, bad]) => bad)).toEqual([]);
    const without = problems({ ...draft, destCountry: '', destCountryIso: '' });
    expect(without.filter(([, bad]) => bad).map(([id]) => id)).toEqual(['destCountry']);
    const ids = without.map(([id]) => id);
    expect(ids[ids.indexOf('destCountry') + 1]).toBe('dest');
    expect(ids.indexOf('location')).toBeLessThan(ids.indexOf('destCountry'));
    expect(ids.indexOf('country')).toBeLessThan(ids.indexOf('location')); // Origin Country, Current Location, Destination Country, Destination Location
  });
  test('Ground: the shared page asks it only behind the exact Ground key, right before the destination place', () => {
    const step1 = read('app/request/step1.js');
    expect(step1).toContain("...(ground ? [['destCountry', destinationCountryProblem(d)]] : []),\n    ['dest',");
  });
  test('the error is a translated message of its own, shown after Continue was tapped', () => {
    const field = read('components/request/DestinationCountryField.js');
    expect(field).toContain("t('err_destination_country')");
    expect(field).toContain('attempted && wrong');
    expect(field).toContain('<FieldLabel required>');
  });
});

describe('placement, labels and placeholders', () => {
  const between = (source, a, b) => source.slice(source.indexOf(a) + a.length, source.indexOf(b)).trim();
  test.each(['MvtStep1', 'MarineStep1'])('%s: the field directly above the destination place; the existing Country is Origin Country; both places say "City"', (name) => {
    const src = read(`components/request/${name}.js`);
    expect(src.split('<DestinationCountryField attempted={attempted} />').length - 1).toBe(1);
    expect(between(src, '<DestinationCountryField attempted={attempted} />', '<Anchor id="dest">')).toBe('');
    expect(src).not.toContain("t('field_country')"); // no "Country" left in these forms: Origin Country everywhere (label, accessibility label, picker title)
    expect(src.split("t('field_origin_country')").length - 1).toBe(3);
    expect(src.split('placeholderKey="ph_city"').length - 1).toBe(2); // Current Location and Destination Location
    expect(src).toContain("label={t('field_destination_location')}");
  });
  test('Ground (the shared page): everything is behind the exact Ground key', () => {
    const step1 = read('app/request/step1.js');
    expect(step1).toContain("const countryLabel = t(ground || charter ? 'field_origin_country' : 'field_country');");
    expect(step1).toContain("{ground && <DestinationCountryField attempted={attempted} serverError={serverError('destinationCountry')} />}\n      <Anchor id=\"dest\">");
    expect(step1).toContain("label={t(charter ? 'field_destination_city' : ground ? 'field_destination_location' : 'field_destination')}");
    expect(step1.split("placeholderKey={ground ? 'ph_city' : undefined}").length - 1).toBe(2);
    expect(step1.split('<DestinationCountryField').length - 1).toBe(1);
    expect(step1).toContain("t(charter ? 'field_origin_city' : 'field_location')"); // Current location keeps its label (Private Charter's Origin City from SDK 58)
  });
  test('the shared city input keeps today\'s placeholder unless a form asks for another', () => {
    const city = read('components/request/CityField.js');
    expect(city).toContain("placeholderKey = 'ph_city_country'");
    expect(city).toContain('t(placeholderKey)'); // Private Charter's needsCountryHint can replace it (before its country is chosen); otherwise it is the key's text
    expect(I18N.EN.ph_city_country).toBe('City, Country'); // the old text and key are unchanged (Private Charter, Commercial Airline, Mortal Remains and the rest still use them)
    expect(I18N.EN.ph_city).toBe('City');
    expect(I18N.EN.field_destination).toBe('Destination');
    expect(I18N.EN.field_country).toBe('Country');
  });
  test('the excluded forms never mention any of it', () => {
    for (const file of ['components/request/MortalStep1.js', 'components/request/MortalStep2.js', 'components/request/TeleStep1.js', 'components/request/HomeStep1.js', 'components/request/CorporateStep1.js', 'components/request/CorporateStep2.js', 'lib/mortalRemains.js', 'lib/corporateMedical.js', 'lib/teleConsultation.js', 'lib/homeHealthcare.js']) {
      expect({ file, has: /DestinationCountry|destinationCountry|destCountry|field_origin_country|field_destination_location|placeholderKey|ph_city\b/.test(read(file)) }).toEqual({ file, has: false });
    }
    // Mortal Remains' two place inputs keep the shared "City, Country" placeholder and their labels
    expect(read('components/request/MortalStep1.js')).toContain("label={t('field_destination')}");
  });
  test('the pieces of the labels are all in place', () => {
    expect(read('components/request/DestinationCountryField.js')).toContain('<Anchor id="destCountry">');
    expect(read('components/request/DestinationCountryField.js')).toContain('<CountryPicker');
  });
});

describe('the request payload', () => {
  test.each([['medvalue', MVT, buildMvtPayload], ['marine', MARINE, buildMarinePayload]])('%s: the body carries destinationCountry as the ISO code, right after country', (_k, draft, build) => {
    const body = build(draft);
    expect(body.destinationCountry).toBe('AE');
    const keys = Object.keys(body);
    expect(keys[keys.indexOf('country') + 1]).toBe('destinationCountry');
    expect(body.country).toBe('IN'); // the origin country is sent exactly as before
  });
  test.each([['medvalue', MVT, buildMvtPayload], ['marine', MARINE, buildMarinePayload]])('%s: an empty or invalid answer is never sent', (_k, draft, build) => {
    for (const bad of ['', 'ZZ', undefined, null]) {
      const d = { ...draft, destCountryIso: bad };
      if (bad === undefined) delete d.destCountryIso;
      expect(Object.keys(build(d))).not.toContain('destinationCountry');
    }
  });
  test('Ground\'s generic body gets the name for the exact Ground key only (the same body serves every other generic service)', () => {
    const review = read('app/request/review.js');
    expect(review).toContain("...(isGroundService(d.service) ? destinationCountryPayload(d, 'ground') : {}),");
    expect(review.split('destinationCountryPayload').length - 1).toBe(2); // the import and that one use
  });
  test('no other service builds it, even for a draft that holds an answer', () => {
    const extra = { ...person, ...DEST };
    expect(Object.keys(buildTelePayload({ ...extra, service: 'tele', teleType: 'online', address: 'Pune' }))).not.toContain('destinationCountry');
    expect(Object.keys(buildHomePayload({ ...extra, service: 'homecare', homeAddress: 'Pune', date: '2035-01-01' }))).not.toContain('destinationCountry');
    expect(Object.keys(buildMortalPayload({ ...extra, service: 'mortal', relation: 'Father', deathPlace: 'Pune', deathDate: '2026-10-01', transferScope: 'domestic', transportMode: 'private_charter', location: 'Pune', dest: 'Mumbai', date: '2035-01-01' }))).not.toContain('destinationCountry');
    expect(Object.keys(buildCorporatePayload({ ...extra, service: 'corporate', corpCompany: 'Acme', corpEmployees: '10', corpProgrammes: ['doctor'], corpOfficeAddress: 'Plot 14', corpOfficeCountry: 'India', corpOfficeCountryIso: 'IN', date: '2035-01-01' }))).not.toContain('destinationCountry');
    // Private Charter is not in this list any more: it has its own Origin Country and Destination Country (charterCountries.test.js).
  });
});

describe('drafts: saved, restored, and kept to the three services', () => {
  test.each(THREE)('%s: the answer is saved with the draft and restored when it is reopened', (service) => {
    const draft = { ...(service === 'ground' ? GROUND : service === 'medvalue' ? MVT : MARINE), destCountry: 'Türkiye', destCountryIso: 'TR' };
    expect(draftKeysFor(service)).toEqual(expect.arrayContaining(['destCountry', 'destCountryIso']));
    const saved = pickAnswers(service, draft);
    expect(saved).toMatchObject({ destCountry: 'Türkiye', destCountryIso: 'TR' });
    const restored = validateAnswers(service, JSON.parse(JSON.stringify(saved)), { destCountry: '', destCountryIso: '' });
    expect(restored.ok).toBe(true);
    expect(restored.values).toMatchObject({ destCountry: 'Türkiye', destCountryIso: 'TR' });
  });
  test('an empty answer restores as empty; an invalid saved code is refused (nothing is repaired)', () => {
    expect(validateAnswers('marine', { destCountry: '', destCountryIso: '' }, {})).toMatchObject({ ok: true });
    expect(validateAnswers('marine', { destCountryIso: 'turkey' }, {})).toEqual({ ok: false, reason: 'field:destCountryIso' });
    expect(pickAnswers('marine', { ...MARINE, destCountryIso: 'turkey' })).not.toHaveProperty('destCountryIso');
    for (const ok of ['', 'AE', 'TR']) expect(FIELD_VALIDATORS.destCountryIso(ok)).toBe(true);
    for (const bad of ['ae', 'ARE', 5, null, undefined]) expect(FIELD_VALIDATORS.destCountryIso(bad)).toBe(false);
  });
  test.each(['air', 'commercialair', 'mortal', 'tele', 'homecare', 'corporate'])('%s: not part of its draft: not saved, and stripped if an old file held it', (service) => {
    expect(draftKeysFor(service)).not.toContain('destCountry');
    expect(draftKeysFor(service)).not.toContain('destCountryIso');
    expect(pickAnswers(service, { service, ...DEST, name: 'Asha' })).not.toHaveProperty('destCountryIso');
    const restored = validateAnswers(service, { name: 'Asha', ...DEST }, { name: '' });
    expect(restored.ok).toBe(true);
    expect(restored.values).not.toHaveProperty('destCountry');
  });
  test('the other transport services keep exactly the draft list they had (Ground has its own)', () => {
    expect(draftKeysFor('privatecharter')).toEqual([...draftKeysFor('commercialair'), 'destCountryIso']); // Private Charter: the same list plus its own Destination Country
    expect(draftKeysFor('air')).toEqual(draftKeysFor('commercialair'));
    expect(draftKeysFor('ground').filter((k) => !['patientRelationship', 'destCountry', 'destCountryIso'].includes(k))).toEqual(draftKeysFor('commercialair'));
  });
  test('swapping the service keeps the answer for one of the three and clears it for any other', () => {
    const initial = { service: 'air', destCountry: '', destCountryIso: '', name: '' };
    const previous = { ...initial, service: 'ground', ...DEST, name: 'Asha', changingService: true };
    for (const service of ['medvalue', 'marine', 'ground']) expect(draftForService(previous, service, initial)).toMatchObject(DEST);
    for (const service of ['privatecharter', 'commercialair', 'mortal', 'tele', 'homecare', 'corporate', 'air']) expect({ service, ...pick(draftForService(previous, service, initial)) }).toEqual({ service, destCountry: '', destCountryIso: '' });
    expect(draftForService({ ...previous, changingService: false }, 'ground', initial)).toMatchObject({ destCountry: '', destCountryIso: '' });
    expect(read('state/AppContext.js')).toContain("destCountry: '',");
    expect(read('state/AppContext.js')).toContain("destCountryIso: '',");
  });
});
const pick = (d) => ({ destCountry: d.destCountry, destCountryIso: d.destCountryIso });

describe('review and request details', () => {
  const reviewOf = (draft, key, title, lang = 'EN') => reviewView(draft, { key, title }, t(lang));
  const drafts = { ground: GROUND, medvalue: MVT, marine: MARINE };

  test.each(THREE)('%s: the review shows the Destination Country as the first trip row, and the existing Country as Origin Country', (service) => {
    const v = reviewOf(drafts[service], service, service);
    expect(v.trip.rows[0]).toMatchObject({ key: 'destinationCountry', label: 'Destination Country', value: 'United Arab Emirates' });
    const country = v.patient.fields.find((f) => f.key === 'country');
    expect(country).toMatchObject({ label: 'Origin Country', value: 'India' });
    expect(v.show.trip).toBe(true);
  });
  test('the review reads in the person\'s language', () => {
    for (const lang of LANGS) {
      const v = reviewOf(GROUND, 'ground', 'Ground Ambulance', lang);
      expect(v.trip.rows[0].label).toBe(translate(I18N, lang, 'field_destination_country'));
      expect(v.patient.fields.find((f) => f.key === 'country').label).toBe(translate(I18N, lang, 'field_origin_country'));
    }
  });
  test('no row when there is no answer (a draft that never had one)', () => {
    const v = reviewOf({ ...GROUND, destCountry: '', destCountryIso: '' }, 'ground', 'Ground Ambulance');
    expect(v.trip.rows.map((r) => r.key)).not.toContain('destinationCountry');
  });
  test.each(['commercialair_stretcher', 'commercialair_wheelchair', 'mortal', 'tele', 'homecare', 'corporate', 'hospital', 'air'])('%s: the review is unchanged (no Destination Country row, the Country row is still "Country"), even for a draft that holds an answer', (key) => {
    const draft = { ...GROUND, service: key, relation: 'Father', deathPlace: 'Pune', deathDate: '2026-10-01', transferScope: 'domestic', transportMode: 'private_charter', corpCompany: 'Acme', corpEmployees: '10', corpProgrammes: ['doctor'], teleType: 'online', address: 'Pune', homeAddress: 'Pune' };
    const v = reviewOf(draft, key, key);
    expect(v.trip.rows.map((r) => r.key)).not.toContain('destinationCountry');
    expect(v.patient.fields.map((f) => f.label)).not.toContain('Origin Country');
    const country = v.patient.fields.find((f) => f.key === 'country');
    if (country) expect(country.label).toBe('Country');
  });
  test('the review\'s "every field is shown" registry knows the field for the three services only', () => {
    for (const key of THREE) expect(fieldsFor(key)).toHaveProperty('destCountry', 'trip');
    for (const key of ['privatecharter', 'commercialair', 'commercialair_stretcher', 'mortal', 'tele', 'homecare', 'corporate', 'hospital', 'air']) expect(fieldsFor(key)).not.toHaveProperty('destCountry');
  });

  const base = {
    id: 7, referenceNumber: 'REQ-1', status: 'submitted', patientName: 'Asha Rao', patientAge: 64, patientGender: 'Female', patientContact: '+91 9876543210', country: 'India',
    origin: 'Pune, India', destination: 'Dubai, UAE', createdAt: '2026-11-13T09:30:00.000Z', description: '', urgency: 'planned', case: null,
  };
  const REQUESTS = {
    ground: { ...base, serviceType: 'Ground Ambulance', serviceKey: 'ground' },
    medvalue: { ...base, serviceType: 'Medical Value Travel', serviceKey: 'medvalue' },
    marine: { ...base, serviceType: 'Marine Medical Safety', serviceKey: 'marine' },
  };
  test.each(THREE)('%s: the request details show a saved destination country as the first trip row, and Origin Country', (service) => {
    const v = detailsView({ ...REQUESTS[service], destinationCountry: 'United Arab Emirates' }, t());
    expect(v.trip.rows[0]).toMatchObject({ key: 'destinationCountry', label: 'Destination Country', value: 'United Arab Emirates' });
    expect(v.patient.fields.find((f) => f.key === 'country')).toMatchObject({ label: 'Origin Country', value: 'India' });
  });
  test('the request details read in the person\'s language', () => {
    for (const lang of LANGS) {
      const v = detailsView({ ...REQUESTS.marine, destinationCountry: 'India' }, t(lang));
      expect(v.trip.rows[0].label).toBe(translate(I18N, lang, 'field_destination_country'));
    }
  });
  test('an older request (nothing saved) shows no row; the country label is still the origin\'s', () => {
    for (const destinationCountry of [undefined, null, '']) {
      const v = detailsView({ ...REQUESTS.medvalue, destinationCountry }, t());
      expect(v.trip.rows.map((r) => r.key)).not.toContain('destinationCountry');
    }
  });
  test.each(['privatecharter', 'commercialair_stretcher', 'mortal', 'tele', 'homecare', 'corporate', 'hospital', 'air'])('%s: the request details never show it and keep the "Country" label', (key) => {
    const v = detailsView({ ...base, serviceType: key, serviceKey: key, destinationCountry: 'India' }, t());
    expect(v.trip.rows.map((r) => r.key)).not.toContain('destinationCountry');
    const country = v.patient.fields.find((f) => f.key === 'country');
    if (country) expect(country.label).toBe('Country');
  });
  test('the server\'s refusal of the field is labelled in the person\'s language', () => {
    expect(FIELD_LABEL_KEYS.destinationCountry).toBe('field_destination_country');
  });
});

describe('localization (English, Hindi, Arabic, German, Japanese, Chinese)', () => {
  const KEYS = ['field_origin_country', 'field_destination_country', 'field_destination_location', 'err_destination_country', 'ph_city'];
  test('the six supported languages are exactly these', () => {
    expect(Object.keys(LANGUAGE_REGISTRY).filter(isSupportedLanguage).sort()).toEqual([...LANGS].sort());
  });
  test.each(LANGS)('%s: every new text exists and is real text', (lang) => {
    for (const key of KEYS) {
      const value = I18N[lang][key];
      expect({ lang, key, ok: typeof value === 'string' && value.trim().length > 0 && value !== key }).toEqual({ lang, key, ok: true });
    }
  });
  test.each(LANGS.filter((l) => l !== 'EN'))('%s: the new texts are translated, not English copies', (lang) => {
    for (const key of KEYS) expect({ lang, key, same: I18N[lang][key] === I18N.EN[key] }).toEqual({ lang, key, same: false });
  });
  test('English reads exactly as approved', () => {
    expect(I18N.EN.field_origin_country).toBe('Origin Country');
    expect(I18N.EN.field_destination_country).toBe('Destination Country');
    expect(I18N.EN.field_destination_location).toBe('Destination Location');
    expect(I18N.EN.err_destination_country).toBe('Please select the destination country.');
    expect(I18N.EN.ph_city).toBe('City');
  });
  test('a language that has no entry falls back to English, never to the key', () => {
    const partial = { EN: I18N.EN, HI: { ...I18N.HI } };
    for (const key of KEYS) delete partial.HI[key];
    for (const key of KEYS) expect(translate(partial, 'HI', key)).toBe(I18N.EN[key]);
  });
  test('Arabic: the layout still mirrors (the field uses the shared picker and Anchor, with no left/right of its own)', () => {
    expect(read('components/request/DestinationCountryField.js')).not.toMatch(/\b(left|right|marginLeft|marginRight|paddingLeft|paddingRight|textAlign)\b/);
    expect(read('app/_layout.js')).toMatch(/direction: isRTL \? 'rtl' : 'ltr'/);
  });
});
