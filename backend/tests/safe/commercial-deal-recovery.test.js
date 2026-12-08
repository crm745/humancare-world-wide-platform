/* global describe, test, expect, jest, beforeEach */
// Manual recovery for Private Charter and Commercial Deal events. Commercial: a replacement Deal creation is authorised ONLY by a lookup that clearly answers
// "none". Private Charter: a Deal the lookup finds is a refusal, as before. No database, no network.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { recoverDealEvent, RecoveryError } = require('../../src/modules/bitrix/deal-recovery.service');
const { ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');

const PC = 'privatecharter';
const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const FLAGS = { [S]: 'BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED', [W]: 'BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED' };
// Explicitly configured production with real patient names: the NORMAL (non-E2E) recovery behaviour. The E2E rules are in commercial-e2e-identity.test.js.
// The Wheelchair activation cutoff (commercial-activation-cutoff.js) is set here, well before every fixture's default createdAt (2029-01-01), so existing
// tests that are not about the cutoff itself keep exercising normal recovery unchanged. The cutoff's own rules are tested in the dedicated block below.
const PRODUCTION_DATA = { NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod' };
const WHEELCHAIR_CUTOFF_VAR = 'BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM';
const ENV = {
  BITRIX_SYNC_ENABLED: 'true',
  BITRIX_DEAL_PROFILE: 'actual',
  [FLAGS[S]]: 'true',
  [FLAGS[W]]: 'true',
  [WHEELCHAIR_CUTOFF_VAR]: '2020-01-01T00:00:00.000Z',
  ...PRODUCTION_DATA,
};
const REF = 'HC-000123';
const SUPERADMIN = { id: 9, role: 'superadmin' };

let event; let kase; let link; let created; let audit; let prisma; let api; let tx;

function setUp(serviceKey) {
  event = { id: 1, status: 'ambiguous', case_id: 7, last_error: 'manual_review_required:no_match_after_waiting_period', external_call_started_at: new Date(), locked_by: null, idempotency_key: 'bitrix.deal.create:case:7' };
  kase = {
    id: 7, referenceNumber: REF, serviceRequestId: 3, status: 'submitted',
    serviceRequest: {
      id: 3, userId: 12, serviceKey, status: 'submitted', bitrixLeadId: null, patientName: 'Asha Rao', patientContact: '+919812345678', preferredDate: new Date('2030-03-05T00:00:00Z'), createdAt: new Date('2029-01-01T00:00:00.000Z'),
      ...(serviceKey === PC && { reviewStatus: 'approved', patientAge: 54, patientGender: 'female', travelType: 'patient_transfer', origin: 'Mumbai', destination: 'Delhi', criticalLevel: 'icu', oxygenRequired: false, country: 'IN' }),
    },
  };
  link = { caseId: 7, bitrixDealId: null, profile: 'actual', syncStatus: 'error' };
  created = []; audit = [];
  tx = {
    $queryRaw: jest.fn(async () => [{ ...event, event_type: 'bitrix.deal.create' }]),
    $executeRaw: jest.fn(async () => 1),
    case: { findUnique: jest.fn(async () => ({ ...kase, bitrixDealLink: link })) },
    integrationOutbox: { create: jest.fn(async ({ data }) => { created.push(data); return { id: 100 }; }) },
    bitrixDealLink: { update: jest.fn(async ({ data }) => { Object.assign(link, data); }) },
    auditLog: { create: jest.fn(async ({ data }) => { audit.push(data); }) },
  };
  prisma = {
    integrationOutbox: { findUnique: jest.fn(async () => ({ id: 1, eventType: 'bitrix.deal.create', caseId: 7, payload: { caseId: 7, profile: 'actual' } })) },
    case: { findUnique: jest.fn(async () => ({ referenceNumber: REF, serviceRequestId: kase.serviceRequestId, serviceRequest: { id: kase.serviceRequest.id, userId: kase.serviceRequest.userId, serviceKey: kase.serviceRequest.serviceKey, patientName: kase.serviceRequest.patientName } })) },
    $transaction: jest.fn(async (cb) => cb(tx)),
  };
  api = {
    findDealsByReference: jest.fn(async () => ({ status: 'none', dealIds: [] })),
    getDeal: jest.fn(async (dealId) => ({ status: 'ok', deal: { ID: String(dealId) } })), // read before a real production patient's Deal is adopted
  };
}
const recover = (over = {}) => recoverDealEvent({ prisma, api, env: ENV, actor: SUPERADMIN, caseId: 7, eventId: 1, mode: 'confirm_no_deal', reasonCode: 'checked_in_bitrix', ...over });
const code = (promise) => promise.then(() => null, (err) => (err instanceof RecoveryError ? `${err.status}:${err.code}` : err));
const nothingWritten = () => { expect(prisma.$transaction).not.toHaveBeenCalled(); expect(created).toHaveLength(0); expect(audit).toHaveLength(0); };

describe.each([[PC], [S], [W]])('confirm_no_deal for %s', (serviceKey) => {
  beforeEach(() => setUp(serviceKey));

  test('status "none": one replacement event is written, stamped actual, and audited as an override', async () => {
    expect(await recover()).toMatchObject({ status: 'pending', newEventId: 100 });
    expect(created).toHaveLength(1);
    expect(created[0].payload).toEqual({ caseId: 7, serviceRequestId: 3, recoveryOf: 1, profile: 'actual' });
    expect(audit[0]).toMatchObject({ action: 'bitrix.deal.recovery', isOverride: true });
  });

  test.each([
    [{ status: 'single', dealIds: ['55'] }],
    [{ status: 'multiple', dealIds: ['55', '56'] }],
  ])('a Deal that exists (%j) is refused with 409 and nothing is written', async (answer) => {
    api.findDealsByReference.mockResolvedValue(answer);
    expect(await code(recover())).toBe('409:deal_exists_in_bitrix');
    nothingWritten();
    expect(link.syncStatus).toBe('error');
  });

  test.each([
    [{ status: 'uncertain', dealIds: [], reason: 'timeout' }],
    [{ status: 'something_new', dealIds: [] }],
    [{ status: 'NONE', dealIds: [] }],
    [{ dealIds: [] }],
  ])('an inconclusive answer %j is refused, for Private Charter as for Commercial', async (answer) => {
    api.findDealsByReference.mockResolvedValue(answer);
    expect(await code(recover())).toBe('409:lookup_not_conclusive');
    nothingWritten();
    expect(link.syncStatus).toBe('error');
  });

  test('a lookup that throws authorises nothing', async () => {
    api.findDealsByReference.mockRejectedValue(new Error('down'));
    await expect(recover()).rejects.toThrow('down');
    nothingWritten();
  });

  test('"none" does not bypass the other controls: superadmin, reason code, call evidence, finished reconciliation', async () => {
    expect(await code(recover({ actor: { id: 5, role: 'admin' } }))).toBe('403:forbidden');
    expect(await code(recover({ reasonCode: 'because' }))).toBe('400:reason_required');
    expect(api.findDealsByReference).not.toHaveBeenCalled();
    event.last_error = 'reconciling:no_match';
    expect(await code(recover())).toBe('409:not_recoverable');
    event.external_call_started_at = null;
    expect(await code(recover())).toBe('409:use_requeue');
    expect(created).toHaveLength(0);
  });

  test('requeue still works for a failure before any call, without asking Bitrix', async () => {
    Object.assign(event, { status: 'failed', last_error: 'mapping:mobile_not_e164', external_call_started_at: null });
    expect(await recover({ mode: 'requeue', reasonCode: 'data_corrected' })).toMatchObject({ status: 'pending', newEventId: 100 });
    expect(api.findDealsByReference).not.toHaveBeenCalled();
  });

  test('adopt_deal still links a confirmed Deal and creates no event', async () => {
    api.findDealsByReference.mockResolvedValue({ status: 'single', dealIds: ['55'], stageId: 'NEW' });
    if (serviceKey === PC) {
      // Private Charter reads the full record and the Deal, and verifies identity.
      prisma.case.findUnique.mockImplementation(async () => ({ ...kase }));
      prisma.requestEvent = { findMany: jest.fn(async () => []) };
      api.getDeal.mockResolvedValue({ status: 'ok', deal: { ID: '55', CATEGORY_ID: '0', [ACTUAL_FIELD.CASE_REFERENCE]: REF, [ACTUAL_FIELD.PATIENT_NAME]: 'Asha Rao', [ACTUAL_FIELD.CONTACT_NUMBER]: '+919812345678' } });
    }
    expect(await recover({ mode: 'adopt_deal', reasonCode: 'deal_found_in_bitrix', dealId: '55' })).toMatchObject({ status: 'completed', bitrixDealId: '55' });
    expect(link).toMatchObject({ bitrixDealId: '55', categoryId: '0', profile: 'actual' });
    expect(created).toHaveLength(0);
  });

  test('a Case whose data still cannot be mapped is not replaced', async () => {
    kase.serviceRequest.patientContact = '98765';
    expect(await code(recover())).toBe('422:not_corrected');
    expect(created).toHaveLength(0);
  });
});

describe.each([[S], [W]])('what only applies to %s', (serviceKey) => {
  beforeEach(() => setUp(serviceKey));

  test.each([
    ['its flag is off', { [FLAGS[serviceKey]]: 'false' }],
    ['its flag is invalid', { [FLAGS[serviceKey]]: 'TRUE' }],
    ['the master switch is off', { BITRIX_SYNC_ENABLED: 'false' }],
  ])('while %s, Bitrix is not contacted and nothing is written', async (_name, over) => {
    expect(await code(recover({ env: { ...ENV, ...over } }))).toBe('409:service_not_active');
    expect(api.findDealsByReference).not.toHaveBeenCalled();
    nothingWritten();
  });

  const CLOSED = [
    ['a completed Case', () => { kase.status = 'completed'; }],
    ['a cancelled Case', () => { kase.status = 'cancelled'; }],
    ['a completed request', () => { kase.serviceRequest.status = 'completed'; }],
    ['a cancelled request', () => { kase.serviceRequest.status = 'cancelled'; }],
  ];
  const adopt = (over = {}) => recover({ mode: 'adopt_deal', reasonCode: 'deal_found_in_bitrix', dealId: '55', ...over });
  const confirmed = () => api.findDealsByReference.mockResolvedValue({ status: 'single', dealIds: ['55'], stageId: 'NEW' });

  test.each(CLOSED)('%s: neither confirm_no_deal nor requeue can lead to a new Deal', async (_name, change) => {
    change();
    expect(await code(recover())).toBe('409:not_eligible');
    Object.assign(event, { status: 'failed', last_error: 'mapping:mobile_not_e164', external_call_started_at: null });
    expect(await code(recover({ mode: 'requeue', reasonCode: 'data_corrected' }))).toBe('409:not_eligible');
    expect(created).toHaveLength(0);
    expect(audit).toHaveLength(0);
  });

  test.each(CLOSED)('%s: a superadmin can adopt the verified existing Deal; the Case is not changed and no event is created', async (_name, change) => {
    change();
    const statuses = [kase.status, kase.serviceRequest.status];
    confirmed();
    expect(await adopt()).toMatchObject({ status: 'completed', bitrixDealId: '55', newEventId: null });
    expect(link).toMatchObject({ bitrixDealId: '55', categoryId: '0', profile: 'actual' });
    expect(audit[0]).toMatchObject({ action: 'bitrix.deal.adopted_manually', actorId: '9', idempotencyKey: 'bitrix.deal.adopted_manually:event:1' });
    expect([kase.status, kase.serviceRequest.status]).toEqual(statuses);
    expect(created).toHaveLength(0);
  });

  test('on a closed Case adopt_deal keeps every other control', async () => {
    kase.status = 'cancelled';
    confirmed();
    expect(await code(adopt({ actor: { id: 5, role: 'admin' } }))).toBe('403:forbidden');
    expect(await code(adopt({ dealId: '99' }))).toBe('409:deal_not_confirmed');
    expect(await code(adopt({ env: { ...ENV, [FLAGS[serviceKey]]: 'false' } }))).toBe('409:service_not_active');
    event.last_error = 'reconciling:no_match';
    expect(await code(adopt())).toBe('409:reconciliation_required');
    event.last_error = 'manual_review_required:no_match_after_waiting_period';
    link.bitrixDealId = '7';
    expect(await code(adopt())).toBe('409:deal_already_linked');
    expect(audit).toHaveLength(0);
  });

  test.each([
    ['a test record', () => { kase.serviceRequest.patientName = 'ZZ-SYNTHETIC X'; }],
    ['a request with a Lead', () => { kase.serviceRequest.bitrixLeadId = 4; }],
  ])('%s is not eligible in any mode, closed or not', async (_name, change) => {
    change();
    confirmed();
    expect(await code(adopt())).toBe('409:not_eligible');
    kase.status = 'completed';
    expect(await code(adopt())).toBe('409:not_eligible');
    api.findDealsByReference.mockResolvedValue({ status: 'none', dealIds: [] });
    expect(await code(recover())).toBe('409:not_eligible');
    expect(link.bitrixDealId).toBeNull();
    expect(created).toHaveLength(0);
  });

  // The REAL Deal API client with a stand-in network.
  test('with the Private Charter flag OFF, the real lookup works: "none" allows a replacement and a match allows adoption', async () => {
    const realApi = jest.requireActual('../../src/modules/bitrix/bitrix-deal.api');
    const env = { ...ENV, BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-token/' };
    expect(env.BITRIX_PRIVATE_CHARTER_DEAL_ENABLED).toBeUndefined();
    let result = [];
    const fetchImpl = jest.fn(async (url) => ({ status: 200, ok: true, text: async () => JSON.stringify({ result: url.endsWith('crm.deal.get.json') ? { ID: '55' } : result }) }));
    const client = () => ({
      findDealsByReference: (reference, options) => realApi.findDealsByReference(reference, { ...options, fetchImpl }),
      getDeal: (dealId, options) => realApi.getDeal(dealId, { ...options, fetchImpl }),
    });
    api = client();
    expect(await recover({ env })).toMatchObject({ status: 'pending' });
    setUp(serviceKey);
    result = [{ ID: '55', CATEGORY_ID: '0', STAGE_ID: 'NEW', UF_CRM_1795176618: REF }];
    api = client();
    expect(await adopt({ env })).toMatchObject({ status: 'completed', bitrixDealId: '55' });
    expect(fetchImpl).toHaveBeenCalledTimes(3); // the two look-ups and the one readback
  });
});

test('Private Charter recovery does not depend on any switch, as before', async () => {
  setUp(PC);
  expect(await recover({ env: { BITRIX_DEAL_PROFILE: 'actual' } })).toMatchObject({ status: 'pending' });
});

// ---- development: the same replacement paths, for the one E2E run -------------------------------------------------------------------------------
describe.each([[S], [W]])('%s in development: confirm_no_deal and requeue', (serviceKey) => {
  const DEVELOPMENT = { BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual', [FLAGS[serviceKey]]: 'true', BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001' };
  const inDevelopment = (over = {}) => recover({ env: DEVELOPMENT, ...over });
  const requeue = () => inDevelopment({ mode: 'requeue', reasonCode: 'data_corrected' });
  beforeEach(() => { setUp(serviceKey); kase.serviceRequest.patientName = 'E2E-TEST RUN-20261127-001'; });

  test('confirm_no_deal: a clear "none" writes one replacement, and reads no Deal', async () => {
    expect(await inDevelopment()).toMatchObject({ status: 'pending', newEventId: 100 });
    expect(created).toHaveLength(1);
    expect(api.getDeal).not.toHaveBeenCalled();
  });

  test.each([
    [{ status: 'single', dealIds: ['55'] }, 'deal_exists_in_bitrix'],
    [{ status: 'multiple', dealIds: ['55', '56'] }, 'deal_exists_in_bitrix'],
    [{ status: 'uncertain', dealIds: [], reason: 'timeout' }, 'lookup_not_conclusive'],
  ])('confirm_no_deal: the answer %j is refused and nothing is written', async (answer, expected) => {
    api.findDealsByReference.mockResolvedValue(answer);
    expect(await code(inDevelopment())).toBe(`409:${expected}`);
    nothingWritten();
  });

  test('requeue: a failure before any call is replaced without asking Bitrix; one with call evidence is not', async () => {
    Object.assign(event, { status: 'failed', last_error: 'e2e_precheck:lookup_not_conclusive', external_call_started_at: null });
    expect(await requeue()).toMatchObject({ status: 'pending', newEventId: 100 });
    expect(api.findDealsByReference).not.toHaveBeenCalled();
    setUp(serviceKey);
    expect(await code(requeue())).toBe('409:external_call_evidence');
    expect(created).toHaveLength(0);
  });
});

// ---- live production E2E allowlist in recovery ---------------------------------------------------------------------------------------------------
describe('live production E2E allowlist in recovery', () => {
  const LIVE_ENV = () => ({
    BITRIX_SYNC_ENABLED: 'true',
    BITRIX_DEAL_PROFILE: 'actual',
    [FLAGS[S]]: 'true',
    NODE_ENV: 'production',
    DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod',
    BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: '3:12',
    BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  const matchingDeal = (over = {}) => ({
    ID: '55',
    CATEGORY_ID: '0',
    STAGE_ID: 'NEW',
    UF_CRM_1795176618: REF,
    UF_CRM_6A2FB92FE1881: ['2848'],
    [ACTUAL_FIELD.PATIENT_NAME]: 'Asha Rao',
    ...over,
  });
  const adopt = (over = {}) => recover({ mode: 'adopt_deal', reasonCode: 'deal_found_in_bitrix', dealId: '55', env: LIVE_ENV(), ...over });

  beforeEach(() => {
    setUp(S);
    api.findDealsByReference.mockResolvedValue({ status: 'single', dealIds: ['55'], stageId: 'NEW' });
    api.getDeal.mockResolvedValue({ status: 'ok', deal: matchingDeal() });
  });

  test('recovery selects serviceRequestId, request id and userId on the initial Case lookup', async () => {
    await adopt();
    expect(prisma.case.findUnique).toHaveBeenCalledWith({
      where: { id: 7 },
      select: { referenceNumber: true, serviceRequestId: true, serviceRequest: { select: { id: true, userId: true, serviceKey: true, patientName: true } } },
    });
  });

  test('an allowlisted Stretcher target adopts its verified Deal without BITRIX_COMMERCIAL_E2E_RUN_ID', async () => {
    api.getDeal.mockResolvedValue({ status: 'ok', deal: matchingDeal({ [ACTUAL_FIELD.PATIENT_NAME]: '  Asha Rao  ' }) });
    expect(await adopt()).toMatchObject({ status: 'completed', bitrixDealId: '55', newEventId: null });
    expect(link).toMatchObject({ bitrixDealId: '55', categoryId: '0', profile: 'actual' });
    expect(audit).toHaveLength(1);
  });

  test.each([
    ['wrong owner', () => { kase.serviceRequest.userId = 99; }],
    ['wrong request ID', () => { kase.serviceRequest.id = 4; }],
  ])('recovery rejects %s against the allowlist', async (_name, mutate) => {
    mutate();
    expect(await code(adopt())).toBe('409:e2e_identity_not_verified');
    nothingWritten();
    expect(link.bitrixDealId).toBeNull();
  });

  test('recovery rejects an expired target', async () => {
    const expiredEnv = { ...LIVE_ENV(), BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: new Date(Date.now() - 1000).toISOString() };
    expect(await code(adopt({ env: expiredEnv }))).toBe('409:e2e_identity_not_verified');
    nothingWritten();
  });

  test.each([
    ['different patient name on Bitrix Deal', { [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }],
    ['missing patient name on Bitrix Deal', { [ACTUAL_FIELD.PATIENT_NAME]: undefined }],
    ['wrong Required Service on Bitrix Deal', { UF_CRM_6A2FB92FE1881: ['2850'] }],
    ['wrong Category on Bitrix Deal', { CATEGORY_ID: '38' }],
    ['wrong reference on Bitrix Deal', { UF_CRM_1795176618: 'HC-999999' }],
  ])('recovery rejects %s', async (_name, dealOver) => {
    api.getDeal.mockResolvedValue({ status: 'ok', deal: matchingDeal(dealOver) });
    expect(await code(adopt())).toBe('409:e2e_identity_not_verified');
    nothingWritten();
    expect(link.bitrixDealId).toBeNull();
  });

  test('recovery rejects ownership change under transaction lock', async () => {
    const txCase = { ...kase, serviceRequest: { ...kase.serviceRequest, userId: 99 }, bitrixDealLink: link };
    prisma.$transaction.mockImplementation(async (cb) => cb({
      $queryRaw: jest.fn(async () => [{ ...event, event_type: 'bitrix.deal.create' }]),
      $executeRaw: jest.fn(async () => 1),
      case: { findUnique: jest.fn(async () => txCase) },
      integrationOutbox: { create: jest.fn() },
      bitrixDealLink: { update: jest.fn() },
      auditLog: { create: jest.fn() },
    }));
    expect(await code(adopt())).toBe('409:event_changed');
    expect(link.bitrixDealId).toBeNull();
    expect(audit).toHaveLength(0);
  });

  describe('TOCTOU identity checks between initial read and locked Case read', () => {
    const withLockedCase = (lockedCase) => {
      prisma.$transaction.mockImplementation(async (cb) => cb({
        $queryRaw: jest.fn(async () => [{ ...event, event_type: 'bitrix.deal.create' }]),
        $executeRaw: jest.fn(async () => 1),
        case: { findUnique: jest.fn(async () => ({ ...lockedCase, bitrixDealLink: link })) },
        integrationOutbox: { create: jest.fn() },
        bitrixDealLink: { update: jest.fn(({ data }) => Object.assign(link, data)) },
        auditLog: { create: jest.fn(async ({ data }) => { audit.push(data); }) },
      }));
    };

    test.each([
      ['patientName changes to another patient', () => ({ ...kase, serviceRequest: { ...kase.serviceRequest, patientName: 'Priya Nair' } }), {}],
      ['patientName changes to E2E marker even when E2E run id is set', () => ({ ...kase, serviceRequest: { ...kase.serviceRequest, patientName: 'E2E-TEST RUN-20261127-001' } }), { BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001' }],
      ['userId changes to another allowlisted owner', () => ({ ...kase, serviceRequest: { ...kase.serviceRequest, userId: 13 } }), { BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: '3:12,3:13' }],
      ['request id changes to another allowlisted request', () => ({ ...kase, serviceRequestId: 4, serviceRequest: { ...kase.serviceRequest, id: 4 } }), { BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: '3:12,4:12' }],
      ['serviceKey changes', () => ({ ...kase, serviceRequest: { ...kase.serviceRequest, serviceKey: W } }), {}],
      ['Case referenceNumber changes', () => ({ ...kase, referenceNumber: 'HC-999999' }), {}],
    ])('rejects with 409:event_changed when %s under lock (and makes no Bitrix call inside tx)', async (_name, makeLocked, envOver) => {
      withLockedCase(makeLocked());
      const env = { ...LIVE_ENV(), ...envOver };
      api.findDealsByReference.mockClear();
      api.getDeal.mockClear();
      expect(await code(adopt({ env }))).toBe('409:event_changed');
      expect(link.bitrixDealId).toBeNull();
      expect(audit).toHaveLength(0);
      expect(api.findDealsByReference).toHaveBeenCalledTimes(1);
      expect(api.getDeal).toHaveBeenCalledTimes(1);
    });

    test('rejects with 409:event_changed when Case serviceRequestId differs even with unchanged serviceRequest object', async () => {
      prisma.case.findUnique.mockResolvedValueOnce({
        referenceNumber: REF,
        serviceRequestId: 4,
        serviceRequest: { id: kase.serviceRequest.id, userId: kase.serviceRequest.userId, serviceKey: kase.serviceRequest.serviceKey, patientName: kase.serviceRequest.patientName },
      });
      withLockedCase({ ...kase, serviceRequestId: 3 });
      api.findDealsByReference.mockClear();
      api.getDeal.mockClear();
      expect(await code(adopt())).toBe('409:event_changed');
      expect(link.bitrixDealId).toBeNull();
      expect(audit).toHaveLength(0);
      expect(api.findDealsByReference).toHaveBeenCalledTimes(1);
      expect(api.getDeal).toHaveBeenCalledTimes(1);
    });

    test('allows adoption when only surrounding whitespace on patientName differs under lock', async () => {
      withLockedCase({ ...kase, serviceRequest: { ...kase.serviceRequest, patientName: '  Asha Rao  ' } });
      expect(await adopt()).toMatchObject({ status: 'completed', bitrixDealId: '55', newEventId: null });
      expect(link.bitrixDealId).toBe('55');
      expect(audit).toHaveLength(1);
    });
  });
});

// ---- Commercial Wheelchair activation cutoff in recovery -----------------------------------------------------------------------------------------
describe('Commercial Wheelchair activation cutoff in recovery', () => {
  const CUTOFF = '2025-06-01T00:00:00.000Z';
  const BEFORE_CUTOFF = new Date('2025-05-31T23:59:59.999Z');
  const AT_CUTOFF = new Date(CUTOFF);
  const AFTER_CUTOFF = new Date('2025-06-01T00:00:00.001Z');

  const envWithCutoff = (value) => ({ ...ENV, [WHEELCHAIR_CUTOFF_VAR]: value });
  const prepareMode = (mode) => {
    if (mode === 'requeue') {
      Object.assign(event, { status: 'failed', last_error: 'mapping:mobile_not_e164', external_call_started_at: null });
      return { mode: 'requeue', reasonCode: 'data_corrected' };
    }
    return { mode: 'confirm_no_deal', reasonCode: 'checked_in_bitrix' };
  };
  const noMutationsWritten = () => {
    expect(created).toHaveLength(0);
    expect(audit).toHaveLength(0);
    expect(link.syncStatus).toBe('error');
    expect(link.bitrixDealId).toBeNull();
    expect(tx.integrationOutbox.create).not.toHaveBeenCalled();
    expect(tx.bitrixDealLink.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  };

  test.each([['requeue'], ['confirm_no_deal']])(
    'production-data Wheelchair %s refuses a request created before the cutoff before any mutation',
    async (mode) => {
      setUp(W);
      kase.serviceRequest.createdAt = BEFORE_CUTOFF;
      const err = await recover({ env: envWithCutoff(CUTOFF), ...prepareMode(mode) }).catch((e) => e);
      expect(err).toBeInstanceOf(RecoveryError);
      expect(err.status).toBe(409);
      expect(err.code).toBe('commercial_wheelchair_request_before_activation_cutoff');
      expect(err.message).toMatch(/Wheelchair/i);
      noMutationsWritten();
    },
  );

  test.each([['requeue'], ['confirm_no_deal']])(
    'missing Wheelchair cutoff fails closed for %s before any mutation',
    async (mode) => {
      setUp(W);
      kase.serviceRequest.createdAt = AFTER_CUTOFF;
      const err = await recover({ env: envWithCutoff(undefined), ...prepareMode(mode) }).catch((e) => e);
      expect(err).toBeInstanceOf(RecoveryError);
      expect(err.status).toBe(409);
      expect(err.code).toBe('commercial_wheelchair_activation_cutoff_missing_or_invalid');
      noMutationsWritten();
    },
  );

  test.each([
    ['requeue', ''],
    ['requeue', '2025-06-01'],
    ['requeue', '2025-06-01T00:00:00Z'],
    ['confirm_no_deal', ''],
    ['confirm_no_deal', '2025-06-01'],
    ['confirm_no_deal', '2025-06-01T00:00:00Z'],
  ])(
    'invalid Wheelchair cutoff (%s, %j) fails closed before any mutation',
    async (mode, invalidValue) => {
      setUp(W);
      kase.serviceRequest.createdAt = AFTER_CUTOFF;
      const err = await recover({ env: envWithCutoff(invalidValue), ...prepareMode(mode) }).catch((e) => e);
      expect(err).toBeInstanceOf(RecoveryError);
      expect(err.status).toBe(409);
      expect(err.code).toBe('commercial_wheelchair_activation_cutoff_missing_or_invalid');
      noMutationsWritten();
    },
  );

  test.each([['requeue'], ['confirm_no_deal']])(
    'Wheelchair %s allows a request created exactly at the cutoff',
    async (mode) => {
      setUp(W);
      kase.serviceRequest.createdAt = AT_CUTOFF;
      const result = await recover({ env: envWithCutoff(CUTOFF), ...prepareMode(mode) });
      expect(result).toMatchObject({ mode, status: 'pending', newEventId: 100 });
      expect(created).toHaveLength(1);
      expect(audit).toHaveLength(1);
    },
  );

  test.each([['requeue'], ['confirm_no_deal']])(
    'Wheelchair %s allows a request created after the cutoff',
    async (mode) => {
      setUp(W);
      kase.serviceRequest.createdAt = AFTER_CUTOFF;
      const result = await recover({ env: envWithCutoff(CUTOFF), ...prepareMode(mode) });
      expect(result).toMatchObject({ mode, status: 'pending', newEventId: 100 });
      expect(created).toHaveLength(1);
      expect(audit).toHaveLength(1);
    },
  );

  test('Wheelchair adopt_deal remains unaffected when pre-cutoff or when cutoff is missing/invalid', async () => {
    for (const [createdAt, cutoffVal] of [
      [BEFORE_CUTOFF, CUTOFF],
      [BEFORE_CUTOFF, undefined],
      [AFTER_CUTOFF, 'not-a-timestamp'],
    ]) {
      setUp(W);
      kase.serviceRequest.createdAt = createdAt;
      api.findDealsByReference.mockResolvedValue({ status: 'single', dealIds: ['55'], stageId: 'NEW' });
      const result = await recover({
        env: envWithCutoff(cutoffVal),
        mode: 'adopt_deal',
        reasonCode: 'deal_found_in_bitrix',
        dealId: '55',
      });
      expect(result).toMatchObject({ mode: 'adopt_deal', status: 'completed', bitrixDealId: '55', newEventId: null });
      expect(link).toMatchObject({ bitrixDealId: '55', syncStatus: 'synced' });
      expect(created).toHaveLength(0);
      expect(audit).toHaveLength(1);
    }
  });

  test.each([
    [S, 'requeue'],
    [S, 'confirm_no_deal'],
    [PC, 'requeue'],
    [PC, 'confirm_no_deal'],
  ])(
    '%s %s remains unchanged even with pre-cutoff createdAt and missing/invalid Wheelchair cutoff',
    async (serviceKey, mode) => {
      setUp(serviceKey);
      kase.serviceRequest.createdAt = BEFORE_CUTOFF;
      const env = { ...ENV, [WHEELCHAIR_CUTOFF_VAR]: undefined };
      const result = await recover({ env, ...prepareMode(mode) });
      expect(result).toMatchObject({ mode, status: 'pending', newEventId: 100 });
      expect(created).toHaveLength(1);
      expect(audit).toHaveLength(1);
    },
  );

  test('cutoff check uses the current locked ServiceRequest inside the transaction, not the pre-transaction lookup', async () => {
    setUp(W);
    // Pre-transaction lookup has no createdAt (or even a post-cutoff createdAt), while the locked ServiceRequest has a pre-cutoff createdAt.
    prisma.case.findUnique.mockResolvedValueOnce({
      referenceNumber: REF,
      serviceRequestId: kase.serviceRequestId,
      serviceRequest: { id: kase.serviceRequest.id, userId: kase.serviceRequest.userId, serviceKey: W, patientName: kase.serviceRequest.patientName, createdAt: AFTER_CUTOFF },
    });
    kase.serviceRequest.createdAt = BEFORE_CUTOFF;
    expect(await code(recover({ env: envWithCutoff(CUTOFF), ...prepareMode('requeue') }))).toBe('409:commercial_wheelchair_request_before_activation_cutoff');
    noMutationsWritten();
  });

  test('outside production-data mode, Wheelchair recovery is unaffected by missing or pre-cutoff timestamps', async () => {
    setUp(W);
    kase.serviceRequest.patientName = 'E2E-TEST RUN-20261127-001';
    kase.serviceRequest.createdAt = BEFORE_CUTOFF;
    const devEnv = {
      BITRIX_SYNC_ENABLED: 'true',
      BITRIX_DEAL_PROFILE: 'actual',
      [FLAGS[W]]: 'true',
      BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001',
    };
    const result = await recover({ env: devEnv, ...prepareMode('confirm_no_deal') });
    expect(result).toMatchObject({ mode: 'confirm_no_deal', status: 'pending', newEventId: 100 });
    expect(created).toHaveLength(1);
  });
});
