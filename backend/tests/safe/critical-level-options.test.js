// Critical Level: ICU, Ventilated, Tracheostomy, Ward, Inotropic, Home. ECMO is refused for new requests; stored ECMO still reads.
const {
  CRITICAL_LEVELS, COMMERCIAL_AIR_CARE_LEVEL_KEYS, commercialAirCareLevelProblem, criticalLevelList, criticalLevelText, criticalLevelColumn,
  CRITICAL_LEVEL_COLUMN_MAX,
} = require('../../src/common/constants/request.constants');
const { careLevelText } = require('../../src/common/utils/care-level');

const KEYS = ['icu', 'ventilated', 'tracheostomy', 'ward', 'inotropic', 'home'];
const CRIT = KEYS.map((key) => `crit_${key}`);

describe('new requests', () => {
  test('may choose exactly these, in this order', () => {
    expect(CRITICAL_LEVELS).toEqual(KEYS);
    expect(COMMERCIAL_AIR_CARE_LEVEL_KEYS).toEqual(CRIT);
  });
  test.each(CRIT)('%s is accepted', (key) => {
    expect(commercialAirCareLevelProblem(key)).toBeNull();
  });
  test('ECMO is refused, alone or with others, and the message does not offer it', () => {
    for (const value of ['crit_ecmo', 'crit_icu,crit_ecmo']) {
      expect(commercialAirCareLevelProblem(value)).toMatch(/Invalid careLevel/);
      expect(commercialAirCareLevelProblem(value)).not.toMatch(/crit_ecmo/);
    }
  });
  test('every choice together fits the columns', () => {
    expect(criticalLevelColumn(KEYS).length).toBeLessThanOrEqual(CRITICAL_LEVEL_COLUMN_MAX);
    expect(CRIT.join(',').length).toBeLessThanOrEqual(191);
  });
});

describe('older requests', () => {
  test('a stored ECMO is kept and still reads by name', () => {
    expect(criticalLevelList('ecmo,icu')).toEqual(['icu', 'ecmo']);
    expect(criticalLevelText('home,ecmo')).toBe('ECMO, Home');
    expect(careLevelText('crit_ecmo,crit_inotropic')).toBe('ECMO, Inotropic');
  });
});
