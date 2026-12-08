/* global describe, test, expect, jest, beforeEach */
// Step 10 Phase 2: ownership, eligibility, Deal verification, environment protection and capability switches for Deal document sharing.
// No database and no network: the REAL worker and the REAL Bitrix24 API client run against an in-memory record and a stand-in network.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/middleware/upload.middleware', () => ({ UPLOAD_DIR: require('os').tmpdir() }));

const worker = require('../../src/modules/bitrix/deal-document-worker.service');
const store = require('../../src/modules/bitrix/deal-document.store');
const api = require('../../src/modules/bitrix/bitrix-deal.api');
const safeguards = require('../../src/modules/bitrix/deal-document-safeguards');
const { serviceCapabilityStatus, reportCommercialDealConfiguration } = require('../../src/modules/bitrix/deal-services');
const marker = require('../../src/common/safety/test-data-marker');
const { E2E_NAME_PREFIX } = require('../../src/modules/request-review/e2e-document-verification');

const PC = 'privatecharter';
const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const DOCS = 'BITRIX_COMMERCIAL_DOCUMENTS_ENABLED';
const SYNC = 'BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED';
const QUOTE = 'BITRIX_COMMERCIAL_QUOTATION_ENABLED';
const BASE = { BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual', BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001' };
const COMMERCIAL_ON = { ...BASE, [DOCS]: 'true' };
const PC_ON = { ...BASE, BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' };
const WEBHOOK = { BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-token/' };
const SERVICE_FIELD = 'UF_CRM_6A2FB92FE1881';
const REFERENCE_FIELD = 'UF_CRM_1795176618';
const FILES_FIELD = 'UF_CRM_1795447841';
const VALUE = { [PC]: '2844', [S]: '2848', [W]: '2850' };
const PDF = Buffer.from('%PDF-1.4 a synthetic report');
const SHA = 'a'.repeat(64);

// ---- one record: a patient (12), their request (61), its Case (7), the Deal link (5) and one document -----------------------------------------
function record(serviceKey, over = {}) {
  const commercial = serviceKey !== PC;
  const reference = commercial ? 'REQ-1061' : 'CASE-1007';
  const request = { id: 61, userId: 12, serviceKey, referenceNumber: 'REQ-1061', status: 'submitted', reviewStatus: commercial ? null : 'approved', bitrixLeadId: null, patientName: 'E2E-TEST RUN-20261127-001', ...over.request };
  const caseRecord = { id: 7, referenceNumber: reference, serviceRequestId: 61, status: 'submitted', serviceRequest: request, ...over.caseRecord };
  const link = { id: 5, caseId: 7, bitrixDealId: '9001', categoryId: '0', profile: 'actual', ...over.link };
  const document = commercial
    ? { id: 31, caseId: 7, type: 'Medical Report', name: 'report.pdf', fileUrl: 'case-documents/x.pdf', fileSizeBytes: PDF.length, sha256: SHA, scanStatus: 'clean', uploadedByUserId: 12, ...over.document }
    : { id: 31, serviceRequestId: 61, originalName: 'report.pdf', storageKey: 'r.pdf', sizeBytes: PDF.length, sha256: SHA, scanStatus: 'clean', reviewStatus: 'approved', uploadedByUserId: 12, ...over.document };
  return { request, caseRecord, link, document, kind: commercial ? 'case' : 'request' };
}
const dealFor = (serviceKey, over = {}) => ({ ID: '9001', CATEGORY_ID: '0', [REFERENCE_FIELD]: serviceKey === PC ? 'CASE-1007' : 'REQ-1061', [SERVICE_FIELD]: [VALUE[serviceKey]], UF_CRM_1795169868: 'E2E-TEST RUN-20261127-001', ...over });
const ownershipOf = (r) => safeguards.documentOwnershipProblem({ caseRecord: r.caseRecord, link: r.link, kind: r.kind, document: r.document });

// ---- ownership ---------------------------------------------------------------------------------------------------------------------------------
describe.each([[PC], [S], [W]])('ownership of a %s document', (key) => {
  test('the right patient, request, Case, link and document pass', () => {
    expect(ownershipOf(record(key))).toBeNull();
  });

  test.each([
    ['another patient uploaded it', { document: { uploadedByUserId: 99 } }, 'patient_mismatch'],
    ['no uploader is recorded (clientUploadId proves nothing)', { document: { uploadedByUserId: null, clientUploadId: '11111111-1111-4111-8111-111111111111' } }, 'provenance_unverified'],
    ['the request has another patient', { request: { userId: 13 } }, 'patient_mismatch'],
    ['the Case belongs to another request', { caseRecord: { serviceRequestId: 62 } }, 'case_request_mismatch'],
    ['the Deal link belongs to another Case', { link: { caseId: 8 } }, 'deal_link_mismatch'],
    ['the service is not supported', { request: { serviceKey: 'ground' } }, 'service_not_supported'],
  ])('%s: refused', (_name, over, code) => {
    expect(ownershipOf(record(key, over))).toBe(code);
  });

  test('a missing document, or a source from the wrong table, is refused', () => {
    const r = record(key);
    expect(ownershipOf({ ...r, document: null })).toBe('document_missing');
    expect(ownershipOf({ ...r, kind: r.kind === 'case' ? 'request' : 'case' })).toBe('document_source_mismatch');
  });
});

describe('what belongs to one source only', () => {
  test('a Private Charter document of another request is refused', () => {
    expect(ownershipOf(record(PC, { document: { serviceRequestId: 62 } }))).toBe('document_request_mismatch');
  });
  test.each([
    ['a document of another Case', { document: { caseId: 8 } }, 'document_case_mismatch'],
    ['something that is not a Medical Report', { document: { type: 'Passport' } }, 'document_type_not_allowed'],
    ['a Case reference that is not the request reference', { caseRecord: { referenceNumber: 'REQ-9' } }, 'case_reference_mismatch'],
  ])('Commercial: %s is refused', (_name, over, code) => {
    expect(ownershipOf(record(S, over))).toBe(code);
  });
  test('a Corporate Case (no service request) is never owned', () => {
    const r = record(S);
    expect(ownershipOf({ ...r, caseRecord: { ...r.caseRecord, serviceRequestId: null, serviceRequest: null } })).toBe('case_or_request_missing');
  });
  test('a share names exactly one source', () => {
    expect(safeguards.shareSourceOf({ requestDocumentId: 1, requestDocument: { id: 1 } })).toEqual({ kind: 'request', document: { id: 1 } });
    expect(safeguards.shareSourceOf({ requestDocumentId: null, sourceCaseDocumentId: 2, sourceCaseDocument: { id: 2 } })).toEqual({ kind: 'case', document: { id: 2 } });
    expect(safeguards.shareSourceOf({ requestDocumentId: 1, sourceCaseDocumentId: 2 })).toBeNull();
    expect(safeguards.shareSourceOf({ requestDocumentId: null, sourceCaseDocumentId: null, caseDocumentId: 3 })).toBeNull(); // the Case copy is never a source
  });
  test.each([
    ['a closed Case', { caseRecord: { status: 'cancelled' } }, 'case_closed'],
    ['a record excluded from Bitrix', { request: { patientName: 'ZZ-SYNTHETIC X' } }, 'test_record'],
    ['a test-pipeline link', { link: { categoryId: '38', profile: 'test' } }, 'deal_link_not_actual'],
    ['an unscanned file', { document: { scanStatus: null } }, 'document_not_clean'],
    ['a file with no checksum', { document: { sha256: null } }, 'document_not_clean'],
  ])('Commercial sharing: %s is not eligible', (_name, over, code) => {
    const r = record(S, over);
    expect(safeguards.shareEligibilityProblem(r)).toBe(code);
  });
});

// ---- the Deal ----------------------------------------------------------------------------------------------------------------------------------
describe('Deal verification', () => {
  const check = (key, deal = {}, over = {}, env = BASE) => { const r = record(key, over); return safeguards.dealVerificationProblem({ caseRecord: r.caseRecord, link: r.link, deal: dealFor(key, deal), env }); };
  // Explicitly configured production: a real patient is not an E2E record.
  const REAL_PRODUCTION = { ...BASE, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.internal:3306/humancare' };
  const REAL_PATIENT = { request: { patientName: 'Asha Rao' } };

  test.each([[PC], [S], [W]])('%s: its own Deal passes', (key) => { expect(check(key)).toBeNull(); });

  test.each([[PC], [S], [W]])('%s: wrong Deal ID, category or reference is refused', (key) => {
    expect(check(key, { ID: '9002' })).toBe('deal_id_mismatch');
    expect(check(key, { CATEGORY_ID: '38' })).toBe('category_mismatch');
    expect(check(key, { [REFERENCE_FIELD]: 'REQ-0000' })).toBe('reference_mismatch');
  });

  test.each([
    [S, ['2850'], 'travel_type_mismatch'], [W, ['2848'], 'travel_type_mismatch'], [S, ['2848', '2850'], 'travel_type_mismatch'],
    [S, ['2844'], 'service_value_mismatch'], [S, ['2848', '2844'], 'service_value_mismatch'], [W, [], 'service_value_mismatch'], [W, false, 'service_value_mismatch'],
    [PC, ['2848'], 'service_value_mismatch'], [PC, ['2846'], 'service_value_mismatch'], [PC, ['2844', '2850'], 'service_value_mismatch'],
  ])('%s with Required Service %j: %s', (key, value, code) => {
    expect(check(key, { [SERVICE_FIELD]: value })).toBe(code);
  });

  test('numbers and extra add-on values are accepted; an empty value is accepted for Private Charter only (its Category 0 mapper writes none)', () => {
    expect(check(S, { [SERVICE_FIELD]: [2848, 2924] }, REAL_PATIENT, REAL_PRODUCTION)).toBeNull();
    expect(check(S, { [SERVICE_FIELD]: [2848, 2924] })).toBe('e2e_required_service_mismatch'); // an E2E Deal carries exactly its travel type's value
    for (const value of [undefined, [], false, '']) expect(check(PC, { [SERVICE_FIELD]: value })).toBeNull();
  });

  test('a Commercial link must be an actual-pipeline link; a legacy Private Charter link is still read as the test pipeline', () => {
    expect(check(S, {}, { link: { categoryId: '38', profile: 'test' } })).toBe('category_mismatch');
    expect(check(S, {}, { link: { categoryId: null, profile: null } })).toBe('category_mismatch');
    expect(check(PC, { CATEGORY_ID: '38', UF_CRM_1794548440549: 'CASE-1007' }, { link: { categoryId: null, profile: null } })).toBeNull();
    expect(check(PC, {}, { link: { profile: 'test' } })).toBe('link_profile_mismatch');
  });
});

// ---- the environment ---------------------------------------------------------------------------------------------------------------------------
describe('the E2E-TEST marker and what counts as production', () => {
  const PROD = { NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@production-db.example.invalid:3306/humancare_production' };

  test('production needs NODE_ENV, the explicit switch AND a database that is not a development one', () => {
    expect(marker.isProductionDataEnvironment(PROD)).toBe(true);
    expect(marker.testMarkerProblem('Asha Rao', PROD)).toBeNull();
  });

  test.each([
    ['NODE_ENV production alone', { BITRIX_PRODUCTION_DATA_ENABLED: undefined }],
    ['the switch alone', { NODE_ENV: 'development' }],
    ['no NODE_ENV', { NODE_ENV: undefined }],
    ['a switch that is not exactly "true"', { BITRIX_PRODUCTION_DATA_ENABLED: 'TRUE' }],
    ['the development database', { DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev' }],
    ['the approved local worldwide development database', { DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_worldwide_dev' }],
    ['the worldwide development database in capitals', { DATABASE_URL: 'mysql://u:p@localhost:3306/HUMANCARE_WORLDWIDE_DEV' }],
    ['the test database', { DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_test' }],
  ])('%s is not production: the marker is required', (_name, over) => {
    const env = { ...PROD, ...over };
    expect(marker.isProductionDataEnvironment(env)).toBe(false);
    expect(marker.testMarkerProblem('Asha Rao', env)).toBe('test_marker_required');
    expect(marker.testMarkerProblem('E2E-TEST Asha', env)).toBeNull();
  });

  test.each([['e2e-test x'], [' E2E-TEST x'], ['x E2E-TEST'], ['ZZ-SYNTHETIC x'], [''], [null], [undefined]])('%p is not the marker', (name) => {
    expect(marker.testMarkerProblem(name, {})).toBe('test_marker_required');
  });

  test('it is the same marker the synthetic tooling uses', () => { expect(marker.TEST_MARKER).toBe(E2E_NAME_PREFIX); });
});

// ---- capability switches -----------------------------------------------------------------------------------------------------------------------
describe('Commercial capability switches', () => {
  const allowed = (capability, env, key = S) => serviceCapabilityStatus(key, capability, env).allowed;
  const NEW = [['documents_share', DOCS], ['stage_sync', SYNC], ['quotation', QUOTE]];

  test.each(NEW)('%s: off by default, on only for exactly "true", and independent of every other flag', (capability, flag) => {
    for (const key of [S, W]) {
      expect(allowed(capability, BASE, key)).toBe(false);
      for (const value of ['', 'false', 'TRUE', '1', 'yes', ' true']) expect(allowed(capability, { ...BASE, [flag]: value }, key)).toBe(false);
      expect(allowed(capability, { ...BASE, [flag]: 'true' }, key)).toBe(true);
      expect(allowed(capability, { ...BASE, [flag]: 'true', BITRIX_SYNC_ENABLED: 'false' }, key)).toBe(false);
      expect(allowed(capability, { ...BASE, [flag]: 'true', BITRIX_DEAL_PROFILE: 'test' }, key)).toBe(false);
    }
    for (const [other, otherFlag] of NEW.filter(([c]) => c !== capability)) expect(allowed(other, { ...BASE, [flag]: 'true' })).toBe(otherFlag === flag);
  });

  test('the Deal creation flags give no capability, and a capability flag creates no Deals', () => {
    const dealFlags = { ...BASE, BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED: 'true', BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED: 'true' };
    for (const [capability] of NEW) expect(allowed(capability, dealFlags)).toBe(false);
    expect(allowed('deal', { ...BASE, [DOCS]: 'true', [SYNC]: 'true', [QUOTE]: 'true' })).toBe(false);
  });

  test('removal needs the master switch and the actual profile, not the documents flag', () => {
    expect(allowed('documents_revoke', BASE)).toBe(true);
    expect(allowed('documents_revoke', { ...BASE, [DOCS]: 'false' })).toBe(true);
    expect(allowed('documents_revoke', { ...COMMERCIAL_ON, BITRIX_SYNC_ENABLED: 'false' })).toBe(false);
    expect(allowed('documents_revoke', { ...COMMERCIAL_ON, BITRIX_DEAL_PROFILE: '' })).toBe(false);
  });

  test('Private Charter keeps its own rule; unknown services and capabilities are refused', () => {
    for (const capability of ['documents_share', 'documents_revoke', 'stage_sync']) {
      expect(allowed(capability, PC_ON, PC)).toBe(true);
      expect(allowed(capability, COMMERCIAL_ON, PC)).toBe(false);
      expect(allowed(capability, { ...PC_ON, PRIVATE_CHARTER_REVIEW_WORKFLOW: '' }, PC)).toBe(false);
    }
    // called directly: the local helper would replace an undefined key with its default
    for (const key of ['ground', 'commercialair', undefined, null]) expect(serviceCapabilityStatus(key, 'documents_share', COMMERCIAL_ON).allowed).toBe(false);
    expect(serviceCapabilityStatus(S, 'anything', COMMERCIAL_ON)).toEqual({ allowed: false, reason: 'unknown_capability' });
  });

  test('an invalid capability value is alerted by name, never its value', () => {
    const log = { error: jest.fn() };
    reportCommercialDealConfiguration({ [DOCS]: 'sesame', [SYNC]: 'false' }, log);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0][0]).toContain(DOCS);
    expect(log.error.mock.calls[0][0]).not.toContain('sesame');
  });
});

// ---- the API client ----------------------------------------------------------------------------------------------------------------------------
describe('the API client checks the switch of the service and capability that call it', () => {
  let sent;
  const fetchImpl = async (url) => { sent.push(url.split('/').pop()); return { status: 200, ok: true, text: async () => JSON.stringify({ result: { item: { id: 9001, [FILES_FIELD]: [] } } }) }; };
  const options = (env, serviceKey, capability) => ({ env: { ...env, ...WEBHOOK }, fetchImpl, serviceKey, capability, documentsField: FILES_FIELD, documentsMultiple: true });
  beforeEach(() => { sent = []; });

  const calls = (opts) => [
    () => api.getDeal('9001', opts), () => api.getDealFiles('9001', opts), () => api.updateDealFiles('9001', [{ id: '1' }], opts).catch((err) => ({ status: 'refused', reason: err.code })),
  ];

  test.each([
    ['sharing with the documents flag on', COMMERCIAL_ON, 'documents_share', true],
    ['sharing with the documents flag off', BASE, 'documents_share', false],
    ['removal with the documents flag off', BASE, 'documents_revoke', true],
    ['removal with the master switch off', { ...COMMERCIAL_ON, BITRIX_SYNC_ENABLED: 'false' }, 'documents_revoke', false],
    ['a capability the client does not serve', { ...COMMERCIAL_ON, [QUOTE]: 'true' }, 'payments', false],
    ['quotation retrieval with the documents flag on and the quotation flag off', COMMERCIAL_ON, 'quotation', false],
    ['quotation retrieval with the quotation flag on', { ...COMMERCIAL_ON, [QUOTE]: 'true' }, 'quotation', true],
    ['no capability (Deal creation), documents flag only', COMMERCIAL_ON, undefined, false],
  ])('Commercial %s -> reaches Bitrix: %s', async (_name, env, capability, reaches) => {
    for (const call of calls(options(env, S, capability))) await call();
    expect(sent.length > 0).toBe(reaches);
    if (reaches) expect(sent).toEqual(['crm.deal.get.json', 'crm.item.get.json', 'crm.item.update.json']);
  });

  test('a Private Charter call (no service key) is checked as before, whatever capability is named', async () => {
    for (const call of calls(options(PC_ON, undefined, 'documents_share'))) await call();
    expect(sent).toHaveLength(3);
    sent = [];
    for (const call of calls(options(COMMERCIAL_ON, undefined, 'documents_share'))) await call();
    expect(sent).toEqual([]);
  });
});

// ---- the worker --------------------------------------------------------------------------------------------------------------------------------
describe('the document worker applies the safeguards before it reads or writes anything', () => {
  let world; let network; let calls; let ctx;

  function setUp(key, { over = {}, deal = {}, kind = 'attach', env, claim = {} } = {}) {
    const r = record(key, over);
    const share = {
      id: 1, dealLinkId: 5, requestDocumentId: key === PC ? 31 : null, sourceCaseDocumentId: key === PC ? null : 31, requestDocument: key === PC ? r.document : null,
      sourceCaseDocument: key === PC ? null : r.document, sha256: SHA, detectedType: 'pdf', shareToken: 'HC-C31G1-aaaaaaaa', tryCount: 1, attempts: 0, authorizedAt: new Date(),
      status: kind === 'attach' ? 'authorized' : 'revoking', bitrixFileId: kind === 'attach' ? null : '55', fileIdsBefore: kind === 'attach' ? null : [],
      dealLink: { ...r.link, case: r.caseRecord },
    };
    world = { share, event: { status: 'processing' }, files: kind === 'attach' ? ['11'] : ['11', '55'], deal: dealFor(key, deal), audit: [] };
    calls = [];
    network = async (url, options) => {
      const method = url.split('/').pop().replace('.json', '');
      calls.push(method);
      const body = JSON.parse(options.body);
      let result = world.deal;
      if (method === 'crm.item.get') result = { item: { id: 9001, [FILES_FIELD]: world.files.map((id) => ({ id: Number(id) })) } };
      if (method === 'crm.item.update') { world.files = body.fields.ufCrm_1795447841.map((f) => (f.id ? String(f.id) : '77')); result = { item: { id: 9001 } }; }
      return { status: 200, ok: true, text: async () => JSON.stringify({ result }) };
    };
    const tx = {
      bitrixDealDocument: { update: jest.fn(async ({ data }) => { Object.assign(world.share, data); }), findUnique: jest.fn(async () => ({ status: world.share.status })) },
      integrationOutbox: { create: jest.fn(async () => undefined) },
      auditLog: { create: jest.fn(async ({ data }) => { world.audit.push(data); }) },
    };
    const wrap = (name) => (...args) => api[name](...args.slice(0, -1), { ...args[args.length - 1], fetchImpl: network });
    ctx = {
      env: { ...(env || (key === PC ? PC_ON : COMMERCIAL_ON)), ...WEBHOOK },
      log: { warn: jest.fn(), error: jest.fn(), log: jest.fn() }, notify: jest.fn(async () => true), workerId: 'w', now: () => Date.now(),
      readFile: jest.fn(async () => PDF),
      api: { getDeal: wrap('getDeal'), getDealFiles: wrap('getDealFiles'), updateDealFiles: wrap('updateDealFiles') },
      prisma: {
        $transaction: jest.fn(async (callback) => callback(tx)),
        requestEvent: { findMany: jest.fn(async () => []) },
        bitrixDealDocument: { findUnique: jest.fn(async () => world.share), update: tx.bitrixDealDocument.update, findMany: jest.fn(async () => [{ ...world.share }]) },
        integrationOutbox: { count: jest.fn(async () => 0) },
      },
      store: {
        ...store,
        loadEvent: jest.fn(async () => ({ eventType: kind === 'attach' ? store.ATTACH_EVENT : store.REMOVE_EVENT, payload: { shareId: 1, tryNumber: 1 } })),
        writeResult: jest.fn(async (_db, _claim, result) => { world.event = result; return 1; }),
        markExternalCallStarted: jest.fn(async () => true), acquireFileLease: jest.fn(async () => true), releaseFileLease: jest.fn(async () => undefined),
      },
    };
    return worker.processClaim(ctx, { id: 1, fromStatus: 'pending', attempts: 1, externalCallStartedAt: null, secondsSinceCall: null, ...claim });
  }
  const nothingTouched = () => { expect(ctx.readFile).not.toHaveBeenCalled(); expect(calls).toEqual([]); };
  const onlyVerified = () => { expect(ctx.readFile).not.toHaveBeenCalled(); expect(calls).toEqual(['crm.deal.get']); };

  test('Private Charter verifies the Deal first, and none of the Commercial safeguards apply', async () => {
    await setUp(PC, { over: { request: { patientName: 'Asha Rao', bitrixLeadId: 4 }, document: { uploadedByUserId: null } }, deal: { UF_CRM_1795169868: 'Asha Rao' } });
    expect(calls).toEqual(['crm.deal.get', 'crm.item.get', 'crm.item.update', 'crm.item.get']);
    expect(world.share).toMatchObject({ status: 'attached', bitrixFileId: '77' });
  });

  test('Private Charter: a Deal with another Case reference gets no file', async () => {
    await setUp(PC, { over: { request: { patientName: 'Asha Rao' } }, deal: { UF_CRM_1795169868: 'Asha Rao', [REFERENCE_FIELD]: 'CASE-0000' } });
    onlyVerified();
    expect(world.share).toMatchObject({ status: 'failed', lastError: 'deal:reference_mismatch' });
  });

  test('Private Charter still needs an approved request and a clean, unrejected file', async () => {
    for (const [over, code] of [[{ request: { reviewStatus: 'pending' } }, 'request_not_approved'], [{ document: { scanStatus: 'infected' } }, 'document_not_clean_and_approved'], [{ document: { reviewStatus: 'rejected' } }, 'document_not_clean_and_approved']]) {
      await setUp(PC, { over });
      nothingTouched();
      expect(world.share).toMatchObject({ status: 'failed', lastError: code });
    }
  });

  test.each([[S], [W]])('%s attaches after verifying the Deal first: Deal, file list, update, read back', async (key) => {
    await setUp(key);
    expect(calls).toEqual(['crm.deal.get', 'crm.item.get', 'crm.item.update', 'crm.item.get']);
    expect(world.share).toMatchObject({ status: 'attached', bitrixFileId: '77' });
    expect(ctx.readFile).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a wrong patient', { over: { document: { uploadedByUserId: 99 } } }, 'ownership:patient_mismatch'],
    ['an unrecorded uploader', { over: { document: { uploadedByUserId: null } } }, 'ownership:provenance_unverified'],
    ['a wrong Case', { over: { document: { caseId: 8 } } }, 'ownership:document_case_mismatch'],
    ['an unsupported service', { over: { request: { serviceKey: 'ground' } } }, 'ownership:service_not_supported'],
    ['a patient name without the marker', { over: { request: { patientName: 'Asha Rao' } } }, 'test_marker_required'],
    ['a closed Case', { over: { caseRecord: { status: 'completed' } } }, 'not_eligible:case_closed'],
  ])('%s: the share fails; no file is read and Bitrix is not contacted', async (_name, options, code) => {
    await setUp(S, options);
    nothingTouched();
    expect(world.share).toMatchObject({ status: 'failed', lastError: code });
  });

  test.each([
    ['wrong travel type', { [SERVICE_FIELD]: ['2850'] }, 'deal:travel_type_mismatch'],
    ['wrong service value', { [SERVICE_FIELD]: ['2854'] }, 'deal:service_value_mismatch'],
    ['wrong category', { CATEGORY_ID: '38' }, 'deal:category_mismatch'],
    ['wrong reference', { [REFERENCE_FIELD]: 'REQ-9' }, 'deal:reference_mismatch'],
    ['another Deal ID', { ID: '1' }, 'deal:deal_id_mismatch'],
  ])('a Deal with the %s goes to a person; only the Deal itself was read', async (_name, deal, code) => {
    await setUp(S, { deal });
    onlyVerified();
    expect(world.share.lastError).toBe(`manual_review_required:${code}`);
  });

  test('with the documents flag off nothing is sent and the event waits; a reconciliation stays one and reads nothing', async () => {
    await setUp(S, { env: BASE });
    nothingTouched();
    expect(world.event).toMatchObject({ status: 'pending', lastError: 'sharing_disabled' });
    await setUp(S, { env: BASE, claim: { fromStatus: 'ambiguous', externalCallStartedAt: new Date(), secondsSinceCall: 60 } });
    nothingTouched();
    expect(world.event).toMatchObject({ status: 'ambiguous', lastError: 'reconciling:sharing_disabled' });
  });

  test('a reconciliation is verified too: a wrong Deal is never adopted', async () => {
    await setUp(S, { deal: { [REFERENCE_FIELD]: 'REQ-9' }, claim: { fromStatus: 'ambiguous', externalCallStartedAt: new Date(), secondsSinceCall: 60 } });
    onlyVerified();
    expect(world.share.status).toBe('ambiguous');
  });

  test.each([[S], [W]])('%s: removal works with the documents flag off, after verification, keeping other files', async (key) => {
    await setUp(key, { kind: 'remove', env: BASE });
    expect(calls).toEqual(['crm.deal.get', 'crm.item.get', 'crm.item.update', 'crm.item.get']);
    expect(world.share.status).toBe('revoked');
    expect(world.files).toEqual(['11']);
  });

  test('removal is blocked with the master switch off', async () => {
    await setUp(S, { kind: 'remove', env: { ...COMMERCIAL_ON, BITRIX_SYNC_ENABLED: 'false' } });
    nothingTouched();
    expect(world.event).toMatchObject({ status: 'pending', lastError: 'revocation_disabled' });
    expect(world.share.status).toBe('revoking');
  });

  test.each([
    ['another patient\'s file', { over: { document: { uploadedByUserId: 99 } } }, 0],
    ['a Deal that is not this Case\'s', { deal: { [REFERENCE_FIELD]: 'REQ-9' } }, 1],
  ])('removal with %s changes nothing on the Deal and goes to a person', async (_name, options, dealReads) => {
    await setUp(S, { kind: 'remove', ...options });
    expect(calls.filter((c) => c !== 'crm.deal.get')).toEqual([]);
    expect(calls).toHaveLength(dealReads);
    expect(world.share.lastError).toMatch(/^manual_review_required:/);
    expect(world.files).toEqual(['11', '55']);
  });

  const WITHDRAWN = { request: { patientName: 'Asha Rao' }, document: { scanStatus: null }, caseRecord: { status: 'cancelled' } };

  test('removal for a real production patient does not need the marker, a clean scan or an open Case', async () => {
    const env = { ...COMMERCIAL_ON, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.internal:3306/humancare' };
    await setUp(S, { kind: 'remove', env, over: WITHDRAWN });
    expect(world.share.status).toBe('revoked');
  });

  test('outside production a removal from a Deal that is not verified as this E2E run writes nothing', async () => {
    await setUp(S, { kind: 'remove', over: WITHDRAWN });
    expect(calls).not.toContain('crm.item.update');
    expect(world.files).toEqual(['11', '55']);
    expect(world.share.status).not.toBe('revoked');
  });

  test.each([[S], [W]])('%s: a Deal without the exact patient name of this run gets no file write', async (key) => {
    for (const name of ['Asha Rao', undefined]) {
      await setUp(key, { deal: { UF_CRM_1795169868: name } });
      expect(calls).not.toContain('crm.item.update');
      expect(world.files).toEqual(['11']);
    }
  });

  test.each([[S], [W]])('%s: a real production patient\'s verified report is attached, keeping the other files, with no run id', async (key) => {
    const env = { ...COMMERCIAL_ON, BITRIX_COMMERCIAL_E2E_RUN_ID: undefined, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.internal:3306/humancare' };
    await setUp(key, { env, over: { request: { patientName: 'Asha Rao' } }, deal: { UF_CRM_1795169868: 'Asha Rao' } });
    expect(calls).toContain('crm.item.update');
    expect(world.files).toEqual(['11', '77']);
    expect(world.share.status).toBe('attached');
  });

  test('a Corporate Case is never touched', async () => {
    await setUp(S, { over: { caseRecord: { serviceRequestId: null, serviceRequest: null } } });
    nothingTouched();
  });

  test('selection is unchanged: only Private Charter events are offered to the worker', async () => {
    const db = { $queryRawUnsafe: jest.fn(async () => []) };
    await store.findCandidateIds(db, 'pending', 5);
    expect(db.$queryRawUnsafe.mock.calls[0]).toContain(PC);
    expect(db.$queryRawUnsafe.mock.calls[0]).not.toContain(S);
  });
});

// ---- authorizing a share -----------------------------------------------------------------------------------------------------------------------
describe('authorizing a new share', () => {
  const service = require('../../src/modules/bitrix/deal-document.service');
  const { prisma } = require('../../src/db/prisma');
  const PDF_FILE = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64, 0x20)]);
  let created; let readFile;

  function arrange(over = {}, key = S) {
    const r = record(key, over);
    created = [];
    readFile = jest.fn(async () => PDF_FILE);
    const tx = {
      $queryRaw: jest.fn(async () => []),
      serviceRequest: { findUnique: jest.fn(async () => r.request) },
      case: { findUnique: jest.fn(async () => ({ ...r.caseRecord, bitrixDealLink: r.link })) },
      requestDocument: { findFirst: jest.fn(async () => ({ ...r.document, supersededAt: null, caseDocumentId: 41 })) },
      document: { findFirst: jest.fn(async () => r.document) },
      bitrixDealDocument: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), create: jest.fn(async ({ data }) => { created.push(data); return { id: 1, ...data }; }) },
      integrationOutbox: { create: jest.fn(async () => undefined) }, requestEvent: { create: jest.fn(async () => undefined) }, auditLog: { create: jest.fn(async () => undefined) },
    };
    prisma.$transaction = jest.fn(async (callback) => callback(tx));
  }
  const authorize = (env = COMMERCIAL_ON) => service.authorizeShare({ requestId: 61, documentId: 31, adminId: 3, readFile, env }).then(() => null, (err) => err.publicCode);

  test.each([
    ['another patient', { document: { uploadedByUserId: 99 } }],
    ['an unrecorded uploader', { document: { uploadedByUserId: null } }],
    ['a request with a Lead', { request: { bitrixLeadId: 4 } }],
    ['no marker', { request: { patientName: 'Asha Rao' } }],
  ])('Private Charter with %s is authorized as before', async (_name, over) => {
    arrange(over, PC);
    expect(await authorize({})).toBeNull();
    expect(created).toHaveLength(1);
  });

  test('a legitimate synthetic Private Charter record is authorized; case_document_id keeps its meaning', async () => {
    arrange({}, PC);
    expect(await authorize()).toBeNull();
    expect(created[0]).toMatchObject({ requestDocumentId: 31, caseDocumentId: 41 });
    expect(created[0]).not.toHaveProperty('sourceCaseDocumentId');
  });

  test.each([
    ['another patient', { document: { uploadedByUserId: 99 } }, 'ownership_unverified'],
    ['an unrecorded uploader', { document: { uploadedByUserId: null } }, 'ownership_unverified'],
    ['a link of another Case', { link: { caseId: 8 } }, 'ownership_unverified'],
    ['a request with a Lead', { request: { bitrixLeadId: 4 } }, 'not_eligible'],
    ['no marker outside production', { request: { patientName: 'Asha Rao' } }, 'test_marker_required'],
  ])('Commercial: %s is refused before the file is opened, and nothing is written', async (_name, over, code) => {
    arrange(over);
    expect(await authorize()).toBe(code);
    expect(readFile).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });

  test('explicit production configuration needs no marker', async () => {
    arrange({ request: { patientName: 'Asha Rao' } });
    expect(await authorize({ ...COMMERCIAL_ON, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.internal/humancare' })).toBeNull();
  });
});
