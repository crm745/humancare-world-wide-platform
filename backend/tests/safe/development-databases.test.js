/* global describe, test, expect */
// Unit tests for the shared exact-name development database allow-list (common/safety/development-databases.js).
const { DEVELOPMENT_DATABASES, isDevelopmentDatabase } = require('../../src/common/safety/development-databases');

describe('shared exact-name development database allow-list', () => {
  test('contains exactly humancare_dev and humancare_worldwide_dev', () => {
    expect(DEVELOPMENT_DATABASES).toEqual(['humancare_dev', 'humancare_worldwide_dev']);
    expect(Object.isFrozen(DEVELOPMENT_DATABASES)).toBe(true);
  });

  test('accepts only the two exact development database names', () => {
    expect(isDevelopmentDatabase('humancare_dev')).toBe(true);
    expect(isDevelopmentDatabase('humancare_worldwide_dev')).toBe(true);
  });

  test.each([
    ['production database', 'humancare_production'],
    ['legacy production spelling', 'humancare_prod'],
    ['test database', 'humancare_test'],
    ['unknown database', 'humancare_unknown'],
    ['uppercase humancare_dev', 'HUMANCARE_DEV'],
    ['uppercase humancare_worldwide_dev', 'HUMANCARE_WORLDWIDE_DEV'],
    ['mixed case', 'Humancare_Worldwide_Dev'],
    ['leading space', ' humancare_worldwide_dev'],
    ['trailing space', 'humancare_worldwide_dev '],
    ['trailing slash', 'humancare_worldwide_dev/'],
    ['prefix match', 'humancare_worldwide_dev_backup'],
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
  ])('rejects %s (%p)', (_label, value) => {
    expect(isDevelopmentDatabase(value)).toBe(false);
  });
});
