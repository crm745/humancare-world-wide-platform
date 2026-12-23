/* global describe, test, expect */
const {
  HOURS,
  LEVELS,
  validateHomeRequest,
  composeHomeDescription,
  parseHomeDescription,
  isNewHomeFormat,
} = require('../../src/modules/requests/home-healthcare.validation');
const { buildSummaryModel } = require('../../src/modules/requests/pdf/summary-model');

const futureDate = () => {
  const d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};

const validBody = (extra = {}) => ({
  serviceType: 'Home Healthcare Services',
  serviceKey: 'homecare',
  patientName: 'Asha Nair',
  patientAge: 61,
  patientGender: 'Female',
  country: 'India',
  patientContact: '+919876543210',
  homeAddress: '12 Lake View Road, Bengaluru',
  preferredDate: futureDate(),
  utcOffsetMinutes: 330,
  caretakerTypes: ['nurse'],
  careRequirement: 'one_time',
  careLevel: 'moving',
  durationDays: 10,
  equipOxygen: false,
  medicalHistory: 'Post-surgery recovery',
  ...extra,
});

describe('Home Healthcare backend validation & PDF (updated)', () => {
  test('accepts Bedridden/Moving, 12 Hours/24 Hours/One Time, and positive integer durationDays', () => {
    expect(LEVELS).toEqual({ bedridden: 'Bedridden', moving: 'Moving' });
    expect(HOURS).toEqual({ '12_hours': '12 Hours', '24_hours': '24 Hours', one_time: 'One Time' });

    for (const careLevel of ['bedridden', 'moving']) {
      for (const careRequirement of ['12_hours', '24_hours', 'one_time']) {
        const { data, error } = validateHomeRequest(validBody({ careLevel, careRequirement }));
        expect(error).toBeUndefined();
        expect(data.careLevel).toBe(LEVELS[careLevel]);
        expect(data.careRequirement).toBe(careRequirement);
        expect(parseHomeDescription(data.description).care.durationDays).toBe(10);
      }
    }
  });

  test('rejects old Care Level values and invalid durationDays', () => {
    expect(validateHomeRequest(validBody({ careLevel: 'full_icu' })).error).toMatch(/careLevel must be one of/);
    expect(validateHomeRequest(validBody({ careLevel: 'semi_icu' })).error).toMatch(/careLevel must be one of/);

    for (const bad of [undefined, null, '', '   ', 0, '0', -3, '-3', 2.5, '2.5', 'abc', '10 days']) {
      expect(validateHomeRequest(validBody({ durationDays: bad })).error).toMatch(/durationDays/);
    }
  });

  test('PDF summary prints Duration of Service Requirement and Diagnosis / Medical History', () => {
    const { data } = validateHomeRequest(validBody({ durationDays: 1 }));
    const row = {
      id: 1,
      referenceNumber: 'REQ-1001',
      status: 'submitted',
      ...data,
      preferredDate: new Date(`${futureDate()}T00:00:00.000Z`),
      createdAt: new Date(),
    };
    expect(isNewHomeFormat(row)).toBe(true);
    const pdf = buildSummaryModel(row);
    const rows = pdf.sections.flatMap((s) => s.rows);
    expect(rows.find((r) => r.label === 'Care Level:').value).toBe('Moving');
    expect(rows.find((r) => r.label === 'Care Requirement:').value).toBe('One Time');
    expect(rows.find((r) => r.label === 'Duration of Service Requirement (in days):').value).toBe('1 day');
    expect(rows.find((r) => r.label === 'Diagnosis / Medical History:').value).toBe('Post-surgery recovery');
  });

  test('historical HHC rows with Full ICU and no duration remain valid and render in PDF', () => {
    const desc = composeHomeDescription({
      care: {},
      address: 'Old Address',
      history: 'Old History',
    });
    const oldRow = {
      id: 2,
      referenceNumber: 'REQ-1002',
      status: 'submitted',
      serviceKey: 'homecare',
      serviceType: 'Home Healthcare Services',
      patientName: 'Ravi',
      patientAge: 70,
      patientGender: 'Male',
      patientContact: '+91 98765 43210',
      country: 'India',
      preferredDate: new Date(`${futureDate()}T00:00:00.000Z`),
      caretakerTypes: 'caretaker',
      careRequirement: '24_hours',
      careLevel: 'Full ICU',
      equipOxygen: false,
      description: desc,
      createdAt: new Date(),
    };
    expect(isNewHomeFormat(oldRow)).toBe(true);
    const pdf = buildSummaryModel(oldRow);
    const rows = pdf.sections.flatMap((s) => s.rows);
    expect(rows.find((r) => r.label === 'Care Level:').value).toBe('Full ICU');
    expect(rows.some((r) => r.label === 'Duration of Service Requirement (in days):')).toBe(false);
  });
});
