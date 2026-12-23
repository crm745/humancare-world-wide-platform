/* global describe, test, expect */
const {
  PROGRAMMES,
  PROGRAMME_KEYS,
  validateCorporateRequest,
  corporateFieldsOf,
  isNewCorporateFormat,
} = require('../../src/modules/requests/corporate-medical.validation');
const { buildSummaryModel } = require('../../src/modules/requests/pdf/summary-model');

const futureDate = () => {
  const d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};

const validBody = (extra = {}) => ({
  serviceType: 'Corporate Medical Solutions',
  serviceKey: 'corporate',
  companyName: 'Acme Industries Pvt Ltd',
  patientName: 'Asha Nair',
  patientGender: 'Female',
  patientContact: '+919876543210',
  preferredDate: futureDate(),
  utcOffsetMinutes: 330,
  officeAddress: '123 MG Road, Bengaluru',
  programmes: ['ambulance', 'teleconsultation', 'hmr'],
  ...extra,
});

describe('Corporate Medical Solutions backend validation & PDF (updated)', () => {
  test('accepts all eight new programme options without employeeCount or officeCountry', () => {
    expect(PROGRAMME_KEYS).toEqual([
      'ambulance',
      'teleconsultation',
      'second_opinion',
      'hospital_assistance',
      'home_healthcare',
      'specialist_consultation',
      'diagnostic_test',
      'hmr',
    ]);
    const { data, error } = validateCorporateRequest(validBody({ programmes: PROGRAMME_KEYS }));
    expect(error).toBeUndefined();
    expect(data.employeeCount).toBeNull();
    expect(data.country).toBe('');
    expect(data.origin).toBe('123 MG Road, Bengaluru');
    expect(data.selectedProgrammes).toEqual(PROGRAMME_KEYS);
  });

  test('rejects empty programmes or unknown programme keys', () => {
    expect(validateCorporateRequest(validBody({ programmes: [] })).error).toMatch(/programmes must list at least one/);
    expect(validateCorporateRequest(validBody({ programmes: ['unknown'] })).error).toMatch(/programmes must only hold/);
  });

  test('requires Service Required Location (officeAddress)', () => {
    expect(validateCorporateRequest(validBody({ officeAddress: '   ' })).error).toMatch(/officeAddress is required/);
  });

  test('isNewCorporateFormat and PDF summary work when employeeCount is null and country is empty', () => {
    const row = {
      id: 1,
      referenceNumber: 'CASE-1001',
      status: 'submitted',
      serviceKey: 'corporate',
      serviceType: 'Corporate Medical Solutions',
      companyName: 'Acme Industries Pvt Ltd',
      employeeCount: null,
      selectedProgrammes: ['ambulance', 'hmr'],
      patientName: 'Asha Nair',
      patientGender: 'Female',
      patientContact: '+91 98765 43210',
      preferredDate: new Date(`${futureDate()}T00:00:00.000Z`),
      origin: '123 MG Road, Bengaluru',
      country: '',
      description: null,
      createdAt: new Date(),
    };
    expect(isNewCorporateFormat(row)).toBe(true);
    expect(corporateFieldsOf(row).programmes).toEqual(['ambulance', 'hmr']);

    const pdf = buildSummaryModel(row);
    const rows = pdf.sections.flatMap((s) => s.rows);
    expect(rows.some((r) => r.label === 'No. of Employees:')).toBe(false);
    expect(rows.some((r) => r.label === 'Office Country:')).toBe(false);
    expect(rows.find((r) => r.label === 'Service Required Location:').value).toBe('123 MG Road, Bengaluru');
    expect(rows.find((r) => r.label === 'Programmes:').value).toBe(`${PROGRAMMES.ambulance}, ${PROGRAMMES.hmr}`);
  });

  test('historical corporate rows with legacy programmes and employeeCount still parse', () => {
    const legacyRow = {
      id: 2,
      referenceNumber: 'CASE-1002',
      status: 'submitted',
      serviceKey: 'corporate',
      serviceType: 'Corporate Medical Solutions',
      companyName: 'Legacy Corp',
      employeeCount: 250,
      selectedProgrammes: ['doctor', 'nurse'],
      patientName: 'Ravi Kumar',
      patientGender: 'Male',
      patientContact: '+91 98765 43210',
      preferredDate: new Date(`${futureDate()}T00:00:00.000Z`),
      origin: 'Old Address',
      country: 'India',
      description: null,
      createdAt: new Date(),
    };
    expect(isNewCorporateFormat(legacyRow)).toBe(true);
    const pdf = buildSummaryModel(legacyRow);
    const rows = pdf.sections.flatMap((s) => s.rows);
    expect(rows.find((r) => r.label === 'No. of Employees:').value).toBe('250');
    expect(rows.find((r) => r.label === 'Office Country:').value).toBe('India');
    expect(rows.find((r) => r.label === 'Programmes:').value).toBe('Doctor, Nurse');
  });
});
