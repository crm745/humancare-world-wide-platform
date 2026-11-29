// Shared in-memory fakes for the Commercial verification runner tests. No database, no network: a small Prisma stand-in (it records every write) and a seed with ONE
// target Case and UNRELATED records that must never change. Every id, host and token is fake.
const { ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');
const { FIELD } = require('../../src/modules/bitrix/bitrix-deal');

const STRETCHER = 'commercialair_stretcher';
const DEAL_ID = '5001';
const REFERENCE = 'REQ-300';
const BASE_ENV = Object.freeze({
  NODE_ENV: 'development', DATABASE_URL: 'mysql://dbuser:DbPassw0rdSecret@localhost:3306/humancare_dev',
  BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual',
  BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'true', BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true', BITRIX_COMMERCIAL_DOCUMENTS_ENABLED: 'true',
  BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-real-token/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.invalid',
  BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001', // the server-side identity of the one E2E run
});
const TARGET_ARGS = Object.freeze(['--case-id', '300', '--case-reference', REFERENCE, '--request-id', '900', '--patient-id', '55', '--travel-type', 'stretcher', '--deal-id', DEAL_ID]);
const ONCE = Object.freeze(['--once', '--ack-worker-stopped']);

const isDate = (v) => Object.prototype.toString.call(v) === '[object Date]';
const copy = (v) => {
  if (isDate(v)) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(copy);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)]));
  return v;
};

// name -> [target table, many?, own field, target field]
const RELATIONS = {
  case: { serviceRequest: ['serviceRequest', false, 'serviceRequestId', 'id'], bitrixDealLink: ['bitrixDealLink', false, 'id', 'caseId'] },
  serviceRequest: { case: ['case', false, 'id', 'serviceRequestId'] },
  bitrixDealLink: { case: ['case', false, 'caseId', 'id'] },
  document: { case: ['case', false, 'caseId', 'id'], dealShares: ['bitrixDealDocument', true, 'id', 'sourceCaseDocumentId'] },
  requestDocument: { serviceRequest: ['serviceRequest', false, 'serviceRequestId', 'id'], dealShares: ['bitrixDealDocument', true, 'id', 'requestDocumentId'] },
  bitrixDealDocument: { sourceCaseDocument: ['document', false, 'sourceCaseDocumentId', 'id'], requestDocument: ['requestDocument', false, 'requestDocumentId', 'id'], dealLink: ['bitrixDealLink', false, 'dealLinkId', 'id'] },
  caseQuotation: { case: ['case', false, 'caseId', 'id'] },
  invoice: { case: ['case', false, 'caseId', 'id'], quotation: ['caseQuotation', false, 'quotationId', 'id'], payments: ['payment', true, 'id', 'invoiceId'] },
};
const UNIQUE = { integrationInbox: [['source', 'externalEventId']], integrationOutbox: [['idempotencyKey']], auditLog: [['entityType', 'entityId', 'idempotencyKey']], notification: [['idempotencyKey']] };
const TABLES = ['case', 'serviceRequest', 'bitrixDealLink', 'integrationInbox', 'integrationOutbox', 'payment', 'invoice', 'document', 'requestDocument', 'bitrixDealDocument',
  'caseQuotation', 'adminUser', 'auditLog', 'notification', 'caseStageEvent', 'user', 'requestEvent'];

function makeDb(seed = {}, { databaseName = 'humancare_dev' } = {}) {
  const tables = Object.fromEntries(TABLES.map((name) => [name, copy(seed[name] || [])]));
  const writes = [];

  const related = (table, row, key) => {
    const [target, many, own, other] = RELATIONS[table][key];
    const found = row[own] == null ? [] : tables[target].filter((r) => r[other] === row[own]);
    return { target, many, found };
  };
  const test = (value, expected) => {
    if (expected === null) return value === null || value === undefined;
    if (isDate(expected)) return isDate(value) && value.getTime() === expected.getTime();
    if (typeof expected !== 'object') return value === expected;
    return Object.entries(expected).every(([op, x]) => {
      if (op === 'in') return x.includes(value);
      if (op === 'notIn') return !x.includes(value);
      if (op === 'not') return x === null ? value !== null && value !== undefined : !test(value, x);
      if (op === 'startsWith') return typeof value === 'string' && value.startsWith(x);
      if (value === null || value === undefined) return false;
      if (op === 'lt') return value < x;
      if (op === 'lte') return value <= x;
      if (op === 'gt') return value > x;
      if (op === 'gte') return value >= x;
      throw new Error(`fake database: unsupported operator ${op}`);
    });
  };
  const matches = (table, row, where = {}) => Object.entries(where).every(([key, expected]) => {
    if (expected === undefined) return true;
    if (key === 'AND') return [].concat(expected).every((w) => matches(table, row, w));
    if (key === 'OR') return expected.some((w) => matches(table, row, w));
    if (RELATIONS[table] && RELATIONS[table][key]) {
      const { target, many, found } = related(table, row, key);
      if (many) {
        if (expected.none) return !found.some((r) => matches(target, r, expected.none));
        return found.some((r) => matches(target, r, expected.some));
      }
      if ('isNot' in expected) return expected.isNot === null ? found.length > 0 : !(found[0] && matches(target, found[0], expected.isNot));
      return Boolean(found[0]) && matches(target, found[0], expected.is || expected);
    }
    return test(row[key], expected);
  });

  const shape = (table, row, query = {}) => {
    const out = copy(row);
    const wanted = { ...(query.include || {}), ...Object.fromEntries(Object.entries(query.select || {}).filter(([k]) => RELATIONS[table] && RELATIONS[table][k])) };
    for (const [key, nested] of Object.entries(wanted)) {
      const { target, many, found } = related(table, row, key);
      const next = nested === true ? {} : nested;
      out[key] = many ? found.map((r) => shape(target, r, next)) : found[0] ? shape(target, found[0], next) : null;
    }
    return out;
  };
  const apply = (row, data) => {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      row[key] = value && typeof value === 'object' && 'increment' in value ? (row[key] || 0) + value.increment : copy(value);
    }
  };
  const sorted = (rows, orderBy) => {
    if (!orderBy) return rows;
    const [key, direction] = Object.entries([].concat(orderBy)[0])[0];
    return [...rows].sort((a, b) => ((a[key] > b[key]) - (a[key] < b[key])) * (direction === 'desc' ? -1 : 1));
  };

  const db = {
    tables,
    writes,
    // The raw statements the real services use: the database name, the row locks and the payment store's current reads.
    async $queryRaw(strings, ...values) {
      const sql = strings.join('?').replace(/\s+/g, ' ').trim();
      const byId = (name) => tables[name].filter((r) => r.id === values[0]).map(copy);
      if (sql.includes('SELECT DATABASE()')) return [{ db: databaseName }];
      if (sql.startsWith('SELECT id, status, charter_stage, stage_version FROM cases')) return byId('case').map((c) => ({ id: c.id, status: c.status, charter_stage: c.charterStage, stage_version: c.stageVersion }));
      if (sql.includes('sync_status AS syncStatus FROM bitrix_deal_links')) return tables.bitrixDealLink.filter((l) => l.caseId === values[0]).map((l) => ({ syncStatus: l.syncStatus }));
      if (sql.includes('FROM payments WHERE invoice_id')) return tables.payment.filter((p) => p.invoiceId === values[0] && p.status === 'completed').map(copy);
      if (sql.includes('refund_of_payment_id = ?')) return tables.payment.filter((p) => p.kind === 'refund' && p.refundOfPaymentId === values[0] && p.status === 'completed').map(copy);
      if (sql.includes('invoice_id AS invoiceId') && sql.includes('FROM payments WHERE id')) return byId('payment');
      if (sql.includes('case_id AS caseId, status, amount, currency FROM invoices')) return byId('invoice');
      if (/^SELECT id FROM (cases|invoices|payments|service_requests) WHERE id = \? FOR UPDATE$/.test(sql)) return [];
      throw new Error(`fake database: unexpected statement: ${sql.slice(0, 100)}`);
    },
    async $transaction(work) {
      const snapshot = copy(tables);
      const written = writes.length;
      try { return await work(db); } catch (err) {
        for (const name of TABLES) tables[name].splice(0, tables[name].length, ...snapshot[name]);
        writes.length = written;
        throw err;
      }
    },
  };

  for (const table of TABLES) {
    const find = (query = {}) => sorted(tables[table].filter((r) => matches(table, r, query.where)), query.orderBy);
    // A compound unique selector ({ ownerType_ownerId: {...} }) is flattened.
    const flat = (where) => Object.fromEntries(Object.entries(where).flatMap(([k, v]) => (k.includes('_') && v && typeof v === 'object' ? Object.entries(v) : [[k, v]])));
    db[table] = {
      findUnique: async (query) => { const row = find({ where: flat(query.where) })[0]; return row ? shape(table, row, query) : null; },
      findFirst: async (query = {}) => { const row = find(query)[0]; return row ? shape(table, row, query) : null; },
      findMany: async (query = {}) => find(query).slice(0, query.take || 100000).map((r) => shape(table, r, query)),
      count: async (query = {}) => find(query).length,
      create: async ({ data }) => {
        for (const fields of UNIQUE[table] || []) {
          if (fields.every((f) => data[f] != null) && tables[table].some((r) => fields.every((f) => String(r[f]) === String(data[f])))) throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row = { id: 1 + tables[table].reduce((m, r) => Math.max(m, r.id || 0), 1000), createdAt: new Date(), updatedAt: new Date(), ...copy(data) };
        tables[table].push(row);
        writes.push(`${table}.create`);
        return copy(row);
      },
      update: async ({ where, data }) => {
        const row = find({ where })[0];
        if (!row) throw Object.assign(new Error('not found'), { code: 'P2025' });
        apply(row, data);
        writes.push(`${table}.update:${row.id}`);
        return copy(row);
      },
      updateMany: async ({ where, data }) => {
        const rows = find({ where });
        rows.forEach((row) => { apply(row, data); writes.push(`${table}.update:${row.id}`); });
        return { count: rows.length };
      },
    };
  }
  return db;
}

// The target Case 300 (stretcher), another Commercial Case 301 and a Private Charter Case 302.
function seed() {
  const request = (id, over = {}) => ({
    id, userId: 55, serviceKey: STRETCHER, referenceNumber: REFERENCE, patientName: 'E2E-TEST Asha Rao', bitrixLeadId: null, status: 'in_progress', reviewStatus: null, ...over,
  });
  const record = (id, serviceRequestId, referenceNumber, over = {}) => ({
    id, serviceRequestId, referenceNumber, corporateId: null, bitrixLeadId: null, status: 'submitted', charterStage: null, stageVersion: 0, ...over,
  });
  const link = (id, caseId, bitrixDealId) => ({
    id, caseId, bitrixDealId, profile: 'actual', categoryId: '0', stageId: 'NEW', syncStatus: 'synced', externalModifiedAt: new Date('2030-01-02T09:00:00Z'), lastAttemptAt: null,
  });
  return {
    case: [record(300, 900, REFERENCE), record(301, 901, 'REQ-301'), record(302, 902, 'CASE-302')],
    serviceRequest: [request(900, { patientName: 'E2E-TEST RUN-20261127-001' }), request(901, { userId: 56, referenceNumber: 'REQ-301' }), request(902, { userId: 57, serviceKey: 'privatecharter', referenceNumber: 'REQ-302', reviewStatus: 'approved' })],
    bitrixDealLink: [link(1, 300, DEAL_ID), link(2, 301, '7777'), link(3, 302, '8888')],
    user: [{ id: 55 }, { id: 56 }, { id: 57 }],
    adminUser: [{ id: 9, role: 'admin', status: 'active', disabledAt: null, lockedUntil: null }],
  };
}

const makeDeal = (over = {}) => ({
  ID: DEAL_ID, CATEGORY_ID: '0', STAGE_ID: 'UC_9E9NRI', DATE_MODIFY: '2030-01-02T10:00:00+00:00', [ACTUAL_FIELD.CASE_REFERENCE]: REFERENCE, [FIELD.REQUIRED_SERVICE]: '2848', [ACTUAL_FIELD.PATIENT_NAME]: 'E2E-TEST RUN-20261127-001', ...over,
});

const makeLog = () => {
  const lines = [];
  const add = (...parts) => lines.push(parts.join(' '));
  return { lines, log: add, info: add, warn: add, error: add, text: () => lines.join('\n') };
};

// Everything about records that are NOT the target Case's, for a before / after comparison.
function unrelatedState(db) {
  const others = (name, mine) => db.tables[name].filter((r) => !mine(r));
  return JSON.stringify({
    case: others('case', (r) => r.id === 300), serviceRequest: others('serviceRequest', (r) => r.id === 900), bitrixDealLink: others('bitrixDealLink', (r) => r.caseId === 300),
    integrationOutbox: others('integrationOutbox', (r) => r.caseId === 300), document: others('document', (r) => r.caseId === 300), bitrixDealDocument: others('bitrixDealDocument', (r) => r.dealLinkId === 1),
    caseQuotation: others('caseQuotation', (r) => r.caseId === 300), invoice: others('invoice', (r) => r.caseId === 300), payment: others('payment', (r) => r.caseId === 300),
  });
}

module.exports = { STRETCHER, DEAL_ID, REFERENCE, BASE_ENV, TARGET_ARGS, ONCE, makeDb, seed, makeDeal, makeLog, unrelatedState, copy };
