// Relationship to Patient (patientRelationship), Phase 1: the optional field for Ground Ambulance, Teleconsultation, Home Healthcare, Medical Value Travel and Marine Medical Safety.
//
// Through the REAL controller (submitRequest), the REAL validators and the REAL createRequest, with NO database: Prisma is replaced by a recorder that keeps what would have been written
// (so "persistence" is what the code hands to Prisma's create(), and the generated client / the migration are checked separately below), and the GeoNames lookup by a small table.
// Runs under jest.safe.config.js (no database setup; humancare_test and humancare_dev are never touched).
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
const { PATIENT_RELATIONSHIPS, PATIENT_RELATIONSHIP_SERVICE_KEYS, supportsPatientRelationship, validatePatientRelationship } = require('../../src/modules/requests/patient-relationship');
const { toPatientRequest } = require('../../src/modules/requests/request-response');
const { KNOWN_FIELDS, classifyMessage } = require('../../src/common/errors/error-codes');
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

// A valid body for each service (the structured bodies the current app sends).
const BODIES = {
  ground: () => ({ serviceType: 'Ground Ambulance', serviceKey: 'ground', patientName: 'John Doe', patientAge: '61', patientGender: 'Male', patientLocation: 'Pune', patientContact: '+91 98765 43210', origin: 'Pune', destination: 'Mumbai', country: 'India', preferredDate: inDays(30), careLevel: 'crit_icu,crit_inotropic', description: 'Needs transport.', equipOxygen: true, equipOxygenLpm: 3, urgency: 'urgent_24h' }),
  tele: () => ({ serviceType: 'Tele Consultation & House Call', serviceKey: 'tele', consultationType: 'online', patientName: 'Asha Nair', patientAge: 61, patientGender: 'Female', country: 'India', patientContact: '+91 98765 43210', currentAddress: 'Flat 4B, Rose Villa\nMG Road, Pune 411001', preferredDate: null, utcOffsetMinutes: 0 }),
  homecare: () => ({ serviceType: 'Home Healthcare Services', serviceKey: 'homecare', patientName: 'Asha Nair', patientAge: 61, patientGender: 'Female', country: 'India', patientContact: '+91 98765 43210', homeAddress: 'Flat 4B, Rose Villa\nMG Road, Pune 411001', preferredDate: inDays(10), utcOffsetMinutes: 0 }),
  medvalue: () => ({ serviceType: 'Medical Value Travel', serviceKey: 'medvalue', treatmentScope: 'international', patientName: 'Asha Nair', patientAge: 61, patientGender: 'Female', country: 'IN', patientContact: '+91 98765 43210', currentCity: { geonameId: 1 }, destinationCity: { geonameId: 3 }, specialty: 'Oncology' }),
  marine: () => ({ serviceType: 'Marine Medical Safety', serviceKey: 'marine', serviceScope: 'international', patientName: 'Asha Nair', patientAge: 61, patientGender: 'Female', country: 'IN', patientContact: '+91 98765 43210', originCity: { geonameId: 1 }, destinationCity: { geonameId: 3 } }),
};
const APPROVED = Object.keys(BODIES);
const EXPECTED_VALUES = ['Self', 'Father', 'Mother', 'Brother', 'Sister', 'Spouse', 'Son', 'Daughter', 'Friend', 'Other'];

describe('the approved values', () => {
  test('exactly the ten approved values, in order', () => {
    expect([...PATIENT_RELATIONSHIPS]).toEqual(EXPECTED_VALUES);
    expect(Object.isFrozen(PATIENT_RELATIONSHIPS)).toBe(true);
  });
  test('exactly the five approved services (Ground is matched like the rest of the backend: ground, ground_...)', () => {
    expect([...PATIENT_RELATIONSHIP_SERVICE_KEYS].sort()).toEqual(['homecare', 'marine', 'medvalue', 'tele']);
    for (const key of ['ground', 'tele', 'homecare', 'medvalue', 'marine']) expect(supportsPatientRelationship(key)).toBe(true);
    for (const key of ['privatecharter', 'commercialair', 'commercialair_stretcher', 'commercialair_wheelchair', 'mortal', 'corporate', 'hospital', 'air', 'other', undefined, null, '']) expect(supportsPatientRelationship(key)).toBe(false);
  });
  test('the validator: missing and null are fine (null), each approved value passes, anything else is refused', () => {
    expect(validatePatientRelationship({})).toEqual({ value: null });
    expect(validatePatientRelationship({ patientRelationship: null })).toEqual({ value: null });
    expect(validatePatientRelationship(undefined)).toEqual({ value: null });
    for (const value of EXPECTED_VALUES) expect(validatePatientRelationship({ patientRelationship: value })).toEqual({ value });
    expect(validatePatientRelationship({ patientRelationship: '  Spouse ' })).toEqual({ value: 'Spouse' }); // surrounding spaces are trimmed, as for deceasedRelation
    for (const bad of ['', ' ', 'self', 'SELF', 'Uncle', 'Parent', 'Child', 'Sibling', 'Father; DROP TABLE x', 5, true, ['Self'], { value: 'Self' }]) {
      expect(validatePatientRelationship({ patientRelationship: bad })).toEqual({ error: `patientRelationship must be one of: ${EXPECTED_VALUES.join(', ')}` });
    }
  });
});

describe.each(APPROVED)('%s: through the real controller', (service) => {
  test.each(EXPECTED_VALUES)('accepts "%s" and saves it in the structured column (not in the description)', async (value) => {
    const r = await post({ ...BODIES[service](), patientRelationship: value });
    expect(r.err).toBeUndefined();
    expect(r.status).toBe(201);
    expect(stored().patientRelationship).toBe(value);
    expect(JSON.stringify(stored().description || '')).not.toMatch(/patientRelationship/);
    expect(r.body.request.patientRelationship).toBe(value); // and sent back to the app
    expect(logged()).toEqual([]); // not reported as an unknown field
  });
  test('a missing value is accepted (older app builds) and saved as NULL', async () => {
    const r = await post(BODIES[service]());
    expect(r.status).toBe(201);
    expect(Object.hasOwn(stored(), 'patientRelationship')).toBe(true);
    expect(stored().patientRelationship).toBeNull();
    expect('patientRelationship' in r.body.request).toBe(false); // nothing new in the answer when none was saved
  });
  test('a null value is accepted and saved as NULL', async () => {
    const r = await post({ ...BODIES[service](), patientRelationship: null });
    expect(r.status).toBe(201);
    expect(stored().patientRelationship).toBeNull();
  });
  test.each(['Uncle', 'self', '', 'Parent', 5])('refuses %p with a 400 in the existing error style, and saves nothing', async (bad) => {
    const r = await post({ ...BODIES[service](), patientRelationship: bad });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe(`patientRelationship must be one of: ${EXPECTED_VALUES.join(', ')}`);
    expect(mockStore.rows).toHaveLength(0);
    expect(mockStore.cases).toHaveLength(0);
  });
  test('everything else saved for the request is exactly what it was without the field', async () => {
    await post(BODIES[service]());
    const without = { ...stored() };
    mockStore.rows.length = 0; mockStore.cases.length = 0; mockStore.nextId = 100;
    await post({ ...BODIES[service](), patientRelationship: 'Spouse' });
    const withField = { ...stored() };
    delete withField.patientRelationship; delete without.patientRelationship;
    expect(withField).toEqual(without);
  });
});

describe('the services outside the approved scope are unchanged', () => {
  // The generic path (Commercial Air, Hospitalization, the older Air key): the key is an unknown key there, ignored and logged by name, exactly as before.
  const GENERIC = {
    commercialair: { serviceType: 'Medical Escort (Commercial Airlines) — Stretcher (CAS)', serviceKey: 'commercialair_stretcher', patientName: 'John Doe', patientAge: '61', patientGender: 'Female', patientLocation: 'Mumbai', patientContact: '+971 50 111 2222', origin: 'Mumbai', destination: 'Dubai', country: 'United Arab Emirates', preferredDate: inDays(30), careLevel: 'crit_ventilated', equipOxygen: false, urgency: 'planned' },
    hospital: { serviceType: 'Hospitalization Assistance', serviceKey: 'hospital', patientName: 'John Doe', patientAge: '40', patientGender: 'Male', origin: 'Pune', destination: 'Pune', description: 'Planned admission.', urgency: 'planned' },
    air: { serviceType: 'Air Ambulance', serviceKey: 'air', patientName: 'John Doe', patientAge: '70', origin: 'Pune', destination: 'Mumbai', careLevel: 'ICU / Critical, Ambulatory', mobility: 'bedridden', equipOxygen: true, equipCardiacMonitor: false, equipVentilator: false, urgency: 'critical_6h' },
  };
  test.each(Object.keys(GENERIC))('%s: the key is ignored and logged by name, never stored, never answered; even an invalid value changes nothing', async (name) => {
    for (const value of ['Self', 'Uncle']) {
      mockStore.rows.length = 0; mockStore.cases.length = 0; infoSpy.mockClear();
      const r = await post({ ...GENERIC[name], patientRelationship: value });
      expect(r.status).toBe(201);
      expect(Object.hasOwn(stored(), 'patientRelationship')).toBe(false); // the write is exactly as before: no such key
      expect('patientRelationship' in r.body.request).toBe(false);
      expect(logged()).toEqual([expect.stringContaining('unknown fields ignored')]);
      expect(logged()[0]).toContain('patientRelationship');
    }
  });
  test.each(Object.keys(GENERIC))('%s: a request without the field is saved exactly as before (no new key at all)', async (name) => {
    const r = await post(GENERIC[name]);
    expect(r.status).toBe(201);
    expect(Object.hasOwn(stored(), 'patientRelationship')).toBe(false);
    expect(logged()).toEqual([]);
  });
  test('Mortal Remains, Corporate Medical Solutions and Private Charter still refuse the key, with their own messages', () => {
    expect(validateMortalRequest({ serviceKey: 'mortal', patientRelationship: 'Self' }, {})).toEqual({ error: 'patientRelationship is not accepted for Mortal Remains requests' });
    expect(validateCorporateRequest({ serviceKey: 'corporate', patientRelationship: 'Self' }, {})).toEqual({ error: 'patientRelationship is not accepted for Corporate Medical Solutions requests' });
    const charter = validatePrivateCharterRequest({ serviceKey: 'privatecharter', patientRelationship: 'Self' }, {});
    expect(charter.fields.patientRelationship).toBe('This field is not accepted for Private Charter requests.');
  });
  test('the excluded services\' validators and the shared record code do not mention the field at all', () => {
    const src = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', 'src', rel), 'utf8');
    for (const file of [
      'modules/requests/private-charter.validation.js', 'modules/requests/mortal-remains.validation.js', 'modules/requests/corporate-medical.validation.js',
      'modules/requests/transport-request.validation.js', 'modules/requests/request-record.js', 'modules/requests/legacy-body-guard.js', 'modules/bitrix/bitrix-lead.js',
    ]) expect({ file, mentions: /patientRelationship|patient_relationship/.test(src(file)) }).toEqual({ file, mentions: false });
  });
});

describe('what leaves the server', () => {
  test('a saved relationship is in the answer; nothing is added when there is none (so every other service and every older request is answered exactly as before)', () => {
    expect(toPatientRequest({ id: 1, patientName: 'A', patientRelationship: 'Self' }).patientRelationship).toBe('Self');
    expect('patientRelationship' in toPatientRequest({ id: 1, patientName: 'A', patientRelationship: null })).toBe(false);
    expect('patientRelationship' in toPatientRequest({ id: 1, patientName: 'A' })).toBe(false);
  });
  test('the error names the field, with the usual choice_invalid code', () => {
    expect(KNOWN_FIELDS.has('patientRelationship')).toBe(true);
    const message = `patientRelationship must be one of: ${EXPECTED_VALUES.join(', ')}`;
    expect(classifyMessage(message)).toMatchObject({ code: 'choice_invalid', field: 'patientRelationship' });
  });
});

describe('the database column', () => {
  const backend = path.join(__dirname, '..', '..');
  const schema = fs.readFileSync(path.join(backend, 'prisma', 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n');
  test('the Prisma schema: an optional VARCHAR(32) on ServiceRequest, mapped to patient_relationship', () => {
    const model = schema.slice(schema.indexOf('model ServiceRequest {'), schema.indexOf('\n}', schema.indexOf('model ServiceRequest {')));
    expect(model).toMatch(/patientRelationship\s+String\?\s+@db\.VarChar\(32\)\s+@map\("patient_relationship"\)/);
  });
  test('the migration only adds that one nullable column (no data change, no default), and has a matching down file', () => {
    const dir = path.join(backend, 'prisma', 'migrations', '20261201120000_service_request_patient_relationship');
    const sql = fs.readFileSync(path.join(dir, 'migration.sql'), 'utf8').replace(/\r\n/g, '\n').split('\n').filter((line) => line.trim() && !line.startsWith('--')).join('\n');
    expect(sql).toBe('ALTER TABLE `service_requests` ADD COLUMN `patient_relationship` VARCHAR(32) NULL;');
    const down = fs.readFileSync(path.join(dir, 'down.sql'), 'utf8').replace(/\r\n/g, '\n').split('\n').filter((line) => line.trim() && !line.startsWith('--')).join('\n');
    expect(down).toBe('ALTER TABLE `service_requests` DROP COLUMN `patient_relationship`;');
  });
  test('the generated Prisma client knows the field (so what createRequest hands to create() can be written)', () => {
    const { Prisma } = require('@prisma/client');
    const field = Prisma.dmmf.datamodel.models.find((m) => m.name === 'ServiceRequest').fields.find((f) => f.name === 'patientRelationship');
    expect(field).toMatchObject({ type: 'String', isRequired: false, dbName: 'patient_relationship' });
  });
  test('the stored value is what the validator returned: createRequest writes the key for the five services only', () => {
    const service = fs.readFileSync(path.join(backend, 'src', 'modules', 'requests', 'requests.service.js'), 'utf8').replace(/\r\n/g, '\n');
    expect(service).toContain('...(patientRelationship !== undefined && { patientRelationship: patientRelationship || null }),');
  });
});
