/* global describe, test, expect, __dirname */
const fs = require('fs');
const path = require('path');
const {
  HOURS_KEYS,
  HOURS_LABEL_KEYS,
  LEVEL_KEYS,
  LEVEL_STORED,
  parseDurationDays,
  homeDurationProblem,
  homeStep2Problems,
  buildHomePayload,
  parseHomeDescription,
  homeCareFromRequest,
  homeText,
} = require('../homeHealthcare');
const { reviewView, FORM_FIELDS } = require('../reviewView');
const { detailsView } = require('../requestDetailsView');
const backend = require('../../../../../backend/src/modules/requests/home-healthcare.validation');

const step2Source = fs.readFileSync(path.join(__dirname, '../../components/request/HomeStep2.js'), 'utf8').replace(/\r\n/g, '\n');

const futureDate = () => {
  const d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const validDraft = (extra = {}) => ({
  service: 'homecare',
  name: 'Asha Nair',
  age: '61',
  gender: 'Female',
  country: 'India',
  cc: '+91',
  phone: '9876543210',
  homeAddress: '12 Lake View Road, Bengaluru',
  date: futureDate(),
  homeCaretakers: ['nurse'],
  homeCareHours: 'one_time',
  homeCareLevel: 'bedridden',
  homeDurationDays: '14',
  homeOxygen: 'no',
  oxygenLpm: '',
  desc: 'Post-surgery recovery',
  files: [],
  ...extra,
});

describe('Home Healthcare Step 2 updates (mobile)', () => {
  test('Care Level has only Bedridden and Moving; Care Requirement has 12 Hours, 24 Hours, and One Time', () => {
    expect(LEVEL_KEYS).toEqual(['bedridden', 'moving']);
    expect(LEVEL_STORED).toEqual({ bedridden: 'Bedridden', moving: 'Moving' });
    expect(HOURS_KEYS).toEqual(['12_hours', '24_hours', 'one_time']);
    expect(homeText((k) => k, HOURS_LABEL_KEYS.one_time)).toBe('One Time');
    expect(backend.LEVELS).toEqual({ bedridden: 'Bedridden', moving: 'Moving' });
    expect(backend.HOURS).toEqual({ '12_hours': '12 Hours', '24_hours': '24 Hours', one_time: 'One Time' });
  });

  test('HomeStep2 renders fields in required order with centered Care Requirement and Duration below Oxygen', () => {
    expect(step2Source).toContain("label={homeText(t, 'home_duration_label')}");
    expect(step2Source).toContain("placeholder={homeText(t, 'home_duration_placeholder')}");
    expect(step2Source).toContain("title={homeText(t, 'home_medical_history')}");
    expect(step2Source).toContain('clearable centerLastRow columns={2} label={t(\'field_care_requirement\')}');
    const order = ['id="hours"', 'id="level"', 'id="oxygen"', 'id="duration"', 'id="history"', 'id="files"'].map((marker) => step2Source.indexOf(marker));
    expect(order.every((i) => i > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(homeText((k) => k, 'home_medical_history')).toBe('Diagnosis / Medical History');
    expect(homeText((k) => k, 'home_duration_label')).toBe('Duration of Service Requirement (in days)');
  });

  test('Duration of Service Requirement accepts positive whole numbers and rejects 0, negative, decimals, and invalid text', () => {
    expect(parseDurationDays('1')).toBe(1);
    expect(parseDurationDays(' 14 ')).toBe(14);
    expect(parseDurationDays(30)).toBe(30);
    for (const bad of ['0', '-5', '1.5', 'abc', '12days', '', '   ', null, undefined, 0, -1, 2.5]) {
      expect(parseDurationDays(bad)).toBeNull();
    }
    expect(homeDurationProblem({ homeDurationDays: '' })).toBe('required');
    expect(homeDurationProblem({ homeDurationDays: '0' })).toBe('invalid');
    expect(homeDurationProblem({ homeDurationDays: '2.5' })).toBe('invalid');
    expect(homeDurationProblem({ homeDurationDays: '10' })).toBeNull();
    expect(homeStep2Problems(validDraft({ homeDurationDays: '' })).find(([id]) => id === 'duration')[1]).toBe(true);
    expect(homeStep2Problems(validDraft({ homeDurationDays: '10' })).find(([id]) => id === 'duration')[1]).toBe(false);
  });

  test('payload passes backend validateHomeRequest and displays on reviewView and detailsView', () => {
    const payload = buildHomePayload(validDraft());
    expect(payload.careRequirement).toBe('one_time');
    expect(payload.careLevel).toBe('bedridden');
    expect(payload.durationDays).toBe(14);

    const { data, error } = backend.validateHomeRequest(payload);
    expect(error).toBeUndefined();
    expect(data.careRequirement).toBe('one_time');
    expect(data.careLevel).toBe('Bedridden');
    expect(parseHomeDescription(data.description).care.durationDays).toBe(14);

    expect(FORM_FIELDS.home).toHaveProperty('homeDurationDays', 'medical');
    const review = reviewView(validDraft(), { key: 'homecare', title: 'Home Healthcare Services' }, (k) => k);
    expect(review.medical.conditionLabel).toBe('Diagnosis / Medical History');
    expect(review.medical.details.find((r) => r.key === 'duration').value).toBe('14 days');

    const stored = {
      id: 1,
      referenceNumber: 'REQ-1001',
      status: 'submitted',
      serviceKey: 'homecare',
      serviceType: 'Home Healthcare Services',
      patientName: 'Asha Nair',
      patientAge: 61,
      patientGender: 'Female',
      patientContact: '+91 98765 43210',
      country: 'India',
      preferredDate: futureDate(),
      caretakerTypes: 'nurse',
      careRequirement: 'one_time',
      careLevel: 'Bedridden',
      equipOxygen: false,
      description: data.description,
      createdAt: new Date().toISOString(),
    };
    const care = homeCareFromRequest(stored, (k) => k);
    expect(care.duration).toBe('14 days');
    const details = detailsView(stored, (k) => k);
    expect(details.medical.conditionLabel).toBe('Diagnosis / Medical History');
    expect(details.medical.details.find((r) => r.key === 'duration').value).toBe('14 days');
  });

  test('historical HHC requests with Full ICU / Semi ICU and no duration still parse and display', () => {
    const oldDesc = backend.composeHomeDescription({ address: 'Old Address', history: 'Old History' });
    const oldReq = {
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
      preferredDate: futureDate(),
      caretakerTypes: 'caretaker',
      careRequirement: '24_hours',
      careLevel: 'Full ICU',
      equipOxygen: false,
      description: oldDesc,
      createdAt: new Date().toISOString(),
    };
    const care = homeCareFromRequest(oldReq, (k) => k);
    expect(care.duration).toBeNull();
    expect(care.level).toBe('home_level_full_icu');
  });
});
