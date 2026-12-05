/* global describe, test, expect, __dirname */
// Relationship to Patient (Phase 2): a required dropdown of ten options, drawn immediately above Country for FIVE services only (Ground Ambulance, Teleconsultation, Home Healthcare,
// Medical Value Travel, Marine), sent in their request bodies, saved in their drafts, shown in the review and the request details, and translated in six languages. Every other service
// (Private Charter, Commercial Airline, Mortal Remains, Corporate Medical Solutions, Hospitalization, the older Air key) does not show, save, send or display it.
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const { translate } = require('../translate');
const { isRtlLanguage, LANGUAGE_REGISTRY, isSupportedLanguage } = require('../../data/languages');
const P = require('../patientRelationship');
const { draftForService } = require('../requestForm');
const { draftKeysFor, pickAnswers, validateAnswers, FIELD_VALIDATORS } = require('../draftSchema');
const { reviewView, fieldsFor } = require('../reviewView');
const { detailsView } = require('../requestDetailsView');
const { FIELD_LABEL_KEYS } = require('../serverErrors');
const { buildTelePayload, teleStep1Problems } = require('../teleConsultation');
const { buildHomePayload, homeStep1Problems } = require('../homeHealthcare');
const { buildMvtPayload, mvtStep1Problems } = require('../medicalValueTravel');
const { buildMarinePayload, marineStep1Problems } = require('../marineMedicalSafety');
const { buildMortalPayload, mortalStep1Problems } = require('../mortalRemains');
const { buildCorporatePayload, corporateStep1Problems } = require('../corporateMedical');
const { buildPrivateCharterPayload } = require('../privateCharter');

const SRC = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
const t = (lang = 'EN') => (key, values) => translate(I18N, lang, key, values);
const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']; // SDK 58's six languages (Marathi, Gujarati and Telugu were retired)
const VALUES = ['Self', 'Father', 'Mother', 'Brother', 'Sister', 'Spouse', 'Son', 'Daughter', 'Friend', 'Other'];
const FIVE = ['ground', 'tele', 'homecare', 'medvalue', 'marine'];
const EXCLUDED = ['privatecharter', 'commercialair', 'commercialair_stretcher', 'commercialair_wheelchair', 'mortal', 'corporate', 'hospital', 'air', 'other', undefined, null, ''];

const PUNE = { geonameId: 1, name: 'Pune', label: 'Pune, Maharashtra, India', countryCode: 'IN', timezone: 'Asia/Kolkata' };
const DUBAI = { geonameId: 3, name: 'Dubai', label: 'Dubai, Dubai, United Arab Emirates', countryCode: 'AE', timezone: 'Asia/Dubai' };
const person = { name: 'Asha Nair', age: '61', gender: 'Female', country: 'India', countryIso: 'IN', cc: '+91', phone: '9876543210', phoneCountry: 'IN' };
const DRAFTS = {
  tele: { ...person, service: 'tele', teleScope: 'international', teleType: 'house_call', address: 'Flat 4B, Rose Villa\nMG Road, Pune 411001', desc: '', allergies: '', date: '2026-11-25', files: [], urgency: '' },
  homecare: { ...person, service: 'homecare', homeAddress: 'Flat 4B, Rose Villa\nMG Road, Pune 411001', date: '2035-01-01', homeCaretakers: [], homeCareHours: '', homeCareLevel: '', homeOxygen: '', oxygenLpm: '', desc: '', files: [] },
  medvalue: { ...person, service: 'medvalue', treatmentScope: 'international', location: PUNE.label, originCity: PUNE, dest: DUBAI.label, destCity: DUBAI, date: '', specialty: 'Oncology', otherSpecialty: '', desc: '', files: [] },
  marine: { ...person, service: 'marine', serviceScope: 'international', location: PUNE.label, originCity: PUNE, dest: DUBAI.label, destCity: DUBAI, date: '', desc: '', marineCare: [], marineOxygen: 'no', oxygenLpm: '', files: [] },
};
const BUILDERS = { tele: buildTelePayload, homecare: buildHomePayload, medvalue: buildMvtPayload, marine: buildMarinePayload };
const PROBLEMS = { tele: teleStep1Problems, homecare: homeStep1Problems, medvalue: mvtStep1Problems, marine: marineStep1Problems };

describe('the dropdown: exactly ten options, in order, no extra text for Other', () => {
  test('the approved values, in the approved order', () => {
    expect([...P.PATIENT_RELATIONSHIPS]).toEqual(VALUES);
    expect(Object.isFrozen(P.PATIENT_RELATIONSHIPS)).toBe(true);
    expect(Object.keys(P.PATIENT_RELATIONSHIP_LABEL_KEYS)).toEqual(VALUES);
  });
  test('the same ten values the backend accepts (backend/src/modules/requests/patient-relationship.js)', () => {
    const backend = fs.readFileSync(path.join(SRC, '..', '..', '..', 'backend', 'src', 'modules', 'requests', 'patient-relationship.js'), 'utf8');
    const listed = /PATIENT_RELATIONSHIPS = Object\.freeze\(\[([^\]]+)\]\)/.exec(backend)[1].split(',').map((x) => x.trim().replace(/'/g, ''));
    expect(listed).toEqual(VALUES);
  });
  test('"Other" has no extra text input: the field component draws only the dropdown and its error', () => {
    const field = read('components/request/PatientRelationshipField.js');
    expect(field).toContain('<Select');
    expect(field).not.toMatch(/<Input|<Field\b|TextInput|MultilineInput|relationshipOther|otherRelationship/);
    expect(read('state/AppContext.js')).not.toMatch(/patientRelationshipOther|otherRelationship/);
  });
  test('the label of every option is in the dictionary (Father ... Other are Mortal Remains\' existing keys)', () => {
    expect(P.PATIENT_RELATIONSHIP_LABEL_KEYS).toEqual({
      Self: 'rd_rel_self', Father: 'rd_rel_father', Mother: 'rd_rel_mother', Brother: 'rd_rel_brother', Sister: 'rd_rel_sister', Spouse: 'rd_rel_spouse', Son: 'rd_rel_son', Daughter: 'rd_rel_daughter', Friend: 'rd_rel_friend', Other: 'rd_rel_other',
    });
    expect(Object.keys(P.patientRelationshipLabels(t()))).toEqual(VALUES);
    expect(Object.values(P.patientRelationshipLabels(t()))).toEqual(VALUES); // English reads exactly as approved
  });
});

describe('required validation', () => {
  test('missing, empty and anything that is not one of the ten is a problem; each of the ten is fine', () => {
    for (const bad of [undefined, null, '', ' ', 'self', 'Uncle', 'Parent', 'Child', 'Sibling', 5, true, ['Self'], {}]) expect(P.patientRelationshipProblem({ patientRelationship: bad })).toBe(true);
    expect(P.patientRelationshipProblem(undefined)).toBe(true);
    expect(P.patientRelationshipProblem({})).toBe(true);
    for (const value of VALUES) expect(P.patientRelationshipProblem({ patientRelationship: value })).toBe(false);
  });
  test.each(['tele', 'homecare', 'medvalue', 'marine'])('%s: Step 1 is not complete without it, and the problem comes right before Country', (service) => {
    const ok = PROBLEMS[service]({ ...DRAFTS[service], patientRelationship: 'Self', destCountry: 'United Arab Emirates', destCountryIso: 'AE' }); // (Medical Value Travel and Marine also ask the Destination Country)
    expect(ok.filter(([, bad]) => bad)).toEqual([]);
    const without = PROBLEMS[service]({ ...DRAFTS[service], patientRelationship: '', destCountry: 'United Arab Emirates', destCountryIso: 'AE' });
    expect(without.filter(([, bad]) => bad).map(([id]) => id)).toEqual(['patientRelationship']);
    const ids = without.map(([id]) => id);
    expect(ids[ids.indexOf('patientRelationship') + 1]).toBe('country');
  });
  test('the error is a translated message of its own, shown after Continue was tapped', () => {
    const field = read('components/request/PatientRelationshipField.js');
    expect(field).toContain("t('err_patient_relationship')");
    expect(field).toContain('attempted && wrong');
    expect(field).toContain('<FieldLabel required>');
  });
});

describe('placement and visibility: the five services, immediately above Country', () => {
  const between = (source, a, b) => source.slice(source.indexOf(a) + a.length, source.indexOf(b)).trim();
  test.each([['TeleStep1'], ['HomeStep1'], ['MvtStep1'], ['MarineStep1']])('%s draws the field once, directly above its Country anchor', (name) => {
    const src = read(`components/request/${name}.js`);
    expect(src.split('<PatientRelationshipField attempted={attempted} />').length - 1).toBe(1);
    expect(src.split("import { PatientRelationshipField } from './PatientRelationshipField';").length - 1).toBe(1);
    expect(between(src, '<PatientRelationshipField attempted={attempted} />', '<Anchor id="country">')).toBe('');
  });
  test('the shared Step 1 draws it directly above Country, and ONLY behind the exact Ground Ambulance key', () => {
    const step1 = read('app/request/step1.js');
    expect(step1).toContain('const ground = isGroundService(draft.service);');
    expect(step1.split('<PatientRelationshipField').length - 1).toBe(1);
    expect(between(step1, "{ground && <PatientRelationshipField attempted={attempted} serverError={serverError('patientRelationship')} />}", '<Anchor id="country">')).toBe('');
    expect(step1).toContain("...(ground ? [['patientRelationship', patientRelationshipProblem(d)]] : []),\n    ['country',");
    expect(read('lib/requestForm.js')).toContain("export const isGroundService = (serviceKey) => serviceKey === 'ground';");
  });
  test('the field is a labelled, required dropdown on an anchor the page scrolls to', () => {
    const field = read('components/request/PatientRelationshipField.js');
    expect(field).toContain('<Anchor id="patientRelationship">');
    expect(field).toContain("t('field_patient_relationship')");
    expect(field).toContain("placeholder={t('ph_select_patient_relation')}");
    expect(field).toContain('options={PATIENT_RELATIONSHIPS}');
  });
  test('exactly the five service keys ask it', () => {
    expect([...P.PATIENT_RELATIONSHIP_SERVICES]).toEqual(FIVE);
    for (const key of FIVE) expect(P.asksPatientRelationship(key)).toBe(true);
  });
  test('the service predicates of the five agree with the keys (so a renamed key cannot silently drop one)', () => {
    expect(require('../requestForm').isGroundService('ground')).toBe(true);
    expect(require('../teleConsultation').isTeleService('tele')).toBe(true);
    expect(require('../homeHealthcare').isHomeService('homecare')).toBe(true);
    expect(require('../medicalValueTravel').isMvtService('medvalue')).toBe(true);
    expect(require('../marineMedicalSafety').isMarineService('marine')).toBe(true);
  });
});

describe('absence for every excluded service', () => {
  test.each(EXCLUDED.map((k) => [String(k)]))('"%s" does not ask for it', (key) => {
    const k = key === 'undefined' ? undefined : key === 'null' ? null : key;
    expect(P.asksPatientRelationship(k)).toBe(false);
  });
  test('the own forms of Mortal Remains and Corporate Medical Solutions do not contain the field', () => {
    for (const file of ['components/request/MortalStep1.js', 'components/request/MortalStep2.js', 'components/request/CorporateStep1.js', 'components/request/CorporateStep2.js']) {
      expect({ file, has: /PatientRelationship|patientRelationship/.test(read(file)) }).toEqual({ file, has: false });
    }
    // Mortal Remains keeps its own required "Relation to the Deceased"
    expect(read('components/request/MortalStep1.js')).toContain("t('field_relation')");
  });
  test('their problem lists and request bodies never mention it, even for a draft that has the answer', () => {
    const d = { ...DRAFTS.tele, patientRelationship: 'Self', service: 'mortal', relation: 'Father', deathPlace: 'Pune', deathDate: '2026-10-01', transferScope: 'domestic', transportMode: 'private_charter', location: PUNE.label, dest: DUBAI.label, date: '2026-12-01' };
    expect(mortalStep1Problems(d).some(([id]) => id === 'patientRelationship')).toBe(false);
    expect(Object.keys(buildMortalPayload(d))).not.toContain('patientRelationship');
    const c = { ...person, service: 'corporate', patientRelationship: 'Self', corpCompany: 'Acme', corpEmployees: '10', corpProgrammes: ['doctor'], corpOfficeAddress: 'Plot 14', corpOfficeCountry: 'India', corpOfficeCountryIso: 'IN', date: '2026-12-01' };
    expect(corporateStep1Problems(c).some(([id]) => id === 'patientRelationship')).toBe(false);
    expect(Object.keys(buildCorporatePayload(c))).not.toContain('patientRelationship');
    const charter = { ...person, service: 'privatecharter', patientRelationship: 'Self', originCity: PUNE, destCity: DUBAI, location: PUNE.label, dest: DUBAI.label, care: ['care_icu'], date: '2026-12-01' };
    expect(Object.keys(buildPrivateCharterPayload(charter))).not.toContain('patientRelationship');
    expect(read('lib/privateCharter.js')).not.toMatch(/patientRelationship|PatientRelationship/);
  });
  test('the generic body gets the field for the exact Ground Ambulance key only (the same body serves every other generic service)', () => {
    const review = read('app/request/review.js');
    expect(review).toContain('...(isGroundService(d.service) ? patientRelationshipPayload(d) : {}),');
    expect(review.split('patientRelationshipPayload').length - 1).toBe(2); // the import and that one use
    expect(review).not.toContain('buildPrivateCharterPayload(charterDraft, patientRelationship');
  });
  test('the draft, review and details code decide by the exact keys, never by "everything but"', () => {
    for (const file of ['lib/reviewView.js', 'lib/requestDetailsView.js', 'lib/requestForm.js']) expect(read(file)).toContain('asksPatientRelationship(');
  });
});

describe('the request payload', () => {
  test.each(['tele', 'homecare', 'medvalue', 'marine'])('%s: the body carries patientRelationship, right after patientGender, for each of the ten values', (service) => {
    for (const value of VALUES) {
      const body = BUILDERS[service]({ ...DRAFTS[service], patientRelationship: value });
      expect(body.patientRelationship).toBe(value);
      const keys = Object.keys(body);
      expect(keys[keys.indexOf('patientGender') + 1]).toBe('patientRelationship');
    }
  });
  test.each(['tele', 'homecare', 'medvalue', 'marine'])('%s: an empty, missing or invalid answer is never sent (no empty string, no invalid value)', (service) => {
    for (const bad of ['', undefined, null, 'Uncle', 'self', 5]) {
      const d = { ...DRAFTS[service], patientRelationship: bad };
      if (bad === undefined) delete d.patientRelationship;
      expect(Object.keys(BUILDERS[service](d))).not.toContain('patientRelationship');
    }
  });
  test('the piece of the body: only a valid answer', () => {
    expect(P.patientRelationshipPayload({ patientRelationship: 'Spouse' })).toEqual({ patientRelationship: 'Spouse' });
    for (const bad of ['', 'Uncle', null, undefined, 5]) expect(P.patientRelationshipPayload({ patientRelationship: bad })).toEqual({});
    expect(P.patientRelationshipPayload(undefined)).toEqual({});
  });
});

describe('drafts: saved, restored, and kept to the five services', () => {
  test.each(['ground', ...['tele', 'homecare', 'medvalue', 'marine']])('%s: the answer is saved with the draft and restored when it is reopened', (service) => {
    const draft = { ...(DRAFTS[service] || { ...person, service: 'ground', location: 'Pune', dest: 'Mumbai', care: [], desc: '', date: '', files: [] }), patientRelationship: 'Daughter', service };
    expect(draftKeysFor(service)).toContain('patientRelationship');
    const saved = pickAnswers(service, draft);
    expect(saved.patientRelationship).toBe('Daughter');
    const restored = validateAnswers(service, JSON.parse(JSON.stringify(saved)), { patientRelationship: '' });
    expect(restored.ok).toBe(true);
    expect(restored.values.patientRelationship).toBe('Daughter');
  });
  test('an empty answer restores as empty; an invalid saved value is refused (nothing is repaired)', () => {
    expect(validateAnswers('tele', { patientRelationship: '' }, { patientRelationship: '' })).toMatchObject({ ok: true, values: { patientRelationship: '' } });
    expect(validateAnswers('tele', { patientRelationship: 'Uncle' }, {})).toEqual({ ok: false, reason: 'field:patientRelationship' });
    expect(pickAnswers('tele', { ...DRAFTS.tele, patientRelationship: 'Uncle' })).not.toHaveProperty('patientRelationship');
    expect(FIELD_VALIDATORS.patientRelationship('')).toBe(true);
    for (const value of VALUES) expect(FIELD_VALIDATORS.patientRelationship(value)).toBe(true);
    for (const bad of ['Uncle', 'self', 5, null, undefined]) expect(FIELD_VALIDATORS.patientRelationship(bad)).toBe(false);
  });
  test.each(['air', 'privatecharter', 'commercialair', 'mortal', 'corporate'])('%s: the field is not part of its draft: not saved, and stripped if an old file held it', (service) => {
    expect(draftKeysFor(service)).not.toContain('patientRelationship');
    expect(pickAnswers(service, { service, patientRelationship: 'Self', name: 'Asha' })).not.toHaveProperty('patientRelationship');
    const restored = validateAnswers(service, { name: 'Asha', patientRelationship: 'Self' }, { name: '' });
    expect(restored.ok).toBe(true);
    expect(restored.values).not.toHaveProperty('patientRelationship');
  });
  test('Ground Ambulance has its own key list (the transport list plus this one); the transport list itself is unchanged', () => {
    expect(draftKeysFor('ground').filter((k) => !['patientRelationship', 'destCountry', 'destCountryIso'].includes(k))).toEqual(draftKeysFor('commercialair'));
    expect(draftKeysFor('privatecharter')).toEqual([...draftKeysFor('commercialair'), 'destCountryIso']); // Private Charter: the same list plus its own Destination Country
    expect(draftKeysFor('air')).toEqual(draftKeysFor('commercialair'));
  });
  test('swapping the service inside the form keeps the answer for one of the five and clears it for any other', () => {
    const initial = { service: 'air', patientRelationship: '', name: '' };
    const previous = { ...initial, service: 'tele', name: 'Asha', patientRelationship: 'Mother', changingService: true };
    expect(draftForService(previous, 'ground', initial).patientRelationship).toBe('Mother');
    expect(draftForService(previous, 'marine', initial).patientRelationship).toBe('Mother');
    for (const service of ['privatecharter', 'commercialair', 'mortal', 'corporate', 'air']) expect({ service, value: draftForService(previous, service, initial).patientRelationship }).toEqual({ service, value: '' });
    // starting a fresh request gives the empty form
    expect(draftForService({ ...previous, changingService: false }, 'ground', initial).patientRelationship).toBe('');
    expect(read('state/AppContext.js')).toContain("patientRelationship: '',");
  });
});

describe('review and request details', () => {
  const ground = { ...person, service: 'ground', location: 'Pune', dest: 'Mumbai', care: [], date: '2026-12-01', urgency: '', desc: '', files: [], mobility: '', equipOxygen: false, oxygenLpm: '', equipCardiac: false, equipVentilator: false };
  const reviewOf = (draft, key, title, lang = 'EN') => reviewView(draft, { key, title }, t(lang));
  const rowKeys = (view) => view.patient.fields.map((f) => f.key);

  test.each(FIVE)('%s: the review shows the selected relationship in the patient details, just above Country', (service) => {
    const draft = { ...(service === 'ground' ? ground : DRAFTS[service]), patientRelationship: 'Spouse' };
    const view = reviewOf(draft, service, service);
    const keys = rowKeys(view);
    expect(keys).toContain('relationship');
    expect(keys[keys.indexOf('relationship') + 1]).toBe('country');
    const row = view.patient.fields.find((f) => f.key === 'relationship');
    expect(row).toMatchObject({ label: 'Relationship to Patient', value: 'Spouse' });
  });
  test('the review reads in the person\'s language', () => {
    for (const lang of LANGS) {
      const row = reviewOf({ ...ground, patientRelationship: 'Mother' }, 'ground', 'Ground Ambulance', lang).patient.fields.find((f) => f.key === 'relationship');
      expect(row.label).toBe(translate(I18N, lang, 'field_patient_relationship'));
      expect(row.value).toBe(translate(I18N, lang, 'rd_rel_mother'));
    }
  });
  test('no row when there is no answer (a draft that never had one)', () => {
    expect(rowKeys(reviewOf({ ...ground, patientRelationship: '' }, 'ground', 'Ground Ambulance'))).not.toContain('relationship');
  });
  test.each(['privatecharter', 'commercialair_stretcher', 'commercialair_wheelchair', 'mortal', 'corporate', 'hospital', 'air'])('%s: the review never shows it, even for a draft that holds one', (key) => {
    const draft = { ...ground, service: key, patientRelationship: 'Self', relation: 'Father', deathPlace: 'Pune', deathDate: '2026-10-01', transferScope: 'domestic', transportMode: 'private_charter', corpCompany: 'Acme', corpEmployees: '10', corpProgrammes: ['doctor'] };
    expect(rowKeys(reviewOf(draft, key, key))).not.toContain('relationship');
  });
  test('the review\'s "every field is shown" registry knows the field for the five services only', () => {
    for (const key of FIVE) expect(fieldsFor(key)).toHaveProperty('patientRelationship', 'patient');
    for (const key of ['privatecharter', 'commercialair', 'commercialair_stretcher', 'mortal', 'corporate', 'hospital', 'air']) expect(fieldsFor(key)).not.toHaveProperty('patientRelationship');
  });

  const base = {
    id: 7, referenceNumber: 'REQ-1', status: 'submitted', patientName: 'Asha Rao', patientAge: 64, patientGender: 'Female', patientContact: '+91 9876543210', country: 'India',
    origin: 'Pune, India', destination: 'Mumbai, India', createdAt: '2026-11-13T09:30:00.000Z', description: '', urgency: 'planned', case: null,
  };
  const REQUESTS = {
    ground: { ...base, serviceType: 'Ground Ambulance', serviceKey: 'ground' },
    tele: { ...base, serviceType: 'Tele Consultation & House Call', serviceKey: 'tele', destination: '' },
    homecare: { ...base, serviceType: 'Home Healthcare Services', serviceKey: 'homecare', destination: '' },
    medvalue: { ...base, serviceType: 'Medical Value Travel', serviceKey: 'medvalue' },
    marine: { ...base, serviceType: 'Marine Medical Safety', serviceKey: 'marine' },
  };
  const detailRows = (request, lang = 'EN') => detailsView(request, t(lang)).patient.fields;
  test.each(FIVE)('%s: the request details show a saved relationship, just above Country', (service) => {
    const rows = detailRows({ ...REQUESTS[service], patientRelationship: 'Brother' });
    const keys = rows.map((f) => f.key);
    expect(keys).toContain('relationship');
    expect(keys[keys.indexOf('relationship') + 1]).toBe('country');
    expect(rows.find((f) => f.key === 'relationship')).toMatchObject({ label: 'Relationship to Patient', value: 'Brother' });
  });
  test('the request details read in the person\'s language', () => {
    for (const lang of LANGS) {
      const row = detailRows({ ...REQUESTS.tele, patientRelationship: 'Friend' }, lang).find((f) => f.key === 'relationship');
      expect(row.value).toBe(translate(I18N, lang, 'rd_rel_friend'));
    }
  });
  test('an older request (no value saved) and a value that is not one of the ten show no row', () => {
    for (const patientRelationship of [undefined, null, '', 'Uncle']) {
      expect(detailRows({ ...REQUESTS.marine, patientRelationship }).map((f) => f.key)).not.toContain('relationship');
    }
  });
  test.each(['privatecharter', 'commercialair_stretcher', 'mortal', 'corporate', 'hospital', 'air'])('%s: the request details never show it', (key) => {
    const request = { ...base, serviceType: key, serviceKey: key, patientRelationship: 'Self', deceasedRelation: 'Father' };
    expect(detailRows(request).map((f) => f.key)).not.toContain('relationship');
  });
});

describe('localization (English, Hindi, Arabic, German, Japanese, Chinese)', () => {
  const KEYS = ['field_patient_relationship', 'err_patient_relationship', 'rd_rel_self', 'rd_rel_father', 'rd_rel_mother', 'rd_rel_brother', 'rd_rel_sister', 'rd_rel_spouse', 'rd_rel_son', 'rd_rel_daughter', 'rd_rel_friend', 'rd_rel_other', 'ph_select_patient_relation'];
  test('the six supported languages are exactly these', () => {
    expect(Object.keys(LANGUAGE_REGISTRY).filter(isSupportedLanguage).sort()).toEqual([...LANGS].sort());
  });
  test.each(LANGS)('%s: the label, the ten options, the placeholder and the required message all exist and are real text', (lang) => {
    for (const key of KEYS) {
      const value = I18N[lang][key];
      expect({ lang, key, ok: typeof value === 'string' && value.trim().length > 0 && value !== key }).toEqual({ lang, key, ok: true });
    }
  });
  test.each(LANGS.filter((l) => l !== 'EN'))('%s: the new label, message and "Self" are translated, not English copies', (lang) => {
    for (const key of ['field_patient_relationship', 'err_patient_relationship', 'rd_rel_self']) expect({ lang, key, same: I18N[lang][key] === I18N.EN[key] }).toEqual({ lang, key, same: false });
  });
  test('English reads exactly as approved', () => {
    expect(I18N.EN.field_patient_relationship).toBe('Relationship to Patient');
    expect(I18N.EN.err_patient_relationship).toBe('Please select the relationship to the patient.');
    expect(I18N.EN.rd_rel_self).toBe('Self');
  });
  test('a language that has no entry falls back to English, never to the key', () => {
    const partial = { EN: I18N.EN, HI: { ...I18N.HI } };
    delete partial.HI.rd_rel_self;
    delete partial.HI.err_patient_relationship;
    expect(translate(partial, 'HI', 'rd_rel_self')).toBe('Self');
    expect(translate(partial, 'HI', 'err_patient_relationship')).toBe('Please select the relationship to the patient.');
    expect(translate(partial, 'HI', 'field_patient_relationship')).toBe(I18N.HI.field_patient_relationship);
  });
  test('the server\'s refusal of the field is labelled in the person\'s language', () => {
    expect(FIELD_LABEL_KEYS.patientRelationship).toBe('field_patient_relationship');
  });
  test('Arabic: the layout still mirrors (the field uses the shared Select and Anchor, with no left/right of its own)', () => {
    expect(isRtlLanguage('AR')).toBe(true);
    expect(isRtlLanguage('EN')).toBe(false);
    expect(read('components/request/PatientRelationshipField.js')).not.toMatch(/\b(left|right|marginLeft|marginRight|paddingLeft|paddingRight|textAlign)\b/);
    expect(read('app/_layout.js')).toMatch(/direction: isRTL \? 'rtl' : 'ltr'/);
  });
});
