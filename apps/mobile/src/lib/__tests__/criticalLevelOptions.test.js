// Critical Level: ICU, Ventilated, Tracheostomy, Ward, Inotropic, Home. ECMO is no longer offered, but older requests and drafts that hold it still work.
import i18n from '../../data/i18n.json';
import { CRITICAL_LEVELS, orderedCriticalLevels } from '../privateCharter';
import { COMMERCIAL_AIR_CARE_LEVELS } from '../requestForm';
import { CRITICAL_LEVEL_KEYS, chosenCriticalLevels } from '../marineMedicalSafety';
import { criticalLevelLabel } from '../requestDetailsView';
import { careLevelText } from '../requestShape';
import { validateAnswers } from '../draftSchema';

const backend = require('../../../../../backend/src/common/constants/request.constants');
const KEYS = ['icu', 'ventilated', 'tracheostomy', 'ward', 'inotropic', 'home'];
const CRIT = KEYS.map((key) => `crit_${key}`);
const en = (key) => i18n.EN[key];

describe('the options offered', () => {
  test('the same six, in the same order, on every form and on the server', () => {
    expect(CRITICAL_LEVELS).toEqual(KEYS);
    expect(backend.CRITICAL_LEVELS).toEqual(KEYS);
    expect(COMMERCIAL_AIR_CARE_LEVELS).toEqual(CRIT);
    expect(CRITICAL_LEVEL_KEYS).toEqual(CRIT);
    expect(backend.COMMERCIAL_AIR_CARE_LEVEL_KEYS).toEqual(CRIT);
  });
  test('ECMO is not offered, kept from an old choice, or accepted by the server', () => {
    expect(orderedCriticalLevels(['ecmo', 'ward'])).toEqual(['ward']);
    expect(chosenCriticalLevels({ marineCare: ['crit_ecmo', 'crit_home'] })).toEqual(['crit_home']);
    expect(backend.commercialAirCareLevelProblem('crit_ecmo')).toMatch(/Invalid careLevel/);
    expect(backend.commercialAirCareLevelProblem(CRIT.join(','))).toBeNull();
  });
  test.each(Object.keys(i18n))('%s has its own name for the three new options', (language) => {
    for (const prefix of ['crit', 'critical']) {
      for (const key of ['ward', 'inotropic', 'home']) expect(i18n[language][`${prefix}_${key}`]).toBeTruthy();
    }
  });
});

describe('older records and drafts that hold ECMO', () => {
  test('still read by name, next to the new options', () => {
    expect(criticalLevelLabel('icu,ecmo,home', en)).toBe('ICU, ECMO, Home');
    expect(careLevelText('crit_ecmo,crit_ward', en)).toBe('ECMO, Ward');
    expect(backend.criticalLevelText('home,ecmo')).toBe('ECMO, Home');
  });
  test('a saved draft still restores, without ECMO', () => {
    const commercial = validateAnswers('commercialair', { name: 'A', care: ['crit_ecmo'] }, {});
    expect(commercial).toMatchObject({ ok: true, values: { name: 'A', care: [] } });
    const marine = validateAnswers('marine', { marineCare: ['crit_icu', 'crit_ecmo'] }, {});
    expect(marine).toMatchObject({ ok: true, values: { marineCare: ['crit_icu'] } });
  });
});
