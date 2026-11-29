/* global describe, test, expect */
// The Commercial Air Ambulance (Stretcher / Wheelchair) Deal mapper for the actual pipeline (Category 0). Pure: no network, no database, no Bitrix call.
const { buildActualCommercialFields, REQUIRED_SERVICE_OPTION, COMMERCIAL_FIELD } = require('../../src/modules/bitrix/bitrix-deal-commercial');
const { buildActualPrivateCharterFields } = require('../../src/modules/bitrix/bitrix-deal-actual');
const { DealMappingError, FIELD, EQUIPMENT_OPTION } = require('../../src/modules/bitrix/bitrix-deal');
const { ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');

const CASE = { referenceNumber: 'REQ-1301', patientName: 'Case Name' };
const REQUEST = {
  serviceKey: 'commercialair_stretcher', patientName: 'Asha Rao', patientAge: 54, patientGender: 'Female', patientContact: '+91 98123 45678',
  origin: 'Mumbai', destination: 'Dubai', country: 'United Arab Emirates', preferredDate: new Date('2026-12-05T00:00:00Z'),
  description: 'Post-angioplasty, stable.', careLevel: 'crit_icu,crit_ecmo', equipOxygen: true, equipOxygenLpm: 2.5, equipCardiacMonitor: false, urgency: 'urgent_24h',
};
const build = (over = {}, config) => buildActualCommercialFields(CASE, { ...REQUEST, ...over }, config);
const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e instanceof DealMappingError ? e.code : `other:${e.message}`; } };

const REQUIRED_SERVICE = 'UF_CRM_6A2FB92FE1881';
const URGENCY = 'UF_CRM_1794831027';
const REQUIRED_ON_BOARD = 'UF_CRM_1794830302';
const OXYGEN_REQUIRED_OLD = 'UF_CRM_1795171108'; // the Yes/No list, no longer written for Commercial
const CARDIAC_BOOLEAN_OLD = 'UF_CRM_1794548136025'; // the Boolean, no longer written for Commercial

describe('Commercial Stretcher and Wheelchair', () => {
  test('a Stretcher request maps every approved field into category 0, stage NEW', () => {
    expect(build()).toEqual({
      TITLE: 'REQ-1301', CATEGORY_ID: 0, STAGE_ID: 'NEW', UF_CRM_1795176618: 'REQ-1301', [REQUIRED_SERVICE]: [2848],
      UF_CRM_1795169868: 'Asha Rao', UF_CRM_1795169999: 54, UF_CRM_1795170359: 6040, UF_CRM_1795170760: 'Mumbai', UF_CRM_1795170810: 'Dubai',
      UF_CRM_1795171275: 'United Arab Emirates', UF_CRM_1795171315: '+919812345678', UF_CRM_1795171360: '2026-12-05', UF_CRM_1795170937: 'Post-angioplasty, stable.',
      UF_CRM_1795171046: [6048, 6054], [URGENCY]: 6020, [REQUIRED_ON_BOARD]: [6006], UF_CRM_1795615823: 2.5,
    });
  });
  test('a Wheelchair request differs only in the Required Service option', () => {
    const wheelchair = build({ serviceKey: 'commercialair_wheelchair' });
    expect(wheelchair[REQUIRED_SERVICE]).toEqual([2850]);
    expect({ ...wheelchair, [REQUIRED_SERVICE]: [2848] }).toEqual(build());
  });
  test('the Required Service options are the Deal ids, never the Lead ids', () => {
    expect(REQUIRED_SERVICE_OPTION).toEqual({ commercialair_stretcher: 2848, commercialair_wheelchair: 2850 });
    expect(JSON.stringify(build())).not.toMatch(/2824|2826/);
  });
});

describe('unsupported services are refused before anything is built', () => {
  test.each([['privatecharter'], ['commercialair'], ['ground'], ['air'], [''], [undefined], [null], ['constructor']])('serviceKey %p', (serviceKey) => {
    expect(codeOf(() => build({ serviceKey }))).toBe('service_not_mapped');
  });
  test('a missing Case or request is refused', () => {
    expect(codeOf(() => buildActualCommercialFields(null, REQUEST))).toBe('missing_input');
    expect(codeOf(() => buildActualCommercialFields(CASE, null))).toBe('missing_input');
  });
  test('the reference must be exact', () => {
    expect(codeOf(() => buildActualCommercialFields({ referenceNumber: ' CASE-1 ' }, REQUEST))).toBe('reference_invalid');
  });
});

describe('patient age (0 to 129)', () => {
  test.each([[0], [1], [54], [129]])('%p is accepted and sent as a number', (patientAge) => {
    expect(build({ patientAge })[ACTUAL_FIELD.PATIENT_AGE]).toBe(patientAge);
  });
  test.each([[-1], [130], [1.5], ['54'], [NaN]])('%p is refused', (patientAge) => {
    expect(codeOf(() => build({ patientAge }))).toBe('age_invalid');
  });
  test('a missing age is left out', () => {
    expect(build({ patientAge: null })).not.toHaveProperty(ACTUAL_FIELD.PATIENT_AGE);
  });
});

describe('country', () => {
  test('the full country name is kept exactly, not shortened to a code', () => {
    expect(build({ country: 'United Arab Emirates' })[ACTUAL_FIELD.COUNTRY]).toBe('United Arab Emirates');
    expect(build({ country: 'India' })[ACTUAL_FIELD.COUNTRY]).toBe('India');
  });
  test('a missing country is left out', () => {
    expect(build({ country: null })).not.toHaveProperty(ACTUAL_FIELD.COUNTRY);
  });
});

describe('contact number (E.164 for Bitrix only)', () => {
  test.each([['+91 98123 45678', '+919812345678'], ['+919812345678', '+919812345678'], ['+971 50 123 4567', '+971501234567']])('%p -> %p', (patientContact, expected) => {
    expect(build({ patientContact })[ACTUAL_FIELD.CONTACT_NUMBER]).toBe(expected);
  });
  test.each([['98123 45678'], ['+91 12345'], ['abc'], ['+'], [12345]])('%p is refused', (patientContact) => {
    expect(codeOf(() => build({ patientContact }))).toBe('mobile_not_e164');
  });
  test('a missing number is left out', () => {
    expect(build({ patientContact: null })).not.toHaveProperty(ACTUAL_FIELD.CONTACT_NUMBER);
  });
});

describe('care level -> Critical Level', () => {
  test('each key maps to its option id', () => {
    expect(build({ careLevel: 'crit_icu' })[ACTUAL_FIELD.CRITICAL_LEVEL]).toEqual([6048]);
    expect(build({ careLevel: 'crit_ventilated' })[ACTUAL_FIELD.CRITICAL_LEVEL]).toEqual([6050]);
    expect(build({ careLevel: 'crit_tracheostomy' })[ACTUAL_FIELD.CRITICAL_LEVEL]).toEqual([6052]);
    expect(build({ careLevel: 'crit_ecmo' })[ACTUAL_FIELD.CRITICAL_LEVEL]).toEqual([6054]);
  });
  test('several are kept, in the form order whatever order they arrive in', () => {
    expect(build({ careLevel: 'crit_ecmo,crit_icu' })[ACTUAL_FIELD.CRITICAL_LEVEL]).toEqual([6048, 6054]);
    expect(build({ careLevel: 'crit_icu,crit_ventilated,crit_tracheostomy,crit_ecmo' })[ACTUAL_FIELD.CRITICAL_LEVEL]).toEqual([6048, 6050, 6052, 6054]);
  });
  test('a missing care level is left out', () => {
    expect(build({ careLevel: null })).not.toHaveProperty(ACTUAL_FIELD.CRITICAL_LEVEL);
  });
  test.each([['care_icu'], ['icu'], ['crit_icu,crit_icu'], ['crit_icu,nonsense'], [['crit_icu']]])('%p is refused, not guessed', (careLevel) => {
    expect(codeOf(() => build({ careLevel }))).toBe('critical_level_unknown');
  });
  test('the Private Charter-style Care Level list is never written', () => {
    expect(build()).not.toHaveProperty('UF_CRM_1794548015097');
  });
  describe('every supported key must have a valid Critical Level option', () => {
    const GOOD = { icu: 6048, ventilated: 6050, tracheostomy: 6052, ecmo: 6054 };
    const withTable = (CRITICAL_LEVEL, careLevel = 'crit_icu') => build({ careLevel }, { options: { CRITICAL_LEVEL } });
    test('the supplied table is used, and the approved ids are unchanged', () => {
      expect(withTable(GOOD, 'crit_icu,crit_ecmo')[ACTUAL_FIELD.CRITICAL_LEVEL]).toEqual([6048, 6054]);
      expect(build({ careLevel: 'crit_icu,crit_ventilated,crit_tracheostomy,crit_ecmo' })[ACTUAL_FIELD.CRITICAL_LEVEL]).toEqual([6048, 6050, 6052, 6054]);
    });
    test.each([['ecmo'], ['icu'], ['ventilated'], ['tracheostomy']])('a table without %p is refused (enum_pending), even when that key is not chosen', (missing) => {
      const { [missing]: _removed, ...table } = GOOD;
      expect(codeOf(() => withTable(table, 'crit_icu'))).toBe('enum_pending');
    });
    test.each([[undefined], [null], ['6054'], [NaN], [6054.5], [{}], [[]]])('an option id of %p is refused, never put in the payload', (bad) => {
      expect(codeOf(() => withTable({ ...GOOD, ecmo: bad }, 'crit_ecmo'))).toBe('enum_pending');
    });
    test('an empty table is refused, and no care level means no check', () => {
      expect(codeOf(() => withTable({}))).toBe('enum_pending');
      expect(build({ careLevel: null }, { options: { CRITICAL_LEVEL: {} } })).not.toHaveProperty(ACTUAL_FIELD.CRITICAL_LEVEL);
    });
  });
});

describe('a null or malformed configuration', () => {
  test.each([[null], [undefined], [0], [''], ['text'], [[]], [{}], [{ options: null }], [{ options: {} }], [{ options: { CRITICAL_LEVEL: null } }]])('config %p gives the normal payload, never a TypeError', (config) => {
    expect(build({}, config)).toEqual(build());
  });
  test('a failing mapping with a null config is still a controlled DealMappingError', () => {
    for (const over of [{ urgency: 'asap' }, { careLevel: 'bad' }, { patientAge: 200 }, { serviceKey: 'ground' }]) {
      expect(codeOf(() => build(over, null))).not.toMatch(/^other:/);
    }
  });
});

describe('Required on Board (UF_CRM_1794830302): Oxygen 6006, Cardiac Monitor 6008', () => {
  const selected = (equipOxygen, equipCardiacMonitor) => build({ equipOxygen, equipCardiacMonitor, equipOxygenLpm: 4 })[REQUIRED_ON_BOARD];
  test('Oxygen only -> [6006], and its flow rate is sent', () => {
    expect(selected(true, false)).toEqual([6006]);
    expect(build({ equipOxygen: true, equipCardiacMonitor: false, equipOxygenLpm: 4 })[COMMERCIAL_FIELD.OXYGEN_FLOW_LPM]).toBe(4);
  });
  test('Cardiac Monitor only -> [6008], and no flow rate is sent', () => {
    const fields = build({ equipOxygen: false, equipCardiacMonitor: true, equipOxygenLpm: 4 });
    expect(fields[REQUIRED_ON_BOARD]).toEqual([6008]);
    expect(fields).not.toHaveProperty(COMMERCIAL_FIELD.OXYGEN_FLOW_LPM);
  });
  test('both -> [6006, 6008], always in that order', () => {
    expect(selected(true, true)).toEqual([6006, 6008]);
  });
  test('neither selected: the field is omitted, never an empty array', () => {
    for (const [oxygen, cardiac] of [[false, false], [null, null], [undefined, undefined], [false, null], [null, false]]) {
      const fields = build({ equipOxygen: oxygen, equipCardiacMonitor: cardiac, equipOxygenLpm: 4 });
      expect(fields).not.toHaveProperty(REQUIRED_ON_BOARD);
      expect(JSON.stringify(fields)).not.toContain('[]');
      expect(fields).not.toHaveProperty(COMMERCIAL_FIELD.OXYGEN_FLOW_LPM);
    }
  });
  test('false, null and undefined each leave their option out', () => {
    for (const unselected of [false, null, undefined]) {
      expect(selected(true, unselected)).toEqual([6006]);
      expect(selected(unselected, true)).toEqual([6008]);
    }
  });
  test('the ids are plain numbers, from the pinned equipment table', () => {
    expect(selected(true, true).every((id) => typeof id === 'number')).toBe(true);
    expect(selected(true, true)).toEqual([EQUIPMENT_OPTION.equipOxygen, EQUIPMENT_OPTION.equipCardiacMonitor]);
  });
  test('the Ventilator option (6010) is never sent, even when a Ventilator is supplied', () => {
    expect(EQUIPMENT_OPTION.equipVentilator).toBe(6010);
    for (const equipVentilator of [true, false, null, undefined]) {
      expect(build({ equipOxygen: true, equipCardiacMonitor: true, equipVentilator })[REQUIRED_ON_BOARD]).toEqual([6006, 6008]);
      expect(JSON.stringify(build({ equipOxygen: false, equipCardiacMonitor: false, equipVentilator }))).not.toContain('6010');
    }
  });
  test('the old Oxygen Required (Yes/No) and Cardiac Boolean fields are never sent', () => {
    for (const [oxygen, cardiac] of [[true, true], [true, false], [false, true], [false, false], [null, null]]) {
      const fields = build({ equipOxygen: oxygen, equipCardiacMonitor: cardiac, equipOxygenLpm: 4 });
      expect(fields).not.toHaveProperty(OXYGEN_REQUIRED_OLD);
      expect(fields).not.toHaveProperty(CARDIAC_BOOLEAN_OLD);
    }
  });
  test('the field comes from the shared pinned constants', () => {
    expect(FIELD.REQUIRED_ON_BOARD).toBe(REQUIRED_ON_BOARD);
    expect(EQUIPMENT_OPTION).toMatchObject({ equipOxygen: 6006, equipCardiacMonitor: 6008 });
  });
});

describe('Oxygen Flow Rate (LPM): decimal field, one decimal place, never changed', () => {
  test.each([[0.5], [1], [2.5], [4], [7.5], [15]])('%p is sent exactly as given, as a number', (equipOxygenLpm) => {
    const sent = build({ equipOxygenLpm })[COMMERCIAL_FIELD.OXYGEN_FLOW_LPM];
    expect(sent).toBe(equipOxygenLpm);
    expect(typeof sent).toBe('number');
  });
  test.each([[0], [-1], [15.5], [16], [2.55], [0.25], ['4'], [NaN], [Infinity], [null], [undefined], [true]])('%p is refused while Oxygen is Yes', (equipOxygenLpm) => {
    expect(codeOf(() => build({ equipOxygenLpm }))).toBe('oxygen_flow_invalid');
  });
  test('the Commercial decimal field is used, and the Private Charter integer field never is', () => {
    expect(COMMERCIAL_FIELD.OXYGEN_FLOW_LPM).toBe('UF_CRM_1795615823');
    expect(build()).not.toHaveProperty(ACTUAL_FIELD.OXYGEN_FLOW_LPM);
  });
});

describe('Treatment Urgency', () => {
  test('critical 6h -> 6018, urgent 24h -> 6020, planned -> 6022', () => {
    expect(build({ urgency: 'critical_6h' })[URGENCY]).toBe(6018);
    expect(build({ urgency: 'urgent_24h' })[URGENCY]).toBe(6020);
    expect(build({ urgency: 'planned' })[URGENCY]).toBe(6022);
  });
  test('a missing urgency is left out and an unknown one is refused', () => {
    expect(build({ urgency: null })).not.toHaveProperty(URGENCY);
    expect(codeOf(() => build({ urgency: 'asap' }))).toBe('urgency_unknown');
  });
});

describe('Cardiac Monitor no longer needs a special Bitrix format', () => {
  test('a checked Cardiac Monitor maps normally, with no error and no config', () => {
    for (const config of [undefined, null, {}]) {
      expect(codeOf(() => build({ equipCardiacMonitor: true }, config))).toBeNull();
      expect(build({ equipCardiacMonitor: true }, config)[REQUIRED_ON_BOARD]).toEqual([6006, 6008]);
    }
  });
  test('a leftover cardiacMonitorChecked config is ignored: nothing extra is sent', () => {
    expect(build({ equipCardiacMonitor: true }, { cardiacMonitorChecked: 'Y' })).toEqual(build({ equipCardiacMonitor: true }));
  });
});

describe('input safety and payload content', () => {
  test('the Case and request are not mutated', () => {
    const caseRecord = Object.freeze({ ...CASE });
    const request = Object.freeze({ ...REQUEST, equipCardiacMonitor: true, equipVentilator: true });
    const before = JSON.stringify({ caseRecord, request });
    buildActualCommercialFields(caseRecord, request);
    expect(JSON.stringify({ caseRecord, request })).toBe(before);
    expect(request.patientContact).toBe('+91 98123 45678'); // the stored phone keeps its spaces
  });
  test('no Lead service id, Lead-only field or Private Charter-only field is sent', () => {
    const fields = build();
    for (const code of ['UF_CRM_1781505417891', ACTUAL_FIELD.TRAVEL_TYPE, ACTUAL_FIELD.OXYGEN_FLOW_LPM, 'UF_CRM_1794548015097', 'UF_CRM_1794830631']) {
      expect(fields).not.toHaveProperty(code);
    }
    expect(Object.keys(fields).every((key) => key === 'TITLE' || key === 'CATEGORY_ID' || key === 'STAGE_ID' || key.startsWith('UF_CRM_'))).toBe(true);
    expect(JSON.stringify(fields)).not.toMatch(/email|@/);
  });
  test('no medical report file field, path or file id is in the Deal payload', () => {
    const fields = build({ medicalReportPath: '/tmp/x.pdf', documents: [{ id: 5 }], files: ['a.pdf'] });
    expect(fields).not.toHaveProperty(ACTUAL_FIELD.MEDICAL_REPORTS);
    expect(fields).not.toHaveProperty(ACTUAL_FIELD.MEDICAL_REPORT);
    expect(JSON.stringify(fields)).not.toMatch(/tmp|\.pdf/);
  });
  test('the Private Charter mapper still refuses a Commercial request', () => {
    expect(codeOf(() => buildActualPrivateCharterFields(CASE, REQUEST))).toBe('service_not_mapped');
  });
});
