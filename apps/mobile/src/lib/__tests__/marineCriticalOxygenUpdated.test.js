import fs from 'fs';
import path from 'path';
import {
  CRITICAL_LEVEL_KEYS,
  buildMarinePayload,
  marineFromRequest,
  marineOxygenProblem,
  marineStep2Problems,
  marineText,
} from '../marineMedicalSafety';
import { buildPrivateCharterPayload } from '../privateCharter';
import { reviewView } from '../reviewView';
import { detailsView } from '../requestDetailsView';
import { PROGRAMME_KEYS } from '../corporateMedical';

const t = (key, values) => {
  if (key === 'answer_yes') return 'Yes';
  if (key === 'answer_no') return 'No';
  if (key === 'equip_oxygen') return 'Oxygen';
  if (key === 'equip_oxygen_lpm') return `Oxygen (${values?.n} LPM)`;
  if (key === 'crit_icu') return 'ICU';
  return values ? `${key}:${JSON.stringify(values)}` : key;
};

describe('Marine Critical Level (Minor/Major), global optional Oxygen, and Programmes dropdown', () => {
  test('Marine CRITICAL_LEVEL_KEYS contains only Minor and Major', () => {
    expect(CRITICAL_LEVEL_KEYS).toEqual(['crit_minor', 'crit_major']);
    expect(marineText(t, 'crit_minor')).toBe('Minor');
    expect(marineText(t, 'crit_major')).toBe('Major');

    const marineStep2 = fs.readFileSync(path.join(__dirname, '../../components/request/MarineStep2.js'), 'utf8');
    expect(marineStep2).toContain('CRITICAL_LEVEL_KEYS.map((key) => ({ value: key, label: marineText(t, key) }))');
    expect(marineStep2).not.toContain('marine_oxygen_unanswered');
    expect(marineStep2).toContain('clearable columns={2} label={marineText(t, \'marine_oxygen\')}');
  });

  test('Marine Oxygen is optional when unanswered, preserves Yes/No + LPM validation', () => {
    expect(marineOxygenProblem({ marineOxygen: '' })).toBeNull();
    expect(marineOxygenProblem({ marineOxygen: 'no' })).toBeNull();
    expect(marineOxygenProblem({ marineOxygen: 'yes', oxygenLpm: '' })).toBe('lpm_required');
    expect(marineOxygenProblem({ marineOxygen: 'yes', oxygenLpm: '4' })).toBeNull();

    const problemsUnanswered = marineStep2Problems({ date: '', desc: '', marineOxygen: '', oxygenLpm: '' });
    expect(problemsUnanswered.filter(([, bad]) => bad)).toEqual([]);

    const payload = buildMarinePayload({
      serviceScope: 'domestic',
      name: 'Rajesh Sharma',
      age: '40',
      gender: 'Male',
      countryIso: 'IN',
      marineDestCountryIso: 'IN',
      cc: '+91',
      phone: '9876543210',
      location: 'Mumbai',
      dest: 'Chennai',
      marineCare: ['crit_minor', 'crit_major'],
      marineOxygen: '',
    }, new Date('2026-06-01T10:00:00Z'));
    expect(payload.careLevel).toBe('crit_minor,crit_major');
    expect(payload.equipOxygen).toBeUndefined();
    expect(payload.equipOxygenLpm).toBeUndefined();
  });

  test('Private Charter Oxygen is optional in step2.js and payload', () => {
    const step2 = fs.readFileSync(path.join(__dirname, '../../app/request/step2.js'), 'utf8');
    expect(step2).toContain("['oxygen', !organ && draft.oxygenRequired === true && !isOxygenFlow(draft.oxygenFlowLpm)]");
    expect(step2).toContain("clearable columns={2} label={t('req_oxygen_required')}");

    const payload = buildPrivateCharterPayload({
      service: 'privatecharter',
      name: 'Asha Nair',
      age: '35',
      gender: 'Female',
      cc: '+91',
      phone: '9876543210',
      countryIso: 'IN',
      originCity: { geonameId: 1275339 },
      destCity: { geonameId: 1273294 },
      travelType: 'patient_transfer',
      criticalLevel: ['icu'],
      oxygenRequired: null,
      oxygenFlowLpm: '',
    });
    expect(payload.oxygenRequired).toBeUndefined();
    expect(payload.oxygenFlowLpm).toBeUndefined();
  });

  test('reviewView and detailsView show Minor/Major and keep historical Marine keys working', () => {
    const rv = reviewView({
      service: 'marine',
      serviceScope: 'domestic',
      name: 'Rajesh Sharma',
      age: '40',
      gender: 'Male',
      country: 'India',
      marineDestCountry: 'India',
      cc: '+91',
      phone: '9876543210',
      location: 'Mumbai',
      dest: 'Chennai',
      marineCare: ['crit_minor'],
      marineOxygen: '',
    }, { key: 'marine', title: 'Marine Medical Safety' }, t);
    const critRow = rv.medical.details.find((r) => r.key === 'criticalLevel');
    expect(critRow.value).toBe('Minor');

    const legacy = marineFromRequest({
      serviceKey: 'marine',
      transferScope: 'domestic',
      description: 'Marine Medical Safety v1 (history 0)',
      careLevel: 'crit_icu',
      equipOxygen: null,
    }, t);
    expect(legacy.levels).toBe('ICU');
    expect(legacy.oxygen).toBeNull();

    const dv = detailsView({
      serviceKey: 'marine',
      serviceType: 'Marine Medical Safety',
      transferScope: 'domestic',
      patientName: 'Rajesh Sharma',
      patientAge: 40,
      patientGender: 'Male',
      country: 'India',
      patientContact: '+919876543210',
      origin: 'Mumbai',
      destination: 'Chennai',
      careLevel: 'crit_major',
      description: 'Marine Medical Safety v1 (history 0)',
      equipOxygen: null,
    }, t);
    expect(dv.medical.details.find((r) => r.key === 'criticalLevel').value).toBe('Major');
  });

  test('CorporateStep1 Programmes uses single-select Select dropdown with immediate close and all 8 options', () => {
    expect(PROGRAMME_KEYS).toHaveLength(8);
    const corpStep1 = fs.readFileSync(path.join(__dirname, '../../components/request/CorporateStep1.js'), 'utf8');
    expect(corpStep1).toContain('<Select');
    expect(corpStep1).toContain('onChange={(key) => updateDraft({ corpProgrammes: key ? [key] : [] })}');

    const widgets = fs.readFileSync(path.join(__dirname, '../../components/widgets.js'), 'utf8');
    expect(widgets).toContain('onPress={() => { onChange(o); close(); }}');
  });
});
