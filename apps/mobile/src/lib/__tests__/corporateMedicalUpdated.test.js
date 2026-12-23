/* global describe, test, expect, __dirname */
const fs = require('fs');
const path = require('path');
const {
  PROGRAMME_KEYS,
  PROGRAMME_LABELS,
  LEGACY_PROGRAMME_LABELS,
  corporateStep1Problems,
  buildCorporatePayload,
  corporateFieldsOf,
  corporateFromRequest,
  programmeNames,
} = require('../corporateMedical');
const { reviewView, FORM_FIELDS, NOT_SHOWN } = require('../reviewView');
const { detailsView } = require('../requestDetailsView');
const backendValidation = require('../../../../../backend/src/modules/requests/corporate-medical.validation');

const step1Source = fs.readFileSync(path.join(__dirname, '../../components/request/CorporateStep1.js'), 'utf8').replace(/\r\n/g, '\n');

const EXPECTED_PROGRAMMES = [
  ['ambulance', 'Ambulance'],
  ['teleconsultation', 'Teleconsultation'],
  ['second_opinion', 'Second Opinion'],
  ['hospital_assistance', 'Hospital Assistance'],
  ['home_healthcare', 'Home Healthcare'],
  ['specialist_consultation', 'Specialist Consultation'],
  ['diagnostic_test', 'Diagnostic Test'],
  ['hmr', 'HMR'],
];

const futureDate = () => {
  const d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const validDraft = (extra = {}) => ({
  service: 'corporate',
  corpCompany: 'Acme Industries Pvt Ltd',
  name: 'Asha Nair',
  gender: 'Female',
  cc: '+91',
  phone: '9876543210',
  phoneCountry: 'IN',
  corpProgrammes: ['ambulance'],
  date: futureDate(),
  corpOfficeAddress: '123 MG Road, Bengaluru',
  corpAny: 'Two doctors on site.',
  corpSpecial: '',
  ...extra,
});

describe('Corporate Medical Solutions updated form & contract', () => {
  test('defines the exact eight programmes and matches backend validation', () => {
    expect(PROGRAMME_KEYS).toEqual(EXPECTED_PROGRAMMES.map(([k]) => k));
    expect(PROGRAMME_KEYS.map((k) => PROGRAMME_LABELS[k])).toEqual(EXPECTED_PROGRAMMES.map(([, v]) => v));
    expect(backendValidation.PROGRAMME_KEYS).toEqual(PROGRAMME_KEYS);
    expect(backendValidation.PROGRAMMES).toEqual(PROGRAMME_LABELS);
  });

  test('CorporateStep1 removes No. of Employees and Office Country, renames Service Required Location, and uses single-select Select', () => {
    expect(step1Source).not.toContain('corpEmployees');
    expect(step1Source).not.toContain('corp_employees');
    expect(step1Source).not.toContain('corpOfficeCountry');
    expect(step1Source).not.toContain('corp_office_country');
    expect(step1Source).toContain('<Select');
    expect(step1Source).toContain("placeholder={text('corp_programmes_placeholder')}");
    expect(step1Source).toContain("onChange={(key) => updateDraft({ corpProgrammes: key ? [key] : [] })}");
    expect(step1Source).not.toContain('<MultiSelect');
    expect(step1Source).not.toContain('<ChoiceChips');
  });

  test('selecting Ambulance, Teleconsultation, and replacing with HMR retains only one programme', () => {
    expect(buildCorporatePayload(validDraft({ corpProgrammes: ['ambulance'] })).programmes).toEqual(['ambulance']);
    expect(buildCorporatePayload(validDraft({ corpProgrammes: ['teleconsultation'] })).programmes).toEqual(['teleconsultation']);
    expect(buildCorporatePayload(validDraft({ corpProgrammes: ['hmr'] })).programmes).toEqual(['hmr']);
    expect(buildCorporatePayload(validDraft({ corpProgrammes: ['teleconsultation', 'hmr'] })).programmes).toEqual(['teleconsultation']);
  });

  test('validation and payload omit employeeCount and officeCountry and pass backend validateCorporateRequest', () => {
    const draft = validDraft();
    expect(corporateStep1Problems(draft).every(([, bad]) => !bad)).toBe(true);
    const payload = buildCorporatePayload(draft);
    expect(payload).not.toHaveProperty('employeeCount');
    expect(payload).not.toHaveProperty('officeCountry');
    expect(payload.programmes).toEqual(['ambulance']);

    const { data, error } = backendValidation.validateCorporateRequest(payload);
    expect(error).toBeUndefined();
    expect(data.employeeCount).toBeNull();
    expect(data.country).toBe('');
    expect(data.origin).toBe('123 MG Road, Bengaluru');
    expect(data.selectedProgrammes).toEqual(['ambulance']);
  });

  test('reviewView and requestDetailsView omit removed fields and show Service Required Location', () => {
    expect(FORM_FIELDS.corporate).not.toHaveProperty('corpEmployees');
    expect(FORM_FIELDS.corporate).not.toHaveProperty('corpOfficeCountry');
    expect(NOT_SHOWN).toEqual(expect.arrayContaining(['corpEmployees', 'corpOfficeCountry', 'corpOfficeCountryIso']));

    const review = reviewView(validDraft(), { key: 'corporate', title: 'Corporate Medical Solutions' }, (k) => k);
    const patientKeys = review.patient.fields.map((f) => f.key);
    expect(patientKeys).not.toContain('employees');
    expect(patientKeys).not.toContain('officeCountry');
    expect(review.patient.fields.find((f) => f.key === 'officeAddress').label).toBe('Service Required Location');
    expect(review.medical.details.find((f) => f.key === 'programmes').value).toBe('Ambulance');

    const storedNew = {
      id: 1,
      referenceNumber: 'CASE-1001',
      status: 'submitted',
      serviceKey: 'corporate',
      serviceType: 'Corporate Medical Solutions',
      companyName: 'Acme Industries Pvt Ltd',
      employeeCount: null,
      selectedProgrammes: ['ambulance', 'diagnostic_test', 'hmr'],
      patientName: 'Asha Nair',
      patientGender: 'Female',
      patientContact: '+91 98765 43210',
      preferredDate: futureDate(),
      origin: '123 MG Road, Bengaluru',
      country: '',
      description: null,
      createdAt: new Date().toISOString(),
    };
    expect(corporateFieldsOf(storedNew).ok).toBe(true);
    expect(corporateFromRequest(storedNew, (k) => k).employees).toBe('');
    const details = detailsView(storedNew, (k) => k);
    expect(details.patient.fields.map((f) => f.key)).not.toContain('employees');
    expect(details.patient.fields.map((f) => f.key)).not.toContain('officeCountry');
    expect(details.patient.fields.find((f) => f.key === 'officeAddress').label).toBe('Service Required Location');
  });

  test('historical corporate requests with employeeCount, officeCountry, and legacy programme keys still display', () => {
    const legacyKeys = Object.keys(LEGACY_PROGRAMME_LABELS);
    expect(programmeNames(['doctor', 'nurse'], (k) => k)).toEqual(['Doctor', 'Nurse']);
    const storedOld = {
      id: 2,
      referenceNumber: 'CASE-1002',
      status: 'submitted',
      serviceKey: 'corporate',
      serviceType: 'Corporate Medical Solutions',
      companyName: 'Old Corp',
      employeeCount: 250,
      selectedProgrammes: legacyKeys.slice(0, 2),
      patientName: 'Ravi Kumar',
      patientGender: 'Male',
      patientContact: '+91 98765 43210',
      preferredDate: futureDate(),
      origin: 'Old Office',
      country: 'India',
      description: null,
      createdAt: new Date().toISOString(),
    };
    expect(corporateFieldsOf(storedOld).ok).toBe(true);
    const details = detailsView(storedOld, (k) => k);
    expect(details.patient.fields.find((f) => f.key === 'employees').value).toBe('250');
    expect(details.medical.details.find((f) => f.key === 'programmes').value).toBe('Doctor, Nurse');
  });
});
