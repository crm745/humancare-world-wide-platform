// Destination Country (destinationCountry): the optional field for Ground Ambulance, Medical Value Travel and Marine Medical Safety, saved in service_requests.destination_country as the
// country's DISPLAY NAME.
//
// Through the REAL controller (submitRequest), the REAL validators and the REAL createRequest, with NO database: Prisma is replaced by a recorder that keeps what would have been written,
// and the GeoNames lookup by a small table. Runs under jest.safe.config.js (no database setup; humancare_test and humancare_dev are never touched).
process.env.BITRIX_SYNC_ENABLED = 'false';
process.env.PRIVATE_CHARTER_REVIEW_WORKFLOW = 'false';

const fs = require('fs');
const path = require('path');

const mockStore = { rows: [], cases: [], nextId: 100 };
jest.mock('../../src/db/prisma', () => {
  const prisma = {
    serviceRequest: {
      create: async ({ data }) => { const row = { id: mockStore.nextId++, createdAt: new Date('2026-11-18T10:00:00Z'), updatedAt: new Date('2026-11-18T10:00:00Z'), status: 'submitted', ...data }; mockStore.rows.push(row); return { ...row }; },
      update: async ({ where, data }) => { const row = mockStore.rows.find((r) => r.id === where.id); Object.assign(row, data); return { ...row }; },
    },
    case: { create: async ({ data }) => { const row = { id: mockStore.cases.length + 1, ...data }; mockStore.cases.push(row); return row; } },
    caseStageEvent: { create: async () => ({}) },
    // Commercial Stretcher / Wheelchair requests also record a Bitrix Deal link and an outbox event in the same transaction (development's Commercial Airlines work).
    bitrixDealLink: { create: async () => ({ id: 1 }) },
    integrationOutbox: { create: async () => ({ id: 1 }) },
  };
  prisma.$transaction = async (callback) => callback(prisma);
  return { prisma };
});
const mockCities = {
  1: { geonameId: 1, name: 'Mumbai', label: 'Mumbai, Maharashtra, India', countryCode: 'IN', timezone: 'Asia/Kolkata' },
  3: { geonameId: 3, name: 'Dubai', label: 'Dubai, Dubai, United Arab Emirates', countryCode: 'AE', timezone: 'Asia/Dubai' },
};
jest.mock('../../src/modules/geo/geo.service', () => ({
  resolveCityRefs: async () => ({}),
  getVerifiedCity: async (id) => mockCities[id] || null,
}));

const { submitRequest } = require('../../src/modules/requests/requests.controller');
const D = require('../../src/modules/requests/destination-country');
const { COUNTRIES } = require('../../src/common/constants/countries');
const { toPatientRequest } = require('../../src/modules/requests/request-response');
const { KNOWN_FIELDS, classifyMessage } = require('../../src/common/errors/error-codes');
const { validateTeleRequest } = require('../../src/modules/requests/tele-consultation.validation');
const { validateHomeRequest } = require('../../src/modules/requests/home-healthcare.validation');
const { validateMortalRequest } = require('../../src/modules/requests/mortal-remains.validation');
const { validateCorporateRequest } = require('../../src/modules/requests/corporate-medical.validation');
const { validatePrivateCharterRequest } = require('../../src/modules/requests/private-charter.validation');

let infoSpy;
beforeEach(() => { mockStore.rows.length = 0; mockStore.cases.length = 0; mockStore.nextId = 100; infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {}); });
afterEach(() => infoSpy.mockRestore());

const inDays = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
async function post(body) {
  const out = {};
  const res = { status(code) { out.status = code; return this; }, json(payload) { out.body = payload; return this; } };
  await submitRequest({ body, user: { id: 7 } }, res, (err) => { out.err = err; });
  return out;
}
const stored = () => mockStore.rows[mockStore.rows.length - 1];
const logged = () => infoSpy.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('[generic-request]'));

const BODIES = {
  ground: () => ({ serviceType: 'Ground Ambulance', serviceKey: 'ground', patientName: 'John Doe', patientAge: '61', patientGender: 'Male', patientLocation: 'Pune', patientContact: '+91 98765 43210', origin: 'Pune', destination: 'Mumbai', country: 'India', preferredDate: inDays(30), careLevel: 'crit_icu,crit_inotropic', description: 'Needs transport.', equipOxygen: true, equipOxygenLpm: 3, urgency: 'urgent_24h' }),
  medvalue: () => ({ serviceType: 'Medical Value Travel', serviceKey: 'medvalue', treatmentScope: 'international', patientName: 'Asha Nair', patientAge: 61, patientGender: 'Female', country: 'IN', patientContact: '+91 98765 43210', currentCity: { geonameId: 1 }, destinationCity: { geonameId: 3 }, specialty: 'Oncology' }),
  marine: () => ({ serviceType: 'Marine Medical Safety', serviceKey: 'marine', serviceScope: 'international', patientName: 'Asha Nair', patientAge: 61, patientGender: 'Female', country: 'IN', patientContact: '+91 98765 43210', originCity: { geonameId: 1 }, destinationCity: { geonameId: 3 } }),
};
const APPROVED = Object.keys(BODIES);
// What each service sends for the destination country: the NAME for Ground (like its country), the ISO CODE for Medical Value Travel and Marine (like theirs).
const SAMPLES = { ground: [['United Arab Emirates', 'United Arab Emirates'], ['India', 'India'], ['Türkiye', 'Türkiye'], ['Côte d’Ivoire', 'Côte d’Ivoire']], medvalue: [['AE', 'United Arab Emirates'], ['in', 'India'], [' US ', 'United States']], marine: [['AE', 'United Arab Emirates'], ['IN', 'India'], ['GB', 'United Kingdom']] };
const nameOf = (code) => COUNTRIES.find((c) => c.code === code).name;

describe('the country list the field is checked against', () => {
  test('every country of the shared list is accepted by name (Ground) and by code (Medical Value Travel and Marine), and answered with the list\'s own spelling', () => {
    expect(COUNTRIES.length).toBeGreaterThan(200);
    for (const country of COUNTRIES) {
      expect(D.validateDestinationCountryName({ destinationCountry: country.name })).toEqual({ value: country.name });
      expect(D.validateDestinationCountryCode({ destinationCountry: country.code })).toEqual({ value: country.name });
    }
  });
  test('Ground: surrounding spaces are trimmed and an accent written in decomposed form is matched to the canonical name', () => {
    expect(D.validateDestinationCountryName({ destinationCountry: '  India ' })).toEqual({ value: 'India' });
    expect(D.validateDestinationCountryName({ destinationCountry: 'Türkiye'.normalize('NFD') })).toEqual({ value: 'Türkiye' });
    expect(D.validateDestinationCountryName({ destinationCountry: 'Côte d’Ivoire'.normalize('NFD') })).toEqual({ value: 'Côte d’Ivoire' });
  });
  test('missing and null are fine (null); anything else that is not a country of the list is refused', () => {
    for (const fn of [D.validateDestinationCountryName, D.validateDestinationCountryCode]) {
      expect(fn({})).toEqual({ value: null });
      expect(fn({ destinationCountry: null })).toEqual({ value: null });
      expect(fn(undefined)).toEqual({ value: null });
    }
    for (const bad of ['', ' ', 'Narnia', 'india', 'INDIA', 'IN', 'Republic of India', 5, true, ['India'], {}]) {
      expect(D.validateDestinationCountryName({ destinationCountry: bad }).error).toBe('destinationCountry must be one of the supported countries, for example "India"');
    }
    for (const bad of ['', ' ', 'XX', 'India', 'IND', 'I', 'ZZ', 5, true, ['IN'], {}]) {
      expect(D.validateDestinationCountryCode({ destinationCountry: bad }).error).toBe('destinationCountry must be a two-letter ISO 3166-1 country code, for example "IN"');
    }
  });
  test('exactly the three services ask it (Ground is matched like the rest of the backend: ground, ground_...)', () => {
    for (const key of ['ground', 'ground_ambulance', 'medvalue', 'marine']) expect(D.supportsDestinationCountry(key)).toBe(true);
    for (const key of ['privatecharter', 'commercialair', 'commercialair_stretcher', 'commercialair_wheelchair', 'mortal', 'tele', 'homecare', 'corporate', 'hospital', 'air', 'other', undefined, null, '']) expect(D.supportsDestinationCountry(key)).toBe(false);
  });
});

describe.each(APPROVED)('%s: through the real controller', (service) => {
  test.each(SAMPLES[service])('accepts %p and saves the country\'s name in the structured column', async (sent, saved) => {
    const r = await post({ ...BODIES[service](), destinationCountry: sent });
    expect(r.err).toBeUndefined();
    expect(r.status).toBe(201);
    expect(stored().destinationCountry).toBe(saved);
    expect(r.body.request.destinationCountry).toBe(saved); // and sent back to the app
    expect(JSON.stringify(stored().description || '')).not.toMatch(/destinationCountry/); // never composed into the text
    expect(logged()).toEqual([]); // not reported as an unknown field
  });
  test('a missing value is accepted (older app builds) and saved as NULL; nothing new in the answer', async () => {
    const r = await post(BODIES[service]());
    expect(r.status).toBe(201);
    expect(Object.hasOwn(stored(), 'destinationCountry')).toBe(true);
    expect(stored().destinationCountry).toBeNull();
    expect('destinationCountry' in r.body.request).toBe(false);
  });
  test('a null value is accepted and saved as NULL', async () => {
    const r = await post({ ...BODIES[service](), destinationCountry: null });
    expect(r.status).toBe(201);
    expect(stored().destinationCountry).toBeNull();
  });
  test.each([service === 'ground' ? 'Narnia' : 'XX', '', 5])('refuses %p with a 400 in the existing error style, and saves nothing', async (bad) => {
    const r = await post({ ...BODIES[service](), destinationCountry: bad });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe(service === 'ground' ? 'destinationCountry must be one of the supported countries, for example "India"' : 'destinationCountry must be a two-letter ISO 3166-1 country code, for example "IN"');
    expect(mockStore.rows).toHaveLength(0);
    expect(mockStore.cases).toHaveLength(0);
  });
  test('everything else saved for the request is exactly what it was without the field', async () => {
    await post(BODIES[service]());
    const without = { ...stored() };
    mockStore.rows.length = 0; mockStore.cases.length = 0; mockStore.nextId = 100;
    await post({ ...BODIES[service](), destinationCountry: service === 'ground' ? 'India' : 'IN' });
    const withField = { ...stored() };
    delete withField.destinationCountry; delete without.destinationCountry;
    expect(withField).toEqual(without);
  });
});

describe('the existing country rules are unchanged: no domestic / international equality rule', () => {
  test.each([['medvalue', 'IN'], ['medvalue', 'US'], ['marine', 'IN'], ['marine', 'US']])('%s: an international request is accepted whatever the destination country is (here %s, the Dubai trip from India)', async (service, code) => {
    const r = await post({ ...BODIES[service](), destinationCountry: code });
    expect(r.status).toBe(201);
    expect(stored().destinationCountry).toBe(nameOf(code));
  });
  test('Ground: the destination country may equal or differ from the origin country', async () => {
    for (const name of ['India', 'United Arab Emirates']) {
      mockStore.rows.length = 0;
      const r = await post({ ...BODIES.ground(), destinationCountry: name });
      expect(r.status).toBe(201);
      expect(stored().destinationCountry).toBe(name);
      expect(stored().country).toBe('India'); // the origin country is saved exactly as before
    }
  });
  test('the existing `country` is still validated first and exactly as before', async () => {
    for (const service of ['medvalue', 'marine']) {
      const r = await post({ ...BODIES[service](), country: 'India', destinationCountry: 'AE' });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('country must be a two-letter ISO 3166-1 country code, for example "IN"');
    }
  });
});

describe('the services outside the approved scope are unchanged', () => {
  const GENERIC = {
    commercialair: { serviceType: 'Medical Escort (Commercial Airlines) — Stretcher (CAS)', serviceKey: 'commercialair_stretcher', patientName: 'John Doe', patientAge: '61', patientGender: 'Female', patientLocation: 'Mumbai', patientContact: '+971 50 111 2222', origin: 'Mumbai', destination: 'Dubai', country: 'United Arab Emirates', preferredDate: inDays(30), careLevel: 'crit_ventilated', equipOxygen: false, urgency: 'planned' },
    hospital: { serviceType: 'Hospitalization Assistance', serviceKey: 'hospital', patientName: 'John Doe', patientAge: '40', patientGender: 'Male', origin: 'Pune', destination: 'Pune', description: 'Planned admission.', urgency: 'planned' },
    air: { serviceType: 'Air Ambulance', serviceKey: 'air', patientName: 'John Doe', patientAge: '70', origin: 'Pune', destination: 'Mumbai', careLevel: 'ICU / Critical, Ambulatory', mobility: 'bedridden', equipOxygen: true, equipCardiacMonitor: false, equipVentilator: false, urgency: 'critical_6h' },
  };
  test.each(Object.keys(GENERIC))('%s: the key is ignored and logged by name, never stored, never answered; even an invalid value changes nothing', async (name) => {
    for (const value of ['United Arab Emirates', 'Narnia']) {
      mockStore.rows.length = 0; mockStore.cases.length = 0; infoSpy.mockClear();
      const r = await post({ ...GENERIC[name], destinationCountry: value });
      expect(r.status).toBe(201);
      expect(Object.hasOwn(stored(), 'destinationCountry')).toBe(false);
      expect('destinationCountry' in r.body.request).toBe(false);
      expect(logged()).toEqual([expect.stringContaining('unknown fields ignored')]);
      expect(logged()[0]).toContain('destinationCountry');
    }
  });
  test.each(Object.keys(GENERIC))('%s: a request without the field is saved exactly as before (no new key at all)', async (name) => {
    const r = await post(GENERIC[name]);
    expect(r.status).toBe(201);
    expect(Object.hasOwn(stored(), 'destinationCountry')).toBe(false);
    expect(logged()).toEqual([]);
  });
  test('Teleconsultation, Home Healthcare, Mortal Remains, Corporate Medical Solutions and Private Charter still refuse the key, with their own messages', () => {
    expect(validateTeleRequest({ serviceKey: 'tele', destinationCountry: 'India' }, {})).toEqual({ error: 'destinationCountry is not accepted for Teleconsultation requests' });
    expect(validateHomeRequest({ serviceKey: 'homecare', destinationCountry: 'India' }, {})).toEqual({ error: 'destinationCountry is not accepted for Home Healthcare requests' });
    expect(validateMortalRequest({ serviceKey: 'mortal', destinationCountry: 'India' }, {})).toEqual({ error: 'destinationCountry is not accepted for Mortal Remains requests' });
    expect(validateCorporateRequest({ serviceKey: 'corporate', destinationCountry: 'India' }, {})).toEqual({ error: 'destinationCountry is not accepted for Corporate Medical Solutions requests' });
    expect(validatePrivateCharterRequest({ serviceKey: 'privatecharter', destinationCountry: 'India' }, {}).fields.destinationCountry).toBe('This field is not accepted for Private Charter requests.');
  });
  test('the excluded services\' validators and the shared record code do not mention the field at all', () => {
    const src = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', 'src', rel), 'utf8');
    for (const file of [
      'modules/requests/private-charter.validation.js', 'modules/requests/mortal-remains.validation.js', 'modules/requests/corporate-medical.validation.js', 'modules/requests/tele-consultation.validation.js',
      'modules/requests/home-healthcare.validation.js', 'modules/requests/transport-request.validation.js', 'modules/requests/request-record.js', 'modules/requests/legacy-body-guard.js', 'modules/bitrix/bitrix-lead.js',
      'modules/bitrix/bitrix-deal.js', 'modules/requests/pdf/summary-model.js',
    ]) expect({ file, mentions: /destinationCountry(?!Code)|destination_country(?!_code)/.test(src(file)) }).toEqual({ file, mentions: false });
  });
});

describe('what leaves the server', () => {
  test('a saved destination country is in the answer; nothing is added when there is none', () => {
    expect(toPatientRequest({ id: 1, patientName: 'A', destinationCountry: 'India' }).destinationCountry).toBe('India');
    expect('destinationCountry' in toPatientRequest({ id: 1, patientName: 'A', destinationCountry: null })).toBe(false);
    expect('destinationCountry' in toPatientRequest({ id: 1, patientName: 'A' })).toBe(false);
  });
  test('the error names the field, with the usual choice_invalid code', () => {
    expect(KNOWN_FIELDS.has('destinationCountry')).toBe(true);
    expect(classifyMessage('destinationCountry must be one of the supported countries, for example "India"')).toMatchObject({ code: 'choice_invalid', field: 'destinationCountry' });
    expect(classifyMessage('destinationCountry must be a two-letter ISO 3166-1 country code, for example "IN"')).toMatchObject({ code: 'choice_invalid', field: 'destinationCountry' });
  });
});

describe('the database column (already applied; no migration is created by this change)', () => {
  const backend = path.join(__dirname, '..', '..');
  const schema = fs.readFileSync(path.join(backend, 'prisma', 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n');
  test('the Prisma schema: an optional string on ServiceRequest mapped to destination_country', () => {
    const model = schema.slice(schema.indexOf('model ServiceRequest {'), schema.indexOf('\n}', schema.indexOf('model ServiceRequest {')));
    expect(model).toMatch(/destinationCountry\s+String\?\s+@map\("destination_country"\)/);
  });
  test('the migration only adds that one nullable column, and has a matching down file; there is exactly one migration for it', () => {
    const migrations = path.join(backend, 'prisma', 'migrations');
    const dirs = fs.readdirSync(migrations).filter((d) => /destination_country/.test(d));
    expect(dirs).toEqual(['20261201150000_service_request_destination_country']);
    const body = (file) => fs.readFileSync(path.join(migrations, dirs[0], file), 'utf8').replace(/\r\n/g, '\n').split('\n').filter((line) => line.trim() && !line.startsWith('--')).join('\n');
    expect(body('migration.sql')).toBe('ALTER TABLE `service_requests` ADD COLUMN `destination_country` VARCHAR(191) NULL;');
    expect(body('down.sql')).toBe('ALTER TABLE `service_requests` DROP COLUMN `destination_country`;');
  });
  test('the generated Prisma client knows the field, and createRequest writes the key for the three services only', () => {
    const { Prisma } = require('@prisma/client');
    const field = Prisma.dmmf.datamodel.models.find((m) => m.name === 'ServiceRequest').fields.find((f) => f.name === 'destinationCountry');
    expect(field).toMatchObject({ type: 'String', isRequired: false, dbName: 'destination_country' });
    const service = fs.readFileSync(path.join(backend, 'src', 'modules', 'requests', 'requests.service.js'), 'utf8').replace(/\r\n/g, '\n');
    expect(service).toContain('...(destinationCountry !== undefined && { destinationCountry: destinationCountry || null }),');
  });
});
