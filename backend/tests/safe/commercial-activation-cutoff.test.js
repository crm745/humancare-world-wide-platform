/* global describe, test, expect */

const {
  SERVICE_CUTOFFS,
  cutoffConfig,
  activationCutoffFor,
  requestIsAfterCutoff,
  cutoffProblem,
  cutoffEnforced,
} = require('../../src/modules/bitrix/commercial-activation-cutoff');

const PROD = {
  NODE_ENV: 'production',
  BITRIX_PRODUCTION_DATA_ENABLED: 'true',
  DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod',
};

describe('commercial activation cutoff', () => {
  const stretcher = 'commercialair_stretcher';
  const wheelchair = 'commercialair_wheelchair';
  const cutoff = '2025-06-01T00:00:00.000Z';

  test('defines independent cutoff variables for both Commercial services', () => {
    expect(SERVICE_CUTOFFS[stretcher].envKey).toBe('BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM');
    expect(SERVICE_CUTOFFS[wheelchair].envKey).toBe('BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM');
  });

  test('does not configure Private Charter or unknown services', () => {
    expect(cutoffConfig('privatecharter')).toBeNull();
    expect(cutoffConfig('unknown')).toBeNull();
    expect(activationCutoffFor('privatecharter', PROD)).toBeNull();
    expect(cutoffProblem({ serviceKey: 'privatecharter' }, PROD)).toBeNull();
  });

  test('accepts an exact valid UTC timestamp with milliseconds', () => {
    const env = { ...PROD, BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM: cutoff };
    expect(activationCutoffFor(wheelchair, env)).toBe(cutoff);
  });

  test.each([
    undefined,
    '',
    '2025-06-01',
    '2025-06-01T00:00:00Z',
    '2025-02-30T00:00:00.000Z',
    '2025-06-01T01:00:00.000+01:00',
  ])('rejects an invalid Wheelchair cutoff: %p', (value) => {
    const env = { ...PROD, BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM: value };
    expect(activationCutoffFor(wheelchair, env)).toBeNull();
    expect(cutoffProblem({ serviceKey: wheelchair, createdAt: new Date(cutoff) }, env))
      .toBe('commercial_wheelchair_activation_cutoff_missing_or_invalid');
  });

  test('allows a Wheelchair request created exactly at the cutoff', () => {
    const env = { ...PROD, BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM: cutoff };
    expect(requestIsAfterCutoff({ serviceKey: wheelchair, createdAt: new Date(cutoff) }, env)).toBe(true);
    expect(cutoffProblem({ serviceKey: wheelchair, createdAt: new Date(cutoff) }, env)).toBeNull();
  });

  test('rejects a Wheelchair request created before the cutoff', () => {
    const env = { ...PROD, BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM: cutoff };
    expect(cutoffProblem({
      serviceKey: wheelchair,
      createdAt: new Date('2025-05-31T23:59:59.999Z'),
    }, env)).toBe('commercial_wheelchair_request_before_activation_cutoff');
  });

  test('does not let the Stretcher cutoff configure or block Wheelchair', () => {
    const env = {
      ...PROD,
      BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM: cutoff,
    };
    expect(activationCutoffFor(wheelchair, env)).toBeNull();
    expect(cutoffProblem({ serviceKey: wheelchair, createdAt: new Date(cutoff) }, env))
      .toBe('commercial_wheelchair_activation_cutoff_missing_or_invalid');
  });

  test('does not let the Wheelchair cutoff configure or block Stretcher', () => {
    const env = {
      ...PROD,
      BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM: cutoff,
    };
    expect(activationCutoffFor(stretcher, env)).toBeNull();
    expect(cutoffProblem({ serviceKey: stretcher, createdAt: new Date(cutoff) }, env))
      .toBe('commercial_stretcher_activation_cutoff_missing_or_invalid');
  });

  test('enforces configured service cutoffs only in production-data mode', () => {
    expect(cutoffEnforced(wheelchair, PROD)).toBe(true);
    expect(cutoffEnforced(wheelchair, { ...PROD, NODE_ENV: 'test' })).toBe(false);
    expect(cutoffEnforced(wheelchair, { ...PROD, BITRIX_PRODUCTION_DATA_ENABLED: 'false' })).toBe(false);
    expect(cutoffEnforced(wheelchair, {
      ...PROD,
      DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_dev',
    })).toBe(false);
    expect(cutoffEnforced('privatecharter', PROD)).toBe(false);
  });
});
