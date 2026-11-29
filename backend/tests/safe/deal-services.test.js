/* global describe, test, expect, beforeEach, afterEach, jest */
// The Deal service definitions, their pipeline profiles and their switches. No database and no network: Prisma and the Bitrix client are mocked.
jest.mock('../../src/db/prisma', () => ({
  prisma: {
    case: { create: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    caseStageEvent: { create: jest.fn() },
    serviceRequest: { update: jest.fn(), findMany: jest.fn() },
    bitrixDealLink: { create: jest.fn() },
    integrationOutbox: { create: jest.fn() },
  },
}));
jest.mock('../../src/modules/bitrix/bitrix.service', () => ({ createLead: jest.fn(), sendMedicalReportToBitrix: jest.fn() }));

const fs = require('fs');
const path = require('path');
const { prisma } = require('../../src/db/prisma');
const { createLead } = require('../../src/modules/bitrix/bitrix.service');
const { createCaseByCorporate } = require('../../src/modules/cases/cases.service');
const { retryFailedBitrixSyncs } = require('../../src/modules/bitrix/bitrix-retry.service');
const {
  COMMERCIAL_DEAL_FLAGS, dealFlagState, bitrixConfigurationProblems, assertBitrixConfiguration, isPrivateCharterDealWorkerActive,
} = require('../../src/modules/bitrix/bitrix-config');
const { DEAL_SERVICES, dealServiceFor, pipelineProfileFor, dealServiceStatus, reportCommercialDealConfiguration } = require('../../src/modules/bitrix/deal-services');
const { ACTUAL_PROFILE, ACTUAL_FIELD, TEST_PROFILE } = require('../../src/modules/bitrix/bitrix-profiles');
const { queueForRequestKey } = require('../../src/modules/bitrix/queue/service-registry');
const { runDealWorker } = require('../../src/modules/bitrix/deal-worker.service');
const { REQUIRED_SERVICE_BY_KEY } = require('../../src/modules/bitrix/bitrix-lead');

const STRETCHER = 'commercialair_stretcher';
const WHEELCHAIR = 'commercialair_wheelchair';
const PC = 'privatecharter';
const S_FLAG = 'BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED';
const W_FLAG = 'BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED';

const BASE = { BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual' };
const PC_ON = { BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' };
const BOTH_ON = { ...BASE, [S_FLAG]: 'true', [W_FLAG]: 'true' };
const active = (key, env) => dealServiceStatus(key, env).active;

describe('registration', () => {
  test('exactly three Deal services: Private Charter, Commercial Stretcher and Commercial Wheelchair, all on the Air Ambulance queue', () => {
    expect(Object.keys(DEAL_SERVICES)).toEqual([PC, STRETCHER, WHEELCHAIR]);
    for (const [key, service] of Object.entries(DEAL_SERVICES)) {
      expect(service).toMatchObject({ serviceKey: key, queue: 'air_ambulance', entityType: 'deal' });
      expect(queueForRequestKey(key).slug).toBe(service.queue);
      expect(Object.isFrozen(service)).toBe(true);
      expect(Object.isFrozen(service.pipeline.supportedProfiles)).toBe(true);
    }
    expect(DEAL_SERVICES[STRETCHER].flag).toBe(S_FLAG);
    expect(DEAL_SERVICES[WHEELCHAIR].flag).toBe(W_FLAG);
    expect(COMMERCIAL_DEAL_FLAGS).toEqual({ [STRETCHER]: S_FLAG, [WHEELCHAIR]: W_FLAG });
  });

  test.each([[undefined], [null], [''], ['commercialair'], ['ground'], ['corporate'], ['Medical Escort'], ['constructor'], ['__proto__']])('%p has no Deal definition', (key) => {
    expect(dealServiceFor(key)).toBeNull();
    expect(dealServiceStatus(key, BOTH_ON)).toMatchObject({ active: false, reason: 'not_registered', problems: [] });
  });

  test.each([[STRETCHER, 2848], [WHEELCHAIR, 2850]])('%s builds a Category 0 / NEW Deal with the Case reference and Deal service option %p', (serviceKey, option) => {
    const profile = pipelineProfileFor(dealServiceFor(serviceKey), BASE);
    expect(profile).toBe(ACTUAL_PROFILE);
    const fields = dealServiceFor(serviceKey).buildFields(profile, { referenceNumber: 'REQ-1301' }, { serviceKey, patientName: 'Test Patient' });
    expect(fields).toMatchObject({ CATEGORY_ID: 0, STAGE_ID: 'NEW', UF_CRM_1795176618: 'REQ-1301', UF_CRM_6A2FB92FE1881: [option] });
    expect(ACTUAL_FIELD.CASE_REFERENCE).toBe('UF_CRM_1795176618');
  });

  test('the Lead options are unchanged and never go into a Deal', () => {
    expect(REQUIRED_SERVICE_BY_KEY).toMatchObject({ [STRETCHER]: 2824, [WHEELCHAIR]: 2826 });
  });

  test('a Commercial definition refuses to build for the test pipeline', () => {
    expect(() => dealServiceFor(STRETCHER).buildFields(TEST_PROFILE, { referenceNumber: 'REQ-1' }, { serviceKey: STRETCHER })).toThrow(expect.objectContaining({ code: 'profile_unsupported' }));
  });

  test('Commercial is NOT added to the list the Private Charter mapper accepts', () => {
    expect(ACTUAL_PROFILE.services).toEqual([PC]);
    expect(() => dealServiceFor(PC).buildFields(ACTUAL_PROFILE, { referenceNumber: 'CASE-1' }, { serviceKey: STRETCHER })).toThrow(expect.objectContaining({ code: 'service_not_mapped' }));
  });
});

describe('independent switches', () => {
  test('only exactly "true" is on; absent, empty and "false" are off; anything else is invalid', () => {
    expect(dealFlagState(S_FLAG, { [S_FLAG]: 'true' })).toBe('on');
    for (const value of [undefined, '', 'false']) expect(dealFlagState(S_FLAG, { [S_FLAG]: value })).toBe('off');
    for (const value of ['TRUE', '1', 'yes', ' true', 'False']) expect(dealFlagState(S_FLAG, { [S_FLAG]: value })).toBe('invalid');
  });

  test('both are off by default, with nothing to alert', () => {
    for (const key of [STRETCHER, WHEELCHAIR]) expect(dealServiceStatus(key, BASE)).toMatchObject({ active: false, reason: 'switched_off', problems: [] });
  });

  test.each([
    [{ [S_FLAG]: 'true' }, true, false], [{ [W_FLAG]: 'true' }, false, true], [{ [S_FLAG]: 'true', [W_FLAG]: 'true' }, true, true],
    [{ [S_FLAG]: 'true', [W_FLAG]: 'false' }, true, false],
  ])('%p -> stretcher %p, wheelchair %p', (flags, stretcher, wheelchair) => {
    const env = { ...BASE, ...flags };
    expect(active(STRETCHER, env)).toBe(stretcher);
    expect(active(WHEELCHAIR, env)).toBe(wheelchair);
  });

  test('a Commercial service does not need the Private Charter switch or review workflow', () => {
    expect(active(STRETCHER, BOTH_ON)).toBe(true);
    expect(active(PC, BOTH_ON)).toBe(false);
  });

  test.each([[undefined], [''], ['false'], ['TRUE']])('master switch %p: neither Commercial service is active, and each switched-on one says why', (master) => {
    const env = { ...BOTH_ON, BITRIX_SYNC_ENABLED: master };
    for (const key of [STRETCHER, WHEELCHAIR]) expect(dealServiceStatus(key, env)).toMatchObject({ active: false, problems: ['master_switch_off'] });
  });

  test.each([['test'], [undefined], [''], ['ACTUAL'], ['production']])('profile %p: neither Commercial service is processed', (name) => {
    const env = { ...BOTH_ON, BITRIX_DEAL_PROFILE: name };
    for (const key of [STRETCHER, WHEELCHAIR]) {
      expect(dealServiceStatus(key, env)).toMatchObject({ active: false, problems: ['profile_not_supported'], profile: null });
      expect(pipelineProfileFor(dealServiceFor(key), env)).toBeNull();
    }
  });
});

describe('one bad Commercial setting affects only its own service', () => {
  const cases = [['Stretcher', S_FLAG, STRETCHER, WHEELCHAIR], ['Wheelchair', W_FLAG, WHEELCHAIR, STRETCHER]];

  test.each(cases)('invalid %s switch', (label, flag, broken, other) => {
    const env = { ...BOTH_ON, ...PC_ON, [flag]: 'yes' };
    expect(dealServiceStatus(broken, env)).toMatchObject({ active: false, reason: 'configuration_invalid', problems: ['flag_value_invalid'] });
    expect(active(other, env)).toBe(true);
    expect(active(PC, env)).toBe(true);
    expect(bitrixConfigurationProblems(env)).toEqual([]); // so the API and worker still start
    expect(() => assertBitrixConfiguration(env)).not.toThrow();

    const log = { error: jest.fn() };
    expect(reportCommercialDealConfiguration(env, log).map((s) => s.serviceKey)).toEqual([broken]);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0][0]).toBe(`[ALERT] Bitrix24 Deal configuration: ${broken} is disabled (flag_value_invalid); check ${flag}.`);
  });

  test('Commercial settings never add to the global problems, even when none of them can be honoured', () => {
    const env = { [S_FLAG]: 'true', [W_FLAG]: 'nonsense', BITRIX_DEAL_PROFILE: 'test' };
    expect(bitrixConfigurationProblems(env)).toEqual([]);
    expect(() => assertBitrixConfiguration(env)).not.toThrow();
    const log = { error: jest.fn() };
    expect(() => reportCommercialDealConfiguration(env, log)).not.toThrow();
    expect(log.error).toHaveBeenCalledTimes(2);
  });

  test('a valid or switched-off configuration raises no alert', () => {
    const log = { error: jest.fn() };
    for (const env of [{}, BASE, BOTH_ON, { ...PC_ON, BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'test' }]) reportCommercialDealConfiguration(env, log);
    expect(log.error).not.toHaveBeenCalled();
  });

  test.each([['server.js'], ['worker.js']])('%s reports it after the global start-up check', (file) => {
    const source = fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8');
    expect(source.indexOf('reportCommercialDealConfiguration()')).toBeGreaterThan(source.indexOf('assertBitrixConfiguration();'));
  });
});

describe('Private Charter is unchanged', () => {
  test.each([['actual'], ['test']])('active on the %s profile with its three switches', (name) => {
    const env = { BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: name, ...PC_ON };
    expect(dealServiceStatus(PC, env)).toMatchObject({ active: true, problems: [] });
    expect(dealServiceStatus(PC, env).profile.name).toBe(name);
  });

  test.each([['BITRIX_SYNC_ENABLED'], ['BITRIX_PRIVATE_CHARTER_DEAL_ENABLED'], ['PRIVATE_CHARTER_REVIEW_WORKFLOW']])('inactive without %s, with no Commercial alert', (name) => {
    expect(dealServiceStatus(PC, { ...BASE, ...PC_ON, [name]: '' })).toMatchObject({ active: false, reason: 'switched_off', problems: [] });
  });

  test('not processed without a supported profile', () => {
    expect(dealServiceStatus(PC, { BITRIX_SYNC_ENABLED: 'true', ...PC_ON })).toMatchObject({ active: false, reason: 'profile_not_supported' });
  });

  test('Commercial switches change neither its worker rule nor the start-up check', () => {
    const without = { ...BASE, BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true' }; // invalid for Private Charter: no review workflow
    const withCommercial = { ...without, [S_FLAG]: 'true', [W_FLAG]: 'true' };
    expect(bitrixConfigurationProblems(withCommercial)).toEqual(bitrixConfigurationProblems(without));
    expect(isPrivateCharterDealWorkerActive(BOTH_ON)).toBe(false);
  });

  test('with the Commercial switches on but another profile, the Deal worker stays idle: nothing is claimed or sent', async () => {
    const env = { ...BOTH_ON, BITRIX_DEAL_PROFILE: 'test' };
    expect(await runDealWorker({ env, prisma: {}, log: { warn: jest.fn(), error: jest.fn() } })).toEqual({ active: false, claimed: 0 });
  });
});

describe('Corporate Medical Escort keeps its Lead', () => {
  const KEYS = ['BITRIX_SYNC_ENABLED', 'BITRIX_DEAL_PROFILE', S_FLAG, W_FLAG];
  const setEnv = (values) => { for (const key of KEYS) process.env[key] = values[key] || ''; };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.case.create.mockResolvedValue({ id: 7 });
    prisma.case.update.mockImplementation(async ({ data }) => ({ id: 7, serviceType: 'Medical Escort (Commercial Airlines)', patientName: 'Test', ...data }));
    prisma.case.findMany.mockResolvedValue([]);
    prisma.serviceRequest.findMany.mockResolvedValue([]);
    createLead.mockResolvedValue(9001);
  });
  afterEach(() => { setEnv({}); jest.restoreAllMocks(); });

  test.each([[BOTH_ON], [{ ...BOTH_ON, [S_FLAG]: 'nonsense', BITRIX_DEAL_PROFILE: 'test' }]])('whatever the Commercial settings (%p), it creates a Lead and no Deal record', async (env) => {
    setEnv(env);
    await createCaseByCorporate(3, { patientName: 'Test', serviceType: 'Medical Escort (Commercial Airlines)', origin: 'Pune', destination: 'Dubai' });
    expect(createLead).toHaveBeenCalledTimes(1);
    expect(prisma.case.create.mock.calls[0][0].data).not.toHaveProperty('serviceRequestId');
    expect(prisma.case.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { bitrixLeadId: 9001 } });
    expect(prisma.bitrixDealLink.create).not.toHaveBeenCalled();
    expect(prisma.integrationOutbox.create).not.toHaveBeenCalled();
  });

  test('the Lead retry sweeps ask for exactly the same records with the Commercial switches on', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2030, 0, 1));
    const wheres = async (env) => {
      jest.clearAllMocks();
      setEnv(env);
      await retryFailedBitrixSyncs();
      return [prisma.serviceRequest.findMany.mock.calls[0][0].where, prisma.case.findMany.mock.calls[0][0].where];
    };
    expect(await wheres(BOTH_ON)).toEqual(await wheres(BASE));
  });
});
