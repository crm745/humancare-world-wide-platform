/* global describe, test, expect, jest, beforeEach, afterEach */
// The read-only Private Charter Deal link audit (scripts/audit-private-charter-deal-links.js). The real Bitrix24 client and identity check run against an
// in-memory portal and database. After EVERY test: neither changed, only the two read methods were called, and no write was attempted.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const fs = require('fs');
const path = require('path');
const { run, format, readOnlyFetch } = require('../../scripts/audit-private-charter-deal-links');
const identity = require('../../src/modules/bitrix/private-charter-identity');
const { ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');
const { FIELD } = require('../../src/modules/bitrix/bitrix-deal');

const WEBHOOK = 'https://portal.invalid/rest/1/webhook-token-value/';
const SECRET = 'run-secret-value-'.repeat(3);
const DB_URL = 'mysql://auditor:db-password-value@db.invalid:3306/humancare_production';
const ENV = Object.freeze({
  AUDIT_DATABASE_URL: DB_URL, BITRIX_SYNC_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', BITRIX24_WEBHOOK_URL: WEBHOOK,
  BITRIX_ALLOWED_PORTAL_HOST: 'portal.invalid', [identity.SECRET_VARIABLE]: SECRET,
});
const READ_GRANTS = ['GRANT USAGE ON *.* TO `auditor`@`%`', 'GRANT SELECT ON `humancare_production`.* TO `auditor`@`%`'];
const NAME = 'Asha Rao Iyer';
const PHONE = '+919812345678';

const requestOf = (n) => ({ id: 100 + n, userId: 5, serviceKey: 'privatecharter', referenceNumber: `REQ-${1100 + n}`, patientName: NAME, patientContact: PHONE });
const linkOf = (n, over = {}) => ({
  caseId: n, bitrixDealId: String(9000 + n), categoryId: '0', profile: 'actual',
  case: { id: n, referenceNumber: `CASE-${1000 + n}`, patientName: NAME, serviceRequest: requestOf(n) }, ...over,
});
const dealOf = (n, over = {}) => ({
  ID: String(9000 + n), CATEGORY_ID: '0', [ACTUAL_FIELD.CASE_REFERENCE]: `CASE-${1000 + n}`, [ACTUAL_FIELD.PATIENT_NAME]: NAME, [ACTUAL_FIELD.CONTACT_NUMBER]: PHONE, ...over,
});
const bindingFor = (n, env = { ...ENV, DATABASE_URL: DB_URL }) => ({ id: n, serviceRequestId: 100 + n, detail: identity.buildRunBinding({ env, request: requestOf(n), runId: `RUN-AUDIT-00${n}` }) });
const tagOf = (event) => ({ ORIGINATOR_ID: identity.RUN_ORIGINATOR, ORIGIN_ID: `${event.detail.runId}:${event.detail.sig.slice(0, 32)}` });

let world;
let before;
const setWorld = ({ links = [linkOf(1)], deals = [dealOf(1)], events = [], grants = READ_GRANTS, unlinked = 0 } = {}) => {
  world.data = { links, deals, events, grants, unlinked };
  before = JSON.stringify(world.data);
};

// Anything but these reads is recorded as a write attempt and fails.
const readOnlyProxy = (name, allowed) => new Proxy(allowed, {
  get(target, key) {
    if (key in target) return target[key];
    if (key === 'then') return undefined;
    world.forbidden.push(`${name}.${String(key)}`);
    throw new Error('not a read');
  },
});
const database = () => readOnlyProxy('prisma', {
  $queryRawUnsafe: jest.fn(async (sql) => { world.sql.push(sql); return world.data.grants.map((grant) => ({ 'Grants for auditor@%': grant })); }),
  $disconnect: jest.fn(async () => undefined),
  bitrixDealLink: readOnlyProxy('bitrixDealLink', {
    findMany: jest.fn(async (args) => { world.query = args; return JSON.parse(JSON.stringify(world.data.links)); }),
    count: jest.fn(async () => world.data.unlinked),
  }),
  requestEvent: readOnlyProxy('requestEvent', {
    findMany: jest.fn(async ({ where }) => {
      if (world.eventsFail === where.serviceRequestId) throw new Error(`connection lost for ${NAME}`);
      return world.data.events.filter((event) => event.serviceRequestId === where.serviceRequestId);
    }),
  }),
});

const reply = (body, status = 200) => ({ status, ok: status < 400, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const portal = async (url, init) => {
  const method = url.slice(WEBHOOK.length, -'.json'.length);
  const body = JSON.parse(init.body);
  world.calls.push(method);
  const special = world.answer && world.answer(method, body);
  if (special) return special();
  if (method === 'crm.deal.get') {
    const deal = world.data.deals.find((d) => d.ID === body.id);
    return deal ? reply({ result: deal }) : reply({ error: 'NOT_FOUND', error_description: 'Not found' }, 400);
  }
  const [field, reference] = Object.entries(body.filter).find(([key]) => key.startsWith('=UF_CRM_'));
  const result = world.data.deals.filter((d) => d[field.slice(1)] === reference);
  return reply({ result, total: result.length });
};

const audit = (over = {}) => run({ argv: ['--read-only'], env: ENV, connect: () => { world.connected += 1; return database(); }, fetchImpl: portal, ...over });

beforeEach(() => {
  world = { calls: [], forbidden: [], sql: [], connected: 0, answer: null, eventsFail: null, query: null };
  setWorld();
});

afterEach(() => {
  expect(JSON.stringify(world.data)).toBe(before);
  expect(world.forbidden).toEqual([]);
  expect(world.calls.filter((method) => method !== 'crm.deal.get' && method !== 'crm.deal.list')).toEqual([]);
  expect(world.sql.filter((sql) => sql !== 'SHOW GRANTS FOR CURRENT_USER')).toEqual([]);
});

const expectFinding = async (outcome, codes, result = 'REVIEW REQUIRED') => {
  const report = await audit();
  expect(report.findings).toEqual([{ caseId: 1, outcome, codes }]);
  expect(report.result).toBe(result);
  return report;
};

describe('findings', () => {
  test('a valid Deal passes, read once, and only linked Private Charter Cases are selected', async () => {
    const report = await audit();
    expect(report).toMatchObject({ result: 'PASS', exitCode: 0, findings: [], totals: { linked: 1, verified: 1, missing: 0, mismatched: 0, unreadable: 0, incomplete: 0 } });
    expect(world.calls).toEqual(['crm.deal.get', 'crm.deal.list']);
    expect(world.query.where).toEqual({ bitrixDealId: { not: null }, case: { serviceRequest: { serviceKey: 'privatecharter' } } });
  });

  test('a test-pipeline link is checked on the test pipeline fields', async () => {
    setWorld({
      links: [linkOf(1, { categoryId: '38', profile: null })],
      deals: [{ ID: '9001', CATEGORY_ID: '38', [FIELD.REFERENCE]: 'CASE-1001', [FIELD.PATIENT_NAME]: NAME, [FIELD.PATIENT_MOBILE]: PHONE }],
    });
    await expect(audit()).resolves.toMatchObject({ result: 'PASS' });
  });

  test('a missing Deal', async () => {
    setWorld({ deals: [] });
    const report = await expectFinding('missing', ['deal_not_found']);
    expect(report.totals.missing).toBe(1);
  });

  test.each([
    ['wrong category', { CATEGORY_ID: '38' }, 'category_mismatch'],
    ['wrong Case reference', { [ACTUAL_FIELD.CASE_REFERENCE]: 'CASE-9999' }, 'reference_mismatch'],
    ['wrong service', { [FIELD.REQUIRED_SERVICE]: ['2848'] }, 'service_value_mismatch'],
    ['patient name mismatch', { [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }, 'patient_name_mismatch'],
    ['phone mismatch', { [ACTUAL_FIELD.CONTACT_NUMBER]: '+919800000000' }, 'contact_number_mismatch'],
    ['an empty name', { [ACTUAL_FIELD.PATIENT_NAME]: null }, 'patient_name_mismatch'],
    ['a test-run tag on an unbound request', { ORIGINATOR_ID: identity.RUN_ORIGINATOR, ORIGIN_ID: 'RUN-X:abc' }, 'deal_belongs_to_test_run'],
  ])('%s', async (_name, over, code) => {
    setWorld({ deals: [dealOf(1, over)] });
    const report = await expectFinding('mismatch', [code]);
    expect(report.mismatchesByCode).toEqual({ [code]: 1 });
  });

  test('a bound request: the correct signed tag passes', async () => {
    const event = bindingFor(1);
    setWorld({ events: [event], deals: [dealOf(1, tagOf(event))] });
    await expect(audit()).resolves.toMatchObject({ result: 'PASS' });
  });

  test.each([
    ['no tag', {}],
    ['another tag', { ORIGINATOR_ID: identity.RUN_ORIGINATOR, ORIGIN_ID: 'RUN-AUDIT-001:0000' }],
  ])('a bound request: %s on the Deal', async (_name, over) => {
    setWorld({ events: [bindingFor(1)], deals: [dealOf(1, over)] });
    await expectFinding('mismatch', ['run_binding_mismatch']);
  });

  test('a binding with a bad signature is a mismatch, and the Deal is not read', async () => {
    setWorld({ events: [bindingFor(1, { ...ENV, DATABASE_URL: DB_URL, [identity.SECRET_VARIABLE]: 'x'.repeat(40) })] });
    await expectFinding('mismatch', ['run_binding_invalid']);
    expect(world.calls).not.toContain('crm.deal.get');
  });

  test('a bound request without the secret cannot be judged: BLOCKED', async () => {
    setWorld({ events: [bindingFor(1)] });
    const report = await audit({ env: { ...ENV, [identity.SECRET_VARIABLE]: '' } });
    expect(report).toMatchObject({ result: 'BLOCKED', findings: [{ caseId: 1, outcome: 'unreadable', codes: ['run_secret_missing'] }] });
  });

  test.each([
    ['an unknown category', { categoryId: '99' }, 'category_unknown'],
    ['a link profile that contradicts its category', { profile: 'test' }, 'link_profile_mismatch'],
  ])('%s on the link', async (_name, over, code) => {
    setWorld({ links: [linkOf(1, over)] });
    const report = await audit();
    expect(report.findings[0]).toMatchObject({ outcome: 'mismatch' });
    expect(report.findings[0].codes[0]).toBe(code);
    expect(world.calls).not.toContain('crm.deal.get');
  });
});

describe('failures and incomplete answers are reported, never skipped', () => {
  const timeout = () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };

  test('an API timeout is BLOCKED, with no further call for that Case', async () => {
    world.answer = () => timeout;
    const report = await expectFinding('unreadable', ['timeout'], 'BLOCKED');
    expect(report.exitCode).toBe(2);
    expect(world.calls).toEqual(['crm.deal.get']);
  });

  test.each([
    ['a server error', () => reply('oops', 500), 'server_error'],
    ['a rate-limit refusal', () => reply({ error: 'QUERY_LIMIT_EXCEEDED' }, 503), 'bitrix_error'],
  ])('%s is unreadable', async (_name, answer, code) => {
    world.answer = () => answer;
    await expectFinding('unreadable', [code], 'BLOCKED');
  });

  test.each([
    ['a list instead of a Deal', () => reply({ result: [] }), 'unexpected_shape'],
    ['text that is not JSON', () => reply('<html>'), 'unreadable_response'],
    ['no result', () => reply({}), 'no_result'],
  ])('%s is incomplete', async (_name, answer, code) => {
    world.answer = (method) => (method === 'crm.deal.get' ? answer : null);
    await expectFinding('incomplete', [code]);
  });

  test('a Deal answer without the identity fields is incomplete, not a mismatch', async () => {
    setWorld({ deals: [{ ID: '9001', CATEGORY_ID: '0', [ACTUAL_FIELD.CASE_REFERENCE]: 'CASE-1001' }] });
    await expectFinding('incomplete', ['incomplete_response']);
  });

  test('a duplicate reference, in any category, is ambiguous even when the linked Deal matches', async () => {
    setWorld({ deals: [dealOf(1), dealOf(1, { ID: '777', CATEGORY_ID: '38' })] });
    await expectFinding('incomplete', ['duplicate_reference']);
  });

  test('a duplicate is also named on a mismatched Deal', async () => {
    setWorld({ deals: [dealOf(1, { [ACTUAL_FIELD.PATIENT_NAME]: 'Other' }), dealOf(1, { ID: '777' })] });
    await expectFinding('mismatch', ['patient_name_mismatch', 'duplicate_reference']);
  });

  test('the reference sitting on another Deal is named', async () => {
    setWorld({ deals: [dealOf(1, { ID: '777' })] });
    await expectFinding('missing', ['deal_not_found', 'reference_on_another_deal']);
  });

  test.each([
    ['an empty search for a verified Deal', () => reply({ result: [], total: 0 }), 'incomplete', 'reference_search_empty', 'REVIEW REQUIRED'],
    ['a truncated search', () => reply({ result: [dealOf(1)], next: 50, total: 60 }), 'incomplete', 'reference_search_truncated', 'REVIEW REQUIRED'],
    ['a search that times out', timeout, 'unreadable', 'reference_search_timeout', 'BLOCKED'],
  ])('%s', async (_name, answer, outcome, code, result) => {
    world.answer = (method) => (method === 'crm.deal.list' ? answer : null);
    await expectFinding(outcome, [code], result);
  });

  test('a database error for one Case is reported without its text, and the others are still audited', async () => {
    setWorld({ links: [linkOf(1), linkOf(2)], deals: [dealOf(1), dealOf(2)] });
    world.eventsFail = 101;
    const report = await audit();
    expect(report).toMatchObject({ result: 'BLOCKED', totals: { linked: 2, verified: 1, unreadable: 1 }, findings: [{ caseId: 1, outcome: 'unreadable', codes: ['audit_error'] }] });
    expect(format(report)).not.toContain(NAME);
  });

  test('no linked Case at all is not a PASS', async () => {
    setWorld({ links: [], deals: [], unlinked: 3 });
    await expect(audit()).resolves.toMatchObject({ result: 'REVIEW REQUIRED', unlinked: 3, totals: { linked: 0 } });
  });
});

test('the report holds counts, Case IDs and codes only', async () => {
  const event = bindingFor(2);
  setWorld({ links: [linkOf(1), linkOf(2)], events: [event], deals: [dealOf(1, { [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }), dealOf(2)] });
  const report = await audit();
  const text = `${format(report)}\n${JSON.stringify(report)}`;
  expect(format(report)).toContain('patient_name_mismatch: 1');
  expect(format(report)).toContain('RESULT: REVIEW REQUIRED');
  for (const secret of [NAME, 'Priya', PHONE, '9812345678', 'webhook-token-value', 'portal.invalid', SECRET, 'db-password-value', 'auditor', event.detail.sig.slice(0, 32), 'RUN-AUDIT']) {
    expect(text).not.toContain(secret);
  }
});

describe('refusals before anything is read', () => {
  test.each([[[]], [['--execute']], [['--read-only', '--repair']]])('the arguments %p', async (argv) => {
    await expect(audit({ argv })).resolves.toMatchObject({ refused: 'read_only_flag_required', exitCode: 2 });
    expect(world.connected).toBe(0);
    expect(world.calls).toEqual([]);
  });

  test.each([
    [{ AUDIT_DATABASE_URL: '', DATABASE_URL: DB_URL }, 'audit_database_url_missing'],
    [{ AUDIT_DATABASE_URL: 'nonsense' }, 'database_not_identified'],
    [{ BITRIX_SYNC_ENABLED: 'false' }, 'bitrix_switches_off'],
    [{ BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: '' }, 'bitrix_switches_off'],
    [{ BITRIX24_WEBHOOK_URL: '' }, 'webhook_not_configured'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: '' }, 'portal_allowlist_required'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: 'other.invalid' }, 'portal_host_not_allowed'],
  ])('the environment %p', async (over, code) => {
    await expect(audit({ env: { ...ENV, ...over } })).resolves.toMatchObject({ refused: code, result: 'BLOCKED' });
    expect(world.connected).toBe(0);
    expect(world.calls).toEqual([]);
  });

  test.each([
    ['all privileges', ['GRANT ALL PRIVILEGES ON *.* TO `app`@`%`']],
    ['a write privilege', [...READ_GRANTS, 'GRANT SELECT, UPDATE ON `humancare_production`.`cases` TO `auditor`@`%`']],
    ['a grant option', ['GRANT SELECT ON `humancare_production`.* TO `auditor`@`%` WITH GRANT OPTION']],
    ['a role', [...READ_GRANTS, 'GRANT `writer`@`%` TO `auditor`@`%`']],
  ])('a database user with %s', async (_name, grants) => {
    setWorld({ grants });
    await expect(audit()).resolves.toMatchObject({ refused: 'database_not_read_only' });
    expect(world.calls).toEqual([]);
    expect(world.query).toBeNull();
  });

  test('grants that cannot be read, or hold no SELECT', async () => {
    setWorld({ grants: ['GRANT USAGE ON *.* TO `auditor`@`%`'] });
    await expect(audit()).resolves.toMatchObject({ refused: 'database_grants_unreadable' });
  });
});

describe('the script cannot write', () => {
  test.each(['crm.deal.add', 'crm.deal.update', 'crm.deal.delete', 'crm.item.get', 'crm.item.update', 'crm.lead.add'])('%s is refused before it is sent', async (method) => {
    const send = jest.fn();
    await expect(readOnlyFetch(ENV, send)(`${WEBHOOK}${method}.json`, {})).rejects.toThrow('only read Deals');
    expect(send).not.toHaveBeenCalled();
  });

  test('another address is refused, and a redirect is never followed', async () => {
    const send = jest.fn();
    await expect(readOnlyFetch(ENV, send)('https://elsewhere.invalid/crm.deal.get.json', {})).rejects.toThrow('only read Deals');
    await readOnlyFetch(ENV, send)(`${WEBHOOK}crm.deal.get.json`, { method: 'POST' });
    expect(send).toHaveBeenCalledWith(`${WEBHOOK}crm.deal.get.json`, { method: 'POST', redirect: 'error' });
  });

  test('its source holds no write call', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'audit-private-charter-deal-links.js'), 'utf8');
    expect(source).not.toMatch(/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(|\$executeRaw|\$transaction|createDeal|updateDealFiles|downloadBitrixFile|razorpay/i);
  });
});
