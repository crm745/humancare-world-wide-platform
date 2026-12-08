/* global describe, test, expect, jest, beforeEach, afterEach */
// End-to-end safe verification of the Private Charter fake E2E workflow, policy decisions #1 and #2,
// safe resume, duplicate prevention, ambiguous financial non-retry, fake unavailability, and Commercial regression.
// Uses real application services + real persistent fake Bitrix/Razorpay stores with an in-memory relational rig (no destructive DB).
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { setStorageForTests } = require('../../src/storage');
const { createFakeBitrixStore, deterministicPdfBytes } = require('../../scripts/synthetic-e2e-orchestrator/fakes/fakeBitrix');
const { createFakeRazorpayStore } = require('../../scripts/synthetic-e2e-orchestrator/fakes/fakeRazorpay');
const { TEST_RAZORPAY_CREDENTIALS } = require('../../scripts/synthetic-e2e-orchestrator/private-charter/env');
const {
  WORKFLOW_STEPS,
  createInitialManifest,
  readManifest,
  prepareContinuationManifest,
  runPrivateCharterWorkflow,
} = require('../../scripts/synthetic-e2e-orchestrator/private-charter/driver');
const { buildRunBinding, readRunBinding, RUN_ACTION } = require('../../src/modules/bitrix/private-charter-identity');
const { createAutoApproval } = require('../../src/modules/request-review/auto-approval');
const { approvalBlockers } = jest.requireActual('../../src/modules/request-review/request-review.service');
const { createLocalStorage } = require('../../src/modules/bitrix/quotation-storage');
const { ACTUAL_PROFILE } = require('../../src/modules/bitrix/bitrix-profiles');
const { detectAndEnqueueQuotationSync } = require('../../src/modules/bitrix/quotation-outbox');
const { runQuotationSync } = require('../../src/modules/bitrix/quotation-sync.service');
const quotationsService = require('../../src/modules/quotations/quotations.service');
const { sweepQuotationAutoPublish } = require('../../src/modules/quotations/quotation-auto-publish.service');
const patientQuotationsService = require('../../src/modules/quotations/patient-quotations.service');
const invoiceService = require('../../src/modules/quotations/quotation-invoice.service');
const { createPaymentOrder } = require('../../src/modules/payments/payment-orders.service');
const { privateCharterProtection, PROTECTIONS: PC_PROTECTIONS } = require('../../src/modules/quotations/private-charter-quotation-protection');
const { commercialProtection } = require('../../src/modules/quotations/commercial-quotation-protection');
const { processClaim: processRazorpayClaim } = require('../../src/modules/payments/razorpay-webhook.processor');
const { caseSettlement } = require('../../src/modules/payments/case-settlement');
const { makeHandler: makeRazorpayWebhookHandler } = require('../../src/modules/payments/razorpay-webhook.controller');
const { makeHandler: makeBitrixInboundHandler } = require('../../src/modules/bitrix/bitrix-inbound.controller');
const dealInbox = require('../../src/modules/bitrix/deal-inbox.service');
const dealWorker = require('../../src/modules/bitrix/deal-worker.service');
const { createManualSession } = require('../../scripts/synthetic-e2e-orchestrator/private-charter/manual');

const RUN_SECRET = 'pc-run-secret-0123456789abcdefghijklmnopqrstuvwxyz';
const DB_NAME = 'humancare_worldwide_dev';
const ENV_ACTUAL = {
  NODE_ENV: 'development',
  DATABASE_URL: `mysql://root@127.0.0.1:3306/${DB_NAME}`,
  PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true',
  PRIVATE_CHARTER_AUTO_APPROVE: 'true',
  PRIVATE_CHARTER_AUTO_APPROVE_FROM: '2026-01-01T00:00:00Z',
  PRIVATE_CHARTER_AUTO_APPROVE_ACCEPT_UNVERIFIED_CONTENT: 'true',
  BITRIX_SYNC_ENABLED: 'true',
  BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true',
  BITRIX_QUOTATION_SYNC_ENABLED: 'true',
  BITRIX_DEAL_PROFILE: 'actual',
  BITRIX24_WEBHOOK_URL: 'http://127.0.0.1:4411/rest/',
  BITRIX_ALLOWED_PORTAL_HOST: '127.0.0.1',
  BITRIX_INBOUND_APPLICATION_TOKEN: 'fake-bitrix-inbound-token-0123456789',
  BITRIX_PRIVATE_CHARTER_RUN_SECRET: RUN_SECRET,
  NON_PRODUCTION_CASE_REFERENCE_BASE: '8100000000',
  QUOTATION_AUTO_PUBLISH: 'true',
  QUOTATION_AUTO_PUBLISH_FROM: '2026-01-01T00:00:00Z',
  QUOTATION_AUTO_PUBLISH_ADMIN_ID: '7',
  QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS: '120',
  PAYMENTS_ENABLED: 'true',
  PAYMENTS_LIVE_MODE: 'false',
  PAYMENTS_ENVIRONMENT_ID: TEST_RAZORPAY_CREDENTIALS.environmentId,
  RAZORPAY_KEY_ID: TEST_RAZORPAY_CREDENTIALS.keyId,
  RAZORPAY_KEY_SECRET: TEST_RAZORPAY_CREDENTIALS.keySecret,
  RAZORPAY_WEBHOOK_SECRET: TEST_RAZORPAY_CREDENTIALS.webhookSecret,
};

function createFakeRelationalWorld(tempDir, bitrixStore, rzpStore) {
  const storageRoot = path.join(tempDir, 'uploads');
  const storage = createLocalStorage({ root: storageRoot });
  const reqFiles = new Map();
  const reqStorage = {
    provider: 'local',
    upload: async (key, bytes) => { reqFiles.set(key, Buffer.from(bytes)); },
    download: async (key) => {
      if (!reqFiles.has(key)) throw Object.assign(new Error('not_found'), { code: 'not_found', publicCode: 'file_missing' });
      return Buffer.from(reqFiles.get(key));
    },
    getMetadata: async (key) => (reqFiles.has(key) ? { sizeBytes: reqFiles.get(key).length } : null),
    exists: async (key) => reqFiles.has(key),
    delete: async (key) => { reqFiles.delete(key); },
  };

  const state = {
    clock: new Date('2030-03-01T10:00:00.000Z').getTime(),
    seq: { user: 100, req: 200, doc: 300, case: 400, link: 500, share: 600, q: 700, inv: 800, pay: 900, outbox: 1000, inbox: 2000, ev: 3000, audit: 4000, notif: 5000, stage: 6000 },
    users: [
      { id: 101, name: 'Aarav Mehta', firstName: 'Aarav', lastName: 'Mehta', email: 'aarav@example.test', mobile: '+917000000001' },
      { id: 102, name: 'Meera Nair', firstName: 'Meera', lastName: 'Nair', email: 'meera@example.test', mobile: '+917000000002' },
      { id: 103, name: 'Rohan Kulkarni', firstName: 'Rohan', lastName: 'Kulkarni', email: 'rohan@example.test', mobile: '+917000000003' },
      { id: 104, name: 'Kavya Deshmukh', firstName: 'Kavya', lastName: 'Deshmukh', email: 'kavya@example.test', mobile: '+917000000004' },
      { id: 105, name: 'Vikram Joshi', firstName: 'Vikram', lastName: 'Joshi', email: 'vikram@example.test', mobile: '+917000000005' },
    ],
    requests: [],
    requestDocuments: [],
    requestEvents: [],
    cases: [],
    caseStageEvents: [],
    bitrixDealLinks: [],
    bitrixDealDocuments: [],
    caseQuotations: [],
    invoices: [],
    payments: [],
    integrationOutbox: [],
    integrationInbox: [],
    auditLogs: [],
    notifications: [],
    admins: [{ id: 7, name: 'Ops Admin', role: 'admin', status: 'active', disabledAt: null, lockedUntil: null }],
  };

  const matchVal = (val, cond) => {
    if (cond === null) return val == null;
    if (cond instanceof Date) return val != null && new Date(val).getTime() === cond.getTime();
    if (typeof cond === 'object' && !Array.isArray(cond)) {
      if ('in' in cond) return cond.in.includes(val);
      if ('not' in cond) return cond.not === null ? val != null : val !== cond.not;
      if ('notIn' in cond) return !cond.notIn.includes(val);
      if ('lte' in cond) return val != null && new Date(val).getTime() <= new Date(cond.lte).getTime();
      if ('lt' in cond) return val != null && new Date(val).getTime() < new Date(cond.lt).getTime();
      if ('gte' in cond) return val != null && new Date(val).getTime() >= new Date(cond.gte).getTime();
      if ('gt' in cond) return val != null && new Date(val).getTime() > new Date(cond.gt).getTime();
      if ('startsWith' in cond) return typeof val === 'string' && val.startsWith(cond.startsWith);
    }
    return val === cond;
  };
  const matchWhere = (row, where = {}) => Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return cond.some((sub) => matchWhere(row, sub));
    if (k === 'AND') return cond.every((sub) => matchWhere(row, sub));
    if (k === 'dealLink') return cond && matchWhere(state.bitrixDealLinks.find((l) => l.id === row.dealLinkId) || {}, cond);
    if (k === 'case') {
      const hydrated = hydrateCase(state.cases.find((c) => c.id === row.caseId)) || {};
      return cond && cond.is ? matchWhere(hydrated, cond.is) : matchWhere(hydrated, cond);
    }
    if (k === 'serviceRequest') {
      const req = row.serviceRequest || state.requests.find((r) => r.id === row.serviceRequestId) || {};
      return cond && cond.is ? matchWhere(req, cond.is) : matchWhere(req, cond);
    }
    if (k === 'bitrixDealLink') {
      const link = row.bitrixDealLink || state.bitrixDealLinks.find((l) => l.caseId === row.id) || {};
      return cond && cond.is ? matchWhere(link, cond.is) : matchWhere(link, cond);
    }
    if (k === 'quotation') {
      const q = state.caseQuotations.find((x) => x.id === row.quotationId) || {};
      return cond && cond.is ? matchWhere(q, cond.is) : matchWhere(q, cond);
    }
    if (k === 'invoices') {
      const invs = state.invoices.filter((i) => i.quotationId === row.id);
      return cond && cond.none ? invs.length === 0 : true;
    }
    return matchVal(row[k], cond);
  });

  const hydrateCase = (c) => c ? ({
    ...c,
    serviceRequest: state.requests.find((r) => r.id === c.serviceRequestId) || null,
    bitrixDealLink: state.bitrixDealLinks.find((l) => l.caseId === c.id) || null,
  }) : null;

  const hydrateLink = (l) => l ? ({
    ...l,
    case: hydrateCase(state.cases.find((c) => c.id === l.caseId)),
  }) : null;

  let txChain = Promise.resolve();
  const prisma = {
    $transaction: (fn) => {
      const next = txChain.then(() => fn(prisma));
      txChain = next.catch(() => undefined);
      return next;
    },
    $queryRaw: async (strings, ...vals) => {
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
      if (sql.includes('DATABASE()')) {
        return [{ db: DB_NAME, name: DB_NAME, 'DATABASE()': DB_NAME }];
      }
      if (sql.includes('FROM cases WHERE id =')) {
        const c = state.cases.find((x) => x.id === Number(vals[0]));
        return c ? [{ id: c.id, status: c.status, charter_stage: c.charterStage, stage_version: c.stageVersion }] : [];
      }
      if (sql.includes('FROM bitrix_deal_links WHERE case_id =')) {
        const l = state.bitrixDealLinks.find((x) => x.caseId === Number(vals[0]));
        return l ? [{ syncStatus: l.syncStatus }] : [];
      }
      if (sql.includes('FROM invoices WHERE id =')) {
        const i = state.invoices.find((x) => x.id === Number(vals[0]));
        return i ? [{ id: i.id, caseId: i.caseId, status: i.status, amount: i.amount, currency: i.currency }] : [];
      }
      if (sql.includes('FROM payments WHERE id =')) {
        const p = state.payments.find((x) => x.id === Number(vals[0]));
        return p ? [{ ...p, invoiceId: p.invoiceId, caseId: p.caseId, refundOfPaymentId: p.refundOfPaymentId ?? null, externalReference: p.externalReference ?? null, transactedAt: p.transactedAt ?? null, razorpayOrderId: p.razorpayOrderId ?? null }] : [];
      }
      if (sql.includes('FROM payments WHERE invoice_id =')) {
        return state.payments.filter((x) => x.invoiceId === Number(vals[0]) && x.status === 'completed').map((p) => ({ kind: p.kind, amount: p.amount }));
      }
      return [];
    },
    adminUser: {
      findMany: async ({ where }) => state.admins.filter((a) => matchWhere(a, where)),
      findFirst: async ({ where }) => state.admins.find((a) => matchWhere(a, where)) || null,
      findUnique: async ({ where }) => state.admins.find((a) => a.id === Number(where.id)) || null,
    },
    user: {
      findUnique: async ({ where }) => state.users.find((u) => u.id === Number(where.id)) || null,
      findMany: async ({ where }) => state.users.filter((u) => matchWhere(u, where)),
    },
    serviceRequest: {
      findUnique: async ({ where }) => state.requests.find((r) => r.id === Number(where.id)) || null,
      findMany: async ({ where }) => state.requests.filter((r) => matchWhere(r, where)),
      update: async ({ where, data }) => {
        const r = state.requests.find((x) => x.id === Number(where.id));
        Object.assign(r, data);
        return { ...r };
      },
    },
    requestDocument: {
      findMany: async ({ where }) => state.requestDocuments.filter((d) => matchWhere(d, where)),
      findUnique: async ({ where }) => state.requestDocuments.find((d) => d.id === Number(where.id)) || null,
      update: async ({ where, data }) => {
        const d = state.requestDocuments.find((x) => x.id === Number(where.id));
        Object.assign(d, data);
        return { ...d };
      },
    },
    requestEvent: {
      findMany: async ({ where }) => state.requestEvents.filter((e) => matchWhere(e, where)),
      create: async ({ data }) => {
        const row = { id: ++state.seq.ev, occurredAt: new Date(state.clock), ...data };
        state.requestEvents.push(row);
        return { ...row };
      },
    },
    case: {
      findUnique: async ({ where }) => {
        const c = where.id != null ? state.cases.find((x) => x.id === Number(where.id)) : state.cases.find((x) => x.serviceRequestId === Number(where.serviceRequestId));
        return hydrateCase(c);
      },
      findFirst: async ({ where }) => {
        const c = state.cases.find((x) => matchWhere(x, where));
        return hydrateCase(c);
      },
      updateMany: async ({ where, data }) => {
        const hits = state.cases.filter((c) => matchWhere(c, where));
        hits.forEach((c) => {
          Object.entries(data).forEach(([k, v]) => {
            if (v && typeof v === 'object' && 'increment' in v) c[k] += v.increment;
            else c[k] = v;
          });
        });
        return { count: hits.length };
      },
    },
    caseStageEvent: {
      findFirst: async ({ where }) => state.caseStageEvents.find((e) => matchWhere(e, where)) || null,
      create: async ({ data }) => {
        const row = { id: ++state.seq.stage, occurredAt: new Date(state.clock), ...data };
        state.caseStageEvents.push(row);
        return { ...row };
      },
    },
    bitrixDealLink: {
      findUnique: async ({ where }) => {
        const l = where.caseId != null ? state.bitrixDealLinks.find((x) => x.caseId === Number(where.caseId)) : state.bitrixDealLinks.find((x) => x.bitrixDealId === String(where.bitrixDealId));
        return hydrateLink(l);
      },
      update: async ({ where, data }) => {
        const l = where.caseId != null ? state.bitrixDealLinks.find((x) => x.caseId === Number(where.caseId)) : state.bitrixDealLinks.find((x) => x.id === Number(where.id));
        Object.assign(l, data);
        return hydrateLink(l);
      },
    },
    bitrixDealDocument: {
      findFirst: async ({ where }) => state.bitrixDealDocuments.find((d) => matchWhere(d, where)) || null,
      findUnique: async ({ where }) => state.bitrixDealDocuments.find((d) => d.id === Number(where.id)) || null,
      findMany: async ({ where }) => state.bitrixDealDocuments.filter((d) => matchWhere(d, where)),
      update: async ({ where, data }) => {
        const d = state.bitrixDealDocuments.find((x) => x.id === Number(where.id));
        Object.assign(d, data);
        return { ...d };
      },
    },
    caseQuotation: {
      findFirst: async ({ where, orderBy }) => {
        let rows = state.caseQuotations.filter((q) => matchWhere(q, where));
        if (orderBy && orderBy.versionNumber === 'desc') rows = rows.sort((a, b) => b.versionNumber - a.versionNumber);
        return rows[0] ? { ...rows[0], case: hydrateCase(state.cases.find((c) => c.id === rows[0].caseId)) } : null;
      },
      findUnique: async ({ where }) => {
        const q = where.id != null ? state.caseQuotations.find((x) => x.id === Number(where.id)) : state.caseQuotations.find((x) => x.storageKey === where.storageKey);
        return q ? { ...q, case: hydrateCase(state.cases.find((c) => c.id === q.caseId)) } : null;
      },
      findMany: async ({ where, orderBy }) => {
        const rows = state.caseQuotations.filter((q) => matchWhere(q, where));
        if (orderBy && !Array.isArray(orderBy) && orderBy.versionNumber === 'desc') rows.sort((a, b) => b.versionNumber - a.versionNumber);
        return rows.map((q) => ({ ...q, case: hydrateCase(state.cases.find((c) => c.id === q.caseId)) }));
      },
      create: async ({ data }) => {
        const row = { id: ++state.seq.q, confirmedAt: null, confirmedByAdminId: null, publishedAt: null, publishedByAdminId: null, withdrawnAt: null, withdrawnByAdminId: null, withdrawReason: null, decidedAt: null, decidedByUserId: null, rejectionReason: null, validUntil: null, supersededById: null, supersededAt: null, liveSlot: null, scanEngine: null, scanDetail: null, scannedAt: null, scanAttempts: 0, scanNextAttemptAt: null, createdAt: new Date(state.clock), updatedAt: new Date(state.clock), ...data };
        state.caseQuotations.push(row);
        return { ...row };
      },
      update: async ({ where, data }) => {
        const q = state.caseQuotations.find((x) => x.id === Number(where.id));
        Object.assign(q, data);
        return { ...q };
      },
      updateMany: async ({ where, data }) => {
        const hits = state.caseQuotations.filter((q) => matchWhere(q, where));
        hits.forEach((q) => {
          Object.entries(data).forEach(([k, v]) => {
            if (v && typeof v === 'object' && 'increment' in v) q[k] += v.increment;
            else q[k] = v;
          });
        });
        return { count: hits.length };
      },
    },
    invoice: {
      findFirst: async ({ where }) => state.invoices.find((i) => matchWhere(i, where)) || null,
      findMany: async ({ where }) => state.invoices
        .filter((i) => matchWhere(i, where))
        .map((i) => ({
          ...i,
          payments: state.payments.filter((p) => p.invoiceId === i.id).map((p) => ({ ...p })),
          quotation: state.caseQuotations.find((q) => q.id === i.quotationId) || null,
        })),
      findUnique: async ({ where }) => {
        const i = state.invoices.find((x) => x.id === Number(where.id));
        return i ? { source: 'patient_acceptance', allowPartialPayment: false, ...i, case: hydrateCase(state.cases.find((c) => c.id === i.caseId)), quotation: state.caseQuotations.find((q) => q.id === i.quotationId) || null } : null;
      },
      create: async ({ data }) => {
        if (state.invoices.some((i) => i.quotationId === data.quotationId)) {
          const e = new Error('dup invoice'); e.code = 'P2002'; throw e;
        }
        const row = { id: ++state.seq.inv, voidedAt: null, partialPaymentAuthorizedByAdminId: null, partialPaymentAuthorizedAt: null, allowPartialPayment: false, createdAt: new Date(state.clock), ...data };
        state.invoices.push(row);
        return { ...row };
      },
    },
    payment: {
      findFirst: async ({ where }) => state.payments.find((p) => matchWhere(p, where)) || null,
      findUnique: async ({ where }) => {
        const p = where.id != null ? state.payments.find((x) => x.id === Number(where.id)) : state.payments.find((x) => x.razorpayOrderId === where.razorpayOrderId);
        return p ? { ...p } : null;
      },
      findMany: async ({ where }) => state.payments.filter((p) => matchWhere(p, where)).map((p) => ({ ...p })),
      create: async ({ data }) => {
        const row = { id: ++state.seq.pay, externalReference: null, razorpayOrderId: null, transactedAt: null, method: null, createdAt: new Date(state.clock), updatedAt: new Date(state.clock), ...data };
        state.payments.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        const hits = state.payments.filter((p) => matchWhere(p, where));
        hits.forEach((p) => Object.assign(p, data));
        return { count: hits.length };
      },
    },
    integrationOutbox: {
      findFirst: async ({ where }) => state.integrationOutbox.find((o) => matchWhere(o, where)) || null,
      findMany: async ({ where }) => state.integrationOutbox.filter((o) => matchWhere(o, where)),
      create: async ({ data }) => {
        if (state.integrationOutbox.some((o) => o.idempotencyKey === data.idempotencyKey)) {
          const e = new Error('dup outbox'); e.code = 'P2002'; throw e;
        }
        const row = { id: ++state.seq.outbox, attempts: 0, lastError: null, lockedBy: null, lockedUntil: null, externalCallStartedAt: null, completedAt: null, ...data };
        state.integrationOutbox.push(row);
        return { ...row };
      },
    },
    integrationInbox: {
      findMany: async ({ where }) => state.integrationInbox.filter((i) => matchWhere(i, where)),
      findFirst: async ({ where }) => state.integrationInbox.find((i) => matchWhere(i, where)) || null,
      findUnique: async ({ where }) => {
        if (where.source_externalEventId) {
          return state.integrationInbox.find((i) => i.source === where.source_externalEventId.source && i.externalEventId === where.source_externalEventId.externalEventId) || null;
        }
        return state.integrationInbox.find((i) => i.id === Number(where.id)) || null;
      },
      create: async ({ data }) => {
        if (state.integrationInbox.some((i) => i.source === data.source && i.externalEventId === data.externalEventId)) {
          const e = new Error('dup inbox'); e.code = 'P2002'; throw e;
        }
        const row = { id: ++state.seq.inbox, attempts: 0, lastError: null, lockedBy: null, lockedUntil: null, processedAt: null, ...data };
        state.integrationInbox.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        const hits = state.integrationInbox.filter((i) => matchWhere(i, where));
        hits.forEach((i) => Object.assign(i, data));
        return { count: hits.length };
      },
    },
    auditLog: {
      findFirst: async ({ where }) => state.auditLogs.find((a) => matchWhere(a, where)) || null,
      findMany: async ({ where }) => state.auditLogs.filter((a) => matchWhere(a, where)),
      findUnique: async ({ where }) => state.auditLogs.find((a) => a.entityType === where.entityType_entityId_idempotencyKey.entityType && a.entityId === where.entityType_entityId_idempotencyKey.entityId && a.idempotencyKey === where.entityType_entityId_idempotencyKey.idempotencyKey) || null,
      create: async ({ data }) => {
        if (data.idempotencyKey && state.auditLogs.some((a) => a.entityType === data.entityType && a.entityId === String(data.entityId) && a.idempotencyKey === data.idempotencyKey)) {
          const e = new Error('dup audit'); e.code = 'P2002'; throw e;
        }
        const row = { id: ++state.seq.audit, occurredAt: new Date(state.clock), recordedAt: new Date(state.clock), ...data, entityId: String(data.entityId) };
        state.auditLogs.push(row);
        return { ...row };
      },
    },
    notification: {
      findFirst: async ({ where }) => state.notifications.find((n) => matchWhere(n, where)) || null,
      findUnique: async ({ where }) => {
        const found = where.id !== undefined ? state.notifications.find((n) => n.id === Number(where.id)) : state.notifications.find((n) => n.idempotencyKey === where.idempotencyKey);
        return found ? { ...found } : null;
      },
      create: async ({ data }) => {
        if (state.notifications.some((n) => n.idempotencyKey === data.idempotencyKey)) {
          const e = new Error('dup notif'); e.code = 'P2002'; throw e;
        }
        const row = { id: ++state.seq.notif, readAt: null, deletedAt: null, createdAt: new Date(state.clock), ...data };
        state.notifications.push(row);
        return { ...row };
      },
    },
    notificationPreference: {
      findUnique: async () => null,
    },
    notificationDevice: {
      findMany: async () => [],
    },
    notificationDelivery: {
      findMany: async () => [],
      create: async ({ data }) => ({ id: 1, ...data }),
    },
  };

  // Fake Bitrix adapter wrapping bitrixStore so real services call persistent fakeBitrixStore
  const fakeBitrixApi = {
    createDeal: async (fields) => {
      const r = bitrixStore.crmDealAdd({ fields });
      return { dealId: r.body.result };
    },
    getDeal: async (dealId) => {
      const r = bitrixStore.crmDealGet({ id: dealId });
      return r.status === 200 ? { status: 'ok', deal: r.body.result } : { status: 'not_found' };
    },
    findDealsByReference: async (reference, opts = {}) => {
      const field = opts.profile ? opts.profile.referenceField : ACTUAL_PROFILE.referenceField;
      const filter = { [`=${field}`]: reference, ...(!opts.anyCategory && opts.profile ? { CATEGORY_ID: opts.profile.categoryId } : {}) };
      const r = bitrixStore.crmDealList({ filter });
      const ids = r.body.result.map((d) => String(d.ID));
      return { status: ids.length === 0 ? 'none' : ids.length === 1 ? 'single' : 'multiple', dealIds: ids, stageId: ids.length === 1 ? r.body.result[0].STAGE_ID : null };
    },
    getDealFiles: async (dealId, opts = {}) => {
      const r = bitrixStore.crmItemGet({ entityTypeId: 2, id: dealId });
      if (r.status !== 200) return { status: 'not_found' };
      const list = r.body.result.item[opts.documentsField] || [];
      return { status: 'ok', ids: list.map((x) => String(x.id)) };
    },
    updateDealFiles: async (dealId, entries, opts = {}) => {
      const key = `ufCrm_${opts.documentsField.slice('UF_CRM_'.length)}`;
      const payloadEntries = entries.map((e) => (e.id ? { id: Number(e.id) } : e.fileData));
      bitrixStore.crmItemUpdate({ entityTypeId: 2, id: dealId, fields: { [key]: payloadEntries } });
      return { ok: true };
    },
    getDealFileField: async (dealId, fieldName) => {
      const r = bitrixStore.crmItemGet({ entityTypeId: 2, id: dealId });
      if (r.status !== 200) return { status: 'not_found' };
      const v = r.body.result.item[fieldName];
      if (!v) return { status: 'ok', file: null };
      return { status: 'ok', file: { id: String(v.id), urlMachine: v.urlMachine } };
    },
    downloadBitrixFile: async (file) => {
      const rec = bitrixStore.readFileById(file.id);
      if (!rec) throw new Error('file_not_found');
      return { bytes: rec.bytes, contentType: rec.contentType, byteCount: rec.sizeBytes, sha256: rec.sha256 };
    },
  };

  // Fake Razorpay fetchImpl routing /v1/* directly into persistent rzpStore
  const fakeRazorpayFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname !== 'api.razorpay.com') throw new Error(`Blocked non-Razorpay host: ${u.hostname}`);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    let res;
    if (init.method === 'POST' && u.pathname === '/v1/orders') res = rzpStore.createOrder(body);
    else if (init.method === 'GET' && u.pathname === '/v1/orders') res = rzpStore.listOrders({ receipt: u.searchParams.get('receipt') || undefined, count: u.searchParams.get('count') || 10 });
    else if (init.method === 'GET' && /^\/v1\/orders\/[^/]+\/payments$/.test(u.pathname)) res = rzpStore.listOrderPayments(u.pathname.split('/')[3]);
    else if (init.method === 'GET' && /^\/v1\/orders\/[^/]+$/.test(u.pathname)) res = rzpStore.getOrder(u.pathname.split('/')[3]);
    else if (init.method === 'GET' && /^\/v1\/payments\/[^/]+$/.test(u.pathname)) res = rzpStore.getPayment(u.pathname.split('/')[3]);
    else res = { status: 404, body: { error: { code: 'NOT_FOUND' } } };
    return { ok: res.status >= 200 && res.status < 300, status: res.status, text: async () => JSON.stringify(res.body) };
  };

  return { state, prisma, storage, reqStorage, fakeBitrixApi, fakeRazorpayFetch };
}

describe('Private Charter Fake E2E workflow, policies, resume, and Commercial regression', () => {
  let tempDir;
  let bitrixStore;
  let rzpStore;
  let world;
  let fakeUnavailable;
  const origFetch = global.fetch;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-pc-driver-'));
    bitrixStore = createFakeBitrixStore({ stateFile: path.join(tempDir, 'fake-bitrix.json') });
    rzpStore = createFakeRazorpayStore({
      stateFile: path.join(tempDir, 'fake-razorpay.json'),
      keyId: TEST_RAZORPAY_CREDENTIALS.keyId,
      keySecret: TEST_RAZORPAY_CREDENTIALS.keySecret,
      webhookSecret: TEST_RAZORPAY_CREDENTIALS.webhookSecret,
    });
    world = createFakeRelationalWorld(tempDir, bitrixStore, rzpStore);
    setStorageForTests(world.reqStorage);
    fakeUnavailable = { bitrix: false, razorpay: false };
  });

  afterEach(() => {
    global.fetch = origFetch;
    setStorageForTests(null);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function buildDriverServices(runDir) {
    const bitrixInbound = makeBitrixInboundHandler({ db: world.prisma, env: ENV_ACTUAL, log: { error: () => {} } });
    const razorpayWebhook = makeRazorpayWebhookHandler({ db: world.prisma, env: ENV_ACTUAL, log: { warn: () => {}, error: () => {} } });

    const fetchImpl = async (url, init = {}) => {
      const u = new URL(String(url));
      if (u.pathname === '/__fake/health') {
        if (u.port === '4411') {
          if (fakeUnavailable.bitrix) return { ok: false, status: 503, json: async () => ({ ok: false }) };
          return { ok: true, status: 200, json: async () => ({ ok: true, service: 'fake-bitrix' }) };
        }
        if (u.port === '4412') {
          if (fakeUnavailable.razorpay) return { ok: false, status: 503, json: async () => ({ ok: false }) };
          return { ok: true, status: 200, json: async () => ({ ok: true, service: 'fake-razorpay' }) };
        }
      }
      if (u.pathname === '/integrations/bitrix/deal-stage') {
        const params = new URLSearchParams(String(init.body || ''));
        const req = {
          body: {
            event: params.get('event'),
            ts: params.get('ts'),
            data: { FIELDS: { ID: params.get('data[FIELDS][ID]') } },
            auth: { application_token: params.get('auth[application_token]') },
          },
        };
        let status = 200; let out = null;
        const res = { status: (s) => { status = s; return res; }, json: (b) => { out = b; return res; } };
        await bitrixInbound(req, res);
        return { ok: status === 200, status, text: async () => JSON.stringify(out) };
      }
      if (u.pathname === '/integrations/razorpay/webhook') {
        const req = {
          body: init.body,
          headers: Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])),
        };
        let status = 200; let out = null;
        const res = { set: () => {}, status: (s) => { status = s; return res; }, json: (b) => { out = b; return res; } };
        await razorpayWebhook(req, res);
        return { ok: status === 200, status, text: async () => JSON.stringify(out) };
      }
      return world.fakeRazorpayFetch(url, init);
    };
    global.fetch = fetchImpl;

    const dealStore = {
      recoverExpiredLeases: async () => 0,
      MANUAL_REVIEW_PREFIX: 'manual_review',
      findCandidateIds: async (db, fromStatus) => world.state.integrationOutbox.filter((o) => o.eventType === 'bitrix.deal.create' && o.status === fromStatus).map((o) => o.id),
      claim: async (_db, { id, fromStatus }) => {
        const ev = world.state.integrationOutbox.find((o) => o.id === id && o.status === fromStatus);
        if (!ev) return null;
        ev.status = 'processing';
        return { id: ev.id, caseId: ev.caseId, fromStatus, payload: ev.payload, attempts: ev.attempts + 1, externalCallStartedAt: ev.externalCallStartedAt };
      },
      markExternalCallStarted: async (_db, claim) => {
        const ev = world.state.integrationOutbox.find((o) => o.id === claim.id);
        ev.externalCallStartedAt = new Date();
        return true;
      },
      writeResult: async (_db, claim, { status, lastError }) => {
        const ev = world.state.integrationOutbox.find((o) => o.id === claim.id);
        ev.status = status; ev.lastError = lastError;
        return 1;
      },
    };

    const inboxStore = {
      recoverExpiredLeases: async () => 0,
      findDueIds: async () => world.state.integrationInbox.filter((i) => i.source === 'bitrix24' && i.status === 'received').map((i) => i.id),
      claim: async (_db, { id }) => {
        const row = world.state.integrationInbox.find((i) => i.id === id && i.status === 'received');
        if (!row) return null;
        row.status = 'processing';
        return { id: row.id, dealId: row.entityId, attempts: row.attempts + 1 };
      },
      writeResult: async (_db, claim, { status, lastError }) => {
        const row = world.state.integrationInbox.find((i) => i.id === claim.id);
        row.status = status; row.lastError = lastError;
        return 1;
      },
    };

    const quoteSyncStore = {
      recoverExpiredLeases: async () => 0,
      findCandidateIds: async () => world.state.integrationOutbox.filter((o) => o.eventType === 'bitrix.quotation.sync' && o.status === 'pending').map((o) => o.id),
      claim: async (_db, { id }) => {
        const ev = world.state.integrationOutbox.find((o) => o.id === id && o.status === 'pending');
        if (!ev) return null;
        ev.status = 'processing';
        return { id: ev.id, caseId: ev.caseId, dealId: ev.payload.dealId, attempts: ev.attempts + 1 };
      },
      writeResult: async (_db, claim, { status, lastError }) => {
        const ev = world.state.integrationOutbox.find((o) => o.id === claim.id);
        ev.status = status; ev.lastError = lastError;
        return 1;
      },
    };

    const rzpInboxStore = {
      recoverExpiredLeases: async () => 0,
      findDueIds: async () => world.state.integrationInbox.filter((i) => i.source === 'razorpay' && i.status === 'received').map((i) => i.id),
      claim: async (_db, { id }) => {
        const row = world.state.integrationInbox.find((i) => i.id === id && i.status === 'received');
        if (!row) return null;
        row.status = 'processing';
        return { id: row.id, eventType: row.eventType, payload: row.payload, attempts: row.attempts + 1 };
      },
      holdLease: async () => true,
      writeResult: async (_db, claim, verdict) => {
        const row = world.state.integrationInbox.find((i) => i.id === claim.id);
        row.status = verdict.status; row.lastError = verdict.lastError || null;
        return 1;
      },
      retryOrFail: async (_db, claim, { code }) => {
        const row = world.state.integrationInbox.find((i) => i.id === claim.id);
        row.status = 'failed'; row.lastError = code;
        return { written: 1, status: 'failed' };
      },
      retryDelaySeconds: () => 60,
    };

    const paymentStore = {
      completePaymentFromCapture: async (tx, input) => {
        const p = world.state.payments.find((x) => x.razorpayOrderId === input.razorpayOrderId);
        if (!p) return { outcome: 'unknown_order' };
        if (p.status === 'completed' && p.externalReference === input.razorpayPaymentId) return { outcome: 'duplicate_capture' };
        p.status = 'completed';
        p.externalReference = input.razorpayPaymentId;
        p.transactedAt = new Date(input.transactedAt);
        return { outcome: 'completed' };
      },
    };

    const services = {
      createReviewRequest: async (userId, data) => {
        const id = ++world.state.seq.req;
        const req = { id, userId, referenceNumber: `REQ-${1000 + id}`, status: 'submitted', reviewStatus: 'awaiting_documents', bitrixLeadId: null, createdAt: new Date(world.state.clock), updatedAt: new Date(world.state.clock), ...data };
        world.state.requests.push(req);
        return { ...req };
      },
      uploadRequestDocument: async ({ userId, requestId, bytes, originalName, clientUploadId }) => {
        const id = ++world.state.seq.doc;
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        const storageKey = `req/${id}.pdf`;
        await world.reqStorage.upload(storageKey, bytes, { contentType: 'application/pdf' });
        const doc = { id, serviceRequestId: requestId, uploadedByUserId: userId, originalName, mimeType: 'application/pdf', storageProvider: 'local', storageKey, sizeBytes: bytes.length, sha256, scanStatus: 'pending', reviewStatus: 'pending', supersededAt: null, createdAt: new Date(world.state.clock), clientUploadId: clientUploadId || `doc-${id}` };
        world.state.requestDocuments.push(doc);
        const req = world.state.requests.find((r) => r.id === requestId);
        req.reviewStatus = 'in_review';
        return { ...doc };
      },
      scanRequestDocuments: async ({ requestId }) => {
        world.state.requestDocuments.filter((d) => d.serviceRequestId === requestId).forEach((d) => { d.scanStatus = 'clean'; });
        return { scanned: 1 };
      },
      bindRunId: async ({ requestId, runId, env }) => {
        const req = world.state.requests.find((r) => r.id === requestId);
        world.state.requestEvents.push({ id: ++world.state.seq.ev, serviceRequestId: requestId, action: RUN_ACTION, detail: buildRunBinding({ env, request: req, runId }) });
        return { ok: true };
      },
      reviewDocument: async ({ documentId, decision }) => {
        const d = world.state.requestDocuments.find((x) => x.id === documentId);
        d.reviewStatus = decision;
        return { ...d };
      },
      approveRequest: async ({ requestId }) => {
        const req = world.state.requests.find((r) => r.id === requestId);
        req.reviewStatus = 'approved';
        const caseId = ++world.state.seq.case;
        const caseRecord = { id: caseId, serviceRequestId: requestId, referenceNumber: `CASE-${8100000000 + caseId}`, patientName: req.patientName, status: 'submitted', charterStage: 'patient_details', stageVersion: 0, closedAt: null };
        world.state.cases.push(caseRecord);
        const link = { id: ++world.state.seq.link, caseId, bitrixDealId: null, categoryId: '0', profile: 'actual', syncStatus: 'pending' };
        world.state.bitrixDealLinks.push(link);
        world.state.integrationOutbox.push({ id: ++world.state.seq.outbox, caseId, eventType: 'bitrix.deal.create', entityType: 'bitrix_deal', entityId: String(caseId), idempotencyKey: `deal:${caseId}`, payload: { caseId, profile: 'actual' }, status: 'pending', attempts: 0, externalCallStartedAt: null });
        return { approved: true, caseRecord };
      },
      runDealWorker: ({ prisma, env, scope }) => dealWorker.runDealWorker({ prisma, env, scope, store: dealStore, api: world.fakeBitrixApi, reportFailures: async () => 0, log: { log: () => {}, warn: () => {}, error: () => {} } }),
      authorizeShare: async ({ requestId, documentId }) => {
        const c = world.state.cases.find((x) => x.serviceRequestId === requestId);
        const l = world.state.bitrixDealLinks.find((x) => x.caseId === c.id);
        const d = world.state.requestDocuments.find((x) => x.id === documentId);
        const share = { id: ++world.state.seq.share, dealLinkId: l.id, requestDocumentId: d.id, status: 'authorized', bitrixFileId: null, sha256: d.sha256 };
        world.state.bitrixDealDocuments.push(share);
        return { share };
      },
      runDocumentWorker: async () => {
        for (const share of world.state.bitrixDealDocuments.filter((s) => s.status === 'authorized')) {
          const link = world.state.bitrixDealLinks.find((l) => l.id === share.dealLinkId);
          await world.fakeBitrixApi.updateDealFiles(link.bitrixDealId, [{ fileData: ['medical-report.pdf', deterministicPdfBytes('doc').toString('base64')] }], { documentsField: ACTUAL_PROFILE.documentsField });
          const after = await world.fakeBitrixApi.getDealFiles(link.bitrixDealId, { documentsField: ACTUAL_PROFILE.documentsField });
          share.status = 'attached';
          share.bitrixFileId = after.ids[after.ids.length - 1];
        }
      },
      runInboxWorker: ({ prisma, env }) => dealInbox.runInboxWorker({ prisma, env, store: inboxStore, api: world.fakeBitrixApi, enqueuePush: async () => ({ enqueued: 0 }), log: { log: () => {}, warn: () => {}, error: () => {} } }),
      runQuotationSync: ({ prisma, env }) => runQuotationSync({ prisma, env, store: quoteSyncStore, api: world.fakeBitrixApi, storage: world.storage, log: { log: () => {}, warn: () => {}, error: () => {} } }),
      scanQuotation: async ({ quotationIds }) => {
        world.state.caseQuotations.filter((q) => quotationIds.includes(q.id)).forEach((q) => { q.scanStatus = 'clean'; q.scannedAt = new Date(world.state.clock); });
        return { checked: quotationIds.length };
      },
      autoPublishQuotation: ({ caseId, quotationId, scannedAt }) => {
        const baseMs = scannedAt ? new Date(scannedAt).getTime() : world.state.clock;
        return sweepQuotationAutoPublish({
          prisma: world.prisma,
          storage: world.storage,
          api: world.fakeBitrixApi,
          env: ENV_ACTUAL,
          caseIds: [caseId],
          quotationIds: [quotationId],
          now: () => new Date(baseMs + 125000),
          enqueuePush: async () => ({ enqueued: 0 }),
        });
      },
      confirmQuotation: (args) => quotationsService.confirmQuotation(args, { prisma: world.prisma, storage: world.storage, env: ENV_ACTUAL, enqueuePush: async () => ({ enqueued: 0 }) }),
      publishQuotation: (args) => quotationsService.publishQuotation(args, { prisma: world.prisma, api: world.fakeBitrixApi, storage: world.storage, env: ENV_ACTUAL, enqueuePush: async () => ({ enqueued: 0 }) }),
      viewQuotation: ({ userId, requestId }) => patientQuotationsService.getActiveQuotation({ userId, requestId }, { prisma: world.prisma, storage: world.storage }),
      acceptQuotation: (args) => patientQuotationsService.acceptQuotation(args, { prisma: world.prisma, storage: world.storage }),
      ensureInvoiceForPatient: (args) => invoiceService.ensureInvoiceForPatient(args, { prisma: world.prisma }),
      createPaymentOrder: ({ userId, invoiceId, idempotencyKey, body, env, db }) => createPaymentOrder({ userId, invoiceId, idempotencyKey, body, env, db }),
      runRazorpayWebhookWorker: async ({ db, env }) => {
        const ids = await rzpInboxStore.findDueIds(db);
        for (const id of ids) {
          const claim = await rzpInboxStore.claim(db, { id });
          if (claim) await processRazorpayClaim(db, claim, { env, deps: { payments: paymentStore, inbox: rzpInboxStore } });
        }
      },
    };

    services.autoApprove = ({ requestId }) => createAutoApproval({
      prisma: world.prisma,
      env: ENV_ACTUAL,
      services: {
        approvalBlockers,
        reviewDocument: services.reviewDocument,
        approveRequest: services.approveRequest,
      },
      readFile: (doc) => world.reqStorage.download(doc.storageKey),
    }).processRequest(requestId);

    return { fetchImpl, services, runDir };
  }

  test('executes full Private Charter E2E workflow with ordinary patient name, fake Bitrix, and fake Razorpay', async () => {
    const runId = 'RUN-20300301-pc0001';
    const runDir = path.join(tempDir, runId);
    const { fetchImpl, services } = buildDriverServices(runDir);
    const manifest = createInitialManifest({
      runId,
      mode: 'private-charter-full',
      patientName: 'Aarav Mehta',
      fakes: { bitrixStateFile: bitrixStore.stateFile, razorpayStateFile: rzpStore.stateFile },
    });

    const out = await runPrivateCharterWorkflow({
      runDir,
      manifest,
      prisma: world.prisma,
      env: ENV_ACTUAL,
      apiUrl: 'http://127.0.0.1:4401',
      fakeBitrix: { origin: 'http://127.0.0.1:4411', store: bitrixStore },
      fakeRazorpay: { origin: 'http://127.0.0.1:4412', store: rzpStore },
      services,
      fetchImpl,
      adminId: 7,
      patientInput: { userId: 101, patientName: 'Aarav Mehta', patientContact: '+917000000001' },
    });

    expect(out.outcome).toBe('passed');
    expect(out.patientName).toBe('Aarav Mehta');
    expect(out.steps.approve.data.automatic).toBe(true);
    expect(out.steps['auto-publish'].data.automatic).toBe(true);
    for (const step of WORKFLOW_STEPS) {
      expect(out.steps[step].status).toBe('done');
    }
    const deal = bitrixStore.readBackDeal(out.target.dealId);
    expect(deal.deal.UF_CRM_1795169868).toBe('Aarav Mehta');
    expect(deal.deal.STAGE_ID).toBe('WON');
    expect(world.state.cases[0].status).toBe('completed');
    expect(world.state.payments[0].status).toBe('completed');
    const settled = await caseSettlement(world.prisma, out.target.caseId);
    expect(settled.settled).toBe(true);
  });

  test('continuation driver reuses existing approved Private Charter request and Run ID binding without modifying patient name', async () => {
    const runId = 'RUN-20300301-cont01';
    const runDir = path.join(tempDir, runId);
    const { fetchImpl, services } = buildDriverServices(runDir);

    const req = await services.createReviewRequest(102, {
      serviceKey: 'privatecharter',
      patientName: 'Meera Nair',
      patientAge: 42,
      patientGender: 'female',
      travelType: 'patient_transfer',
      origin: 'Kochi, Kerala, India',
      destination: 'Chennai, Tamil Nadu, India',
      country: 'IN',
      patientContact: '+917000000002',
      preferredDate: '2030-03-20',
      description: 'Private Charter air ambulance continuation request.',
      criticalLevel: 'icu',
    });
    await services.uploadRequestDocument({ userId: 102, requestId: req.id, bytes: deterministicPdfBytes('meera-doc'), originalName: 'report.pdf' });
    await services.scanRequestDocuments({ requestId: req.id });
    await services.bindRunId({ requestId: req.id, runId, env: ENV_ACTUAL });
    await services.reviewDocument({ documentId: world.state.requestDocuments[0].id, decision: 'approved' });
    await services.approveRequest({ requestId: req.id });

    const manifest = await prepareContinuationManifest({
      runId,
      runDir,
      requestId: req.id,
      prisma: world.prisma,
      env: ENV_ACTUAL,
      fakes: { bitrixStateFile: bitrixStore.stateFile, razorpayStateFile: rzpStore.stateFile },
    });
    expect(manifest.patientName).toBe('Meera Nair');
    expect(manifest.steps.submit.status).toBe('reused');
    expect(manifest.steps['bind-run'].status).toBe('reused');

    const out = await runPrivateCharterWorkflow({
      runDir,
      manifest,
      prisma: world.prisma,
      env: ENV_ACTUAL,
      apiUrl: 'http://127.0.0.1:4401',
      fakeBitrix: { origin: 'http://127.0.0.1:4411', store: bitrixStore },
      fakeRazorpay: { origin: 'http://127.0.0.1:4412', store: rzpStore },
      services,
      fetchImpl,
      adminId: 7,
    });
    expect(out.outcome).toBe('passed');
    expect(world.state.requests).toHaveLength(1);
    expect(world.state.cases).toHaveLength(1);
    expect(Object.keys(bitrixStore.getState().deals)).toHaveLength(1);
    expect(bitrixStore.readBackDeal(out.target.dealId).deal.UF_CRM_1795169868).toBe('Meera Nair');
  });

  test('policy #2: new Bitrix quotation draft syncs after acceptance/invoice/payment without replacing accepted quotation or allowing publication', async () => {
    const runId = 'RUN-20300301-pol2';
    const runDir = path.join(tempDir, runId);
    const { fetchImpl, services } = buildDriverServices(runDir);
    const manifest = createInitialManifest({
      runId,
      mode: 'private-charter-full',
      patientName: 'Rohan Kulkarni',
      fakes: { bitrixStateFile: bitrixStore.stateFile, razorpayStateFile: rzpStore.stateFile },
    });

    const out = await runPrivateCharterWorkflow({
      runDir,
      manifest,
      prisma: world.prisma,
      env: ENV_ACTUAL,
      apiUrl: 'http://127.0.0.1:4401',
      fakeBitrix: { origin: 'http://127.0.0.1:4411', store: bitrixStore },
      fakeRazorpay: { origin: 'http://127.0.0.1:4412', store: rzpStore },
      services,
      fetchImpl,
      adminId: 7,
      patientInput: { userId: 103, patientName: 'Rohan Kulkarni', patientContact: '+917000000003' },
      stopAfter: 'payment-process',
    });

    // Reopen Deal stage in fake Bitrix to Quoted (while Case is open after acceptance/invoice/payment) and upload a new quotation PDF + amount
    const caseRecord = world.state.cases[0];
    const dealBeforeInvoices = JSON.stringify(world.state.invoices);
    const dealBeforePayments = JSON.stringify(world.state.payments);

    bitrixStore.setQuotation(out.target.dealId, {
      profile: 'actual',
      pdfBytes: deterministicPdfBytes('quotation-v2-after-payment'),
      amount: '310000',
      currency: 'INR',
      stageId: 'UC_R55CKV',
    });
    const dealV2 = bitrixStore.readBackDeal(out.target.dealId).deal;
    const queued = await detectAndEnqueueQuotationSync(world.prisma, caseRecord, dealV2, ACTUAL_PROFILE);
    expect(queued).toEqual({ queued: true, reason: 'queued' });

    const syncRes = await services.runQuotationSync({ prisma: world.prisma, env: ENV_ACTUAL });
    expect(syncRes.results[0]).toMatchObject({ outcome: 'created', versionNumber: 2 });

    const v1 = world.state.caseQuotations.find((q) => q.versionNumber === 1);
    const v2 = world.state.caseQuotations.find((q) => q.versionNumber === 2);
    expect(v1.status).toBe('accepted');
    expect(v1.liveSlot).toBe(1);
    expect(v2.status).toBe('draft');
    expect(v2.workingSlot).toBe(1);

    // Invoices & payments untouched
    expect(JSON.stringify(world.state.invoices)).toBe(dealBeforeInvoices);
    expect(JSON.stringify(world.state.payments)).toBe(dealBeforePayments);

    // Draft v2 can never be published!
    v2.scanStatus = 'clean';
    await services.confirmQuotation({ quotationId: v2.id, adminId: 7, adminRole: 'admin', revision: v2.revision });
    await expect(services.publishQuotation({ quotationId: v2.id, adminId: 7, adminRole: 'admin', revision: v2.revision + 1 }))
      .rejects.toMatchObject({ statusCode: 409, publicCode: 'case_has_payment' });
    const protection = await privateCharterProtection(world.prisma, caseRecord.id);
    expect(protection.code).toBe('case_has_payment');
    expect(protection.message).toContain('Incoming Bitrix drafts stay unpublished');
    expect(PC_PROTECTIONS.accepted_quotation_immutable).toContain('Incoming Bitrix drafts stay unpublished');
  });

  test('safe resume after non-financial failure prevents duplicate Deals/invoices, and ambiguous financial step refuses auto-retry', async () => {
    const runId = 'RUN-20300301-resume';
    const runDir = path.join(tempDir, runId);
    const { fetchImpl, services } = buildDriverServices(runDir);
    const manifest = createInitialManifest({
      runId,
      mode: 'private-charter-full',
      patientName: 'Kavya Deshmukh',
      fakes: { bitrixStateFile: bitrixStore.stateFile, razorpayStateFile: rzpStore.stateFile },
    });

    // Simulate failure at quotation-sync (e.g. fake Bitrix temporarily unavailable)
    const origRunSync = services.runQuotationSync;
    services.runQuotationSync = async () => { throw new Error('simulated_sync_crash'); };
    await expect(runPrivateCharterWorkflow({
      runDir,
      manifest,
      prisma: world.prisma,
      env: ENV_ACTUAL,
      apiUrl: 'http://127.0.0.1:4401',
      fakeBitrix: { origin: 'http://127.0.0.1:4411', store: bitrixStore },
      fakeRazorpay: { origin: 'http://127.0.0.1:4412', store: rzpStore },
      services,
      fetchImpl,
      adminId: 7,
      patientInput: { userId: 104, patientName: 'Kavya Deshmukh', patientContact: '+917000000004' },
    })).rejects.toThrow('simulated_sync_crash');

    const saved = readManifest(runDir);
    expect(saved.outcome).toBe('failed');
    expect(saved.steps['create-deal'].status).toBe('done');
    expect(saved.steps['quotation-sync'].status).toBe('failed_after_start');

    // Resume safely: Deal is NOT re-created
    services.runQuotationSync = origRunSync;
    const resumed = await runPrivateCharterWorkflow({
      runDir,
      manifest: saved,
      prisma: world.prisma,
      env: ENV_ACTUAL,
      apiUrl: 'http://127.0.0.1:4401',
      fakeBitrix: { origin: 'http://127.0.0.1:4411', store: bitrixStore },
      fakeRazorpay: { origin: 'http://127.0.0.1:4412', store: rzpStore },
      services,
      fetchImpl,
      adminId: 7,
    });
    expect(resumed.outcome).toBe('passed');
    expect(Object.keys(bitrixStore.getState().deals)).toHaveLength(1);
    expect(world.state.invoices).toHaveLength(1);
    expect(world.state.payments).toHaveLength(1);

    // Ambiguous financial operation refuses auto-retry!
    const ambigManifest = readManifest(runDir);
    ambigManifest.steps['payment-order'] = { status: 'failed_after_start', code: 'timeout' };
    await expect(runPrivateCharterWorkflow({
      runDir,
      manifest: ambigManifest,
      prisma: world.prisma,
      env: ENV_ACTUAL,
      apiUrl: 'http://127.0.0.1:4401',
      fakeBitrix: { origin: 'http://127.0.0.1:4411', store: bitrixStore },
      fakeRazorpay: { origin: 'http://127.0.0.1:4412', store: rzpStore },
      services,
      fetchImpl,
      adminId: 7,
    })).rejects.toMatchObject({ code: 'ambiguous_financial_operation' });
  });

  test('stops immediately when fake Bitrix or fake Razorpay is unavailable', async () => {
    const runId = 'RUN-20300301-unavail';
    const runDir = path.join(tempDir, runId);
    const { fetchImpl, services } = buildDriverServices(runDir);
    const manifest = createInitialManifest({
      runId,
      mode: 'private-charter-full',
      patientName: 'Aarav Mehta',
      fakes: { bitrixStateFile: bitrixStore.stateFile, razorpayStateFile: rzpStore.stateFile },
    });

    fakeUnavailable.razorpay = true;
    await expect(runPrivateCharterWorkflow({
      runDir,
      manifest,
      prisma: world.prisma,
      env: ENV_ACTUAL,
      apiUrl: 'http://127.0.0.1:4401',
      fakeBitrix: { origin: 'http://127.0.0.1:4411', store: bitrixStore },
      fakeRazorpay: { origin: 'http://127.0.0.1:4412', store: rzpStore },
      services,
      fetchImpl,
      adminId: 7,
      patientInput: { userId: 105, patientName: 'Aarav Mehta', patientContact: '+917000000005' },
    })).rejects.toMatchObject({ code: 'fake_service_unavailable' });
    expect(Object.keys(bitrixStore.getState().deals)).toHaveLength(0);
  });

  test('policy #1 & Commercial regression: Private Charter completes unpaid while Commercial blocks WON and draft sync after acceptance', async () => {
    // 1. Private Charter unpaid completion via Bitrix WON
    const pcReq = { id: 801, userId: 106, serviceKey: 'privatecharter', reviewStatus: 'approved', bitrixLeadId: null, patientName: 'Aarav Mehta', patientContact: '+917000000006' };
    world.state.requests.push(pcReq);
    world.state.requestEvents.push({ id: 8001, serviceRequestId: 801, action: RUN_ACTION, detail: buildRunBinding({ env: ENV_ACTUAL, request: pcReq, runId: 'RUN-20300301-unpaid' }) });
    const pcCase = { id: 802, serviceRequestId: 801, referenceNumber: 'CASE-8100000802', patientName: 'Aarav Mehta', status: 'in_progress', charterStage: 'in_progress', stageVersion: 1 };
    world.state.cases.push(pcCase);
    const pcAdded = bitrixStore.crmDealAdd({
      fields: {
        TITLE: pcCase.referenceNumber, CATEGORY_ID: 0, STAGE_ID: 'WON',
        UF_CRM_1795176618: pcCase.referenceNumber, UF_CRM_1795169868: 'Aarav Mehta', UF_CRM_1795171315: '+917000000006',
        ORIGINATOR_ID: 'HUMANCARE-E2E-RUN', ORIGIN_ID: (await readRunBinding(world.prisma, pcReq, ENV_ACTUAL)).tag,
      },
    });
    const pcDealId = pcAdded.body.result;
    world.state.bitrixDealLinks.push({ id: 803, caseId: 802, bitrixDealId: pcDealId, categoryId: '0', profile: 'actual', syncStatus: 'synced' });
    world.state.caseQuotations.push({ id: 805, caseId: 802, versionNumber: 1, status: 'accepted', liveSlot: 1, supersededAt: null });
    world.state.invoices.push({ id: 804, caseId: 802, quotationId: 805, source: 'quotation', invoiceNumber: 'INV-PC-802', amount: '50000.000', currency: 'INR', status: 'issued' });

    const pcClaim = { id: 9001, dealId: pcDealId, attempts: 1 };
    world.state.integrationInbox.push({ id: 9001, source: 'bitrix24', entityId: pcDealId, status: 'processing', attempts: 1 });
    await dealInbox.processInboxEvent({
      prisma: world.prisma,
      store: { writeResult: async () => 1 },
      api: world.fakeBitrixApi,
      env: ENV_ACTUAL,
      enqueuePush: async () => ({ enqueued: 0 }),
      log: { log: () => {}, warn: () => {}, error: () => {} },
    }, pcClaim);
    expect(pcCase.status).toBe('completed');
    // Unpaid invoice stays issued and settlement stays false!
    expect(world.state.invoices[0].status).toBe('issued');
    expect((await caseSettlement(world.prisma, 802)).settled).toBe(false);

    // 2. Commercial regression: Commercial WON without settlement is held under WON_REVIEW and Commercial blocks new draft sync after acceptance
    const comReq = { id: 811, userId: 107, serviceKey: 'commercialair_stretcher', reviewStatus: null, bitrixLeadId: null, patientName: 'E2E-TEST Commercial', referenceNumber: 'REQ-811', patientContact: '+917000000007' };
    world.state.requests.push(comReq);
    const comCase = { id: 812, serviceRequestId: 811, referenceNumber: 'REQ-811', patientName: 'E2E-TEST Commercial', status: 'in_progress', charterStage: 'in_progress', stageVersion: 1 };
    world.state.cases.push(comCase);
    const comAdded = bitrixStore.crmDealAdd({
      fields: {
        TITLE: 'REQ-811', CATEGORY_ID: 0, STAGE_ID: 'WON',
        UF_CRM_1795176618: 'REQ-811', UF_CRM_6A2FB92FE1881: [2848],
      },
    });
    const comDealId = comAdded.body.result;
    const comLink = { id: 813, caseId: 812, bitrixDealId: comDealId, categoryId: '0', profile: 'actual', syncStatus: 'synced' };
    world.state.bitrixDealLinks.push(comLink);
    world.state.caseQuotations.push({ id: 814, caseId: 812, versionNumber: 1, status: 'accepted', liveSlot: 1, contentFingerprint: 'a'.repeat(64) });
    world.state.invoices.push({ id: 815, caseId: 812, quotationId: 814, invoiceNumber: 'INV-COM-812', amount: '90000.000', currency: 'INR', status: 'issued' });

    const comEnv = { ...ENV_ACTUAL, BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED: 'true', BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'true', BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true' };
    await dealInbox.processInboxEvent({
      prisma: world.prisma,
      store: { writeResult: async () => 1 },
      api: world.fakeBitrixApi,
      env: comEnv,
      enqueuePush: async () => ({ enqueued: 0 }),
      log: { log: () => {}, warn: () => {}, error: () => {} },
    }, { id: 9002, dealId: comDealId, attempts: 1 });
    expect(comCase.status).toBe('in_progress');
    expect(comLink.syncStatus).toBe('won_review');
    expect(await commercialProtection(world.prisma, 812)).toMatchObject({ code: 'accepted_quotation_immutable' });
  });

  test('manual session: processes only the test patient, and drives quotation, payment and WON on command', async () => {
    const { fetchImpl, services } = buildDriverServices(tempDir);
    const touched = { scanned: [], caseIds: [] };
    const spied = {
      ...services,
      scanRequestDocuments: (args) => { touched.scanned.push(args.requestId); return services.scanRequestDocuments(args); },
      runDealWorker: (args) => { touched.caseIds.push(...args.scope.caseIds); return services.runDealWorker(args); },
    };
    const session = createManualSession({
      runId: 'RUN-20300301-ab0001', startedAt: new Date(world.state.clock - 1000).toISOString(), phones: ['+917000000001'],
      prisma: world.prisma, env: ENV_ACTUAL, services: spied, adminId: 7, apiUrl: 'http://127.0.0.1:4401', fetchImpl,
      fakeBitrix: { store: bitrixStore }, fakeRazorpay: { store: rzpStore },
      now: () => new Date(world.state.clock + 60000), log: { log: () => {} },
    });
    const submit = async (userId, patientName) => {
      const request = await services.createReviewRequest(userId, {
        serviceKey: 'privatecharter', patientName, patientAge: 45, patientGender: 'male', travelType: 'patient_transfer',
        origin: { name: 'Mumbai', countryCode: 'IN' }, destination: { name: 'Delhi', countryCode: 'IN' }, country: 'IN', patientContact: '+917000000001',
        preferredDate: '2030-03-20', description: 'Transfer request.', criticalLevel: ['icu'], oxygenRequired: false,
      });
      await services.uploadRequestDocument({ userId, requestId: request.id, bytes: deterministicPdfBytes(`report-${userId}`), originalName: 'report.pdf' });
      return request;
    };

    await expect(session.quote()).rejects.toMatchObject({ code: 'no_request' });
    const mine = await submit(101, 'Aarav Mehta');
    const other = await submit(102, 'Meera Nair'); // not a test number of this run
    await session.tick(); // scan, bind, approve
    await session.tick(); // Deal and document
    expect(mine.id).not.toBe(other.id);
    expect(world.state.requests.find((r) => r.id === mine.id).reviewStatus).toBe('approved');
    expect(world.state.requests.find((r) => r.id === other.id).reviewStatus).toBe('in_review');
    expect(touched.scanned).toEqual([mine.id]);
    const myCase = world.state.cases.find((c) => c.serviceRequestId === mine.id);
    expect(new Set(touched.caseIds)).toEqual(new Set([myCase.id]));
    expect(world.state.bitrixDealDocuments.map((d) => d.status)).toEqual(['attached']);
    await expect(session.quote({ request: String(other.id) })).rejects.toMatchObject({ code: 'request_not_tracked' });
    await expect(session.quote({ amount: '-5' })).rejects.toMatchObject({ code: 'bad_amount' });
    await expect(session.pay()).rejects.toMatchObject({ code: 'no_invoice' });

    await session.quote({ amount: '120000' });
    await session.tick();
    const quotation = world.state.caseQuotations.find((q) => q.caseId === myCase.id);
    expect(quotation.status).toBe('published');
    await expect(session.won()).rejects.toMatchObject({ code: 'not_paid' });

    await services.acceptQuotation({ userId: 101, quotationId: quotation.id }); // what the app does
    await services.ensureInvoiceForPatient({ userId: 101, quotationId: quotation.id });
    await expect(session.quote()).rejects.toMatchObject({ code: 'already_accepted' });

    await expect(session.pay()).resolves.toMatch(/no money moved/);
    await expect(session.pay()).rejects.toMatchObject({ code: 'already_paid' });
    expect(world.state.payments).toHaveLength(1);
    expect(Object.keys(rzpStore.getState().payments)).toHaveLength(1);

    await expect(session.won()).resolves.toMatch(/completed/);
    const report = await session.final();
    expect(report).toMatch(/completed/);
    expect(report).toMatch(/payments\s+completed/);
    expect(await session.status()).not.toContain('+917000000001');
  });
});
