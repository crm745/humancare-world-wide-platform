/* global describe, test, expect, jest, beforeEach, afterEach */
// The read-only portal-wide Case reference audit (scripts/audit-bitrix-case-references.js) against an in-memory portal that pages like Bitrix24.
// After EVERY test: the portal did not change and only crm.deal.list was called.
const fs = require('fs');
const path = require('path');
const { run, format, readOnlyFetch } = require('../../scripts/audit-bitrix-case-references');
const { FIELD } = require('../../src/modules/bitrix/bitrix-deal');
const { ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');
const { createDispatcher } = require('../../src/modules/bitrix/queue/dispatcher');

const WEBHOOK = 'https://portal.invalid/rest/1/webhook-token-value/';
const ENV = Object.freeze({ BITRIX_SYNC_ENABLED: 'true', BITRIX24_WEBHOOK_URL: WEBHOOK, BITRIX_ALLOWED_PORTAL_HOST: 'portal.invalid' });
const NEXT = ['--read-only', '--next-production-case-id', '100']; // CASE-1100 and later are not issued yet
const NAME = 'Asha Rao Iyer';
const PHONE = '+919812345678';
const EMAIL = 'asha@example.invalid';

const A = ACTUAL_FIELD.CASE_REFERENCE;
const T = FIELD.REFERENCE;
const deal = (id, reference = `CASE-${1000 + id}`, category = '0', over = {}) => ({ ID: String(id), CATEGORY_ID: category, [A]: reference, [T]: null, ...over });

let deals;
let before;
let calls;
let answer; // (body, pageNumber) -> a function giving a special answer, or null

const reply = (body, status = 200) => ({ status, ok: status < 400, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const pageOf = (body) => {
  const all = deals.filter((d) => Number(d.ID) > body.filter['>ID']).sort((a, b) => Number(a.ID) - Number(b.ID));
  return { result: all.slice(0, 50), total: all.length, ...(all.length > 50 && { next: 50 }) };
};
const portal = async (url, init) => {
  const body = JSON.parse(init.body);
  calls.push({ method: url.slice(WEBHOOK.length), body, redirect: init.redirect });
  const special = answer && answer(body, calls.length);
  return special ? special(init) : reply(pageOf(body));
};
const setDeals = (list) => { deals = list; before = JSON.stringify(list); };
const audit = (over = {}) => run({ argv: NEXT, env: ENV, fetchImpl: portal, ...over });
const rows = (list) => list.map((r) => [r.dealId, r.category, r.reference, r.code]);

beforeEach(() => { setDeals([deal(1)]); calls = []; answer = null; });
afterEach(() => {
  expect(JSON.stringify(deals)).toBe(before);
  expect(calls.filter((call) => call.method !== 'crm.deal.list.json' || call.redirect !== 'error')).toEqual([]);
});

describe('the whole portal is read', () => {
  test('every category, with no category filter, selecting only identifiers and reference fields', async () => {
    setDeals([deal(1), deal(2, 'CASE-1002', '38', { [A]: null, [T]: 'CASE-1002' }), deal(3, 'CASE-1003', '57')]);
    const report = await audit();
    expect(report).toMatchObject({ result: 'PASS', exitCode: 0, findings: [], categories: { 0: 1, 38: 1, 57: 1 }, totals: { deals: 3, caseReferences: 3 } });
    expect(calls[0].body).toEqual({ filter: { '>ID': 0 }, select: ['ID', 'CATEGORY_ID', A, T], order: { ID: 'ASC' }, start: 0 });
  });

  test.each([[50, 1], [51, 2], [120, 3]])('%i Deals take %i pages, each starting after the last ID', async (count, pages) => {
    setDeals(Array.from({ length: count }, (_, i) => deal(i + 1, `CASE-${1001 + (i % 99)}`)));
    const report = await audit();
    expect(report.totals).toMatchObject({ deals: count, pages });
    expect(calls.map((call) => call.body.filter['>ID'])).toEqual([0, 50, 100].slice(0, pages));
  });

  test('a portal showing no Deal at all is not a PASS', async () => {
    setDeals([]);
    await expect(audit()).resolves.toMatchObject({ result: 'REVIEW REQUIRED', exitCode: 1 });
  });
});

describe('collisions', () => {
  test('a duplicate across categories, pages and the two reference fields', async () => {
    setDeals([deal(1, 'CASE-1050'), ...Array.from({ length: 55 }, (_, i) => deal(i + 2, '')), deal(90, null, '38', { [T]: 'CASE-1050' })]);
    const report = await audit();
    expect(report.result).toBe('REVIEW REQUIRED');
    expect(rows(report.findings)).toEqual([['1', '0', 'CASE-1050', 'duplicate_reference'], ['90', '38', 'CASE-1050', 'duplicate_reference']]);
  });

  test('both fields of one Deal holding the same reference is not a duplicate; holding different ones is a conflict', async () => {
    setDeals([deal(1, 'CASE-1001', '0', { [T]: 'CASE-1001' }), deal(2, 'CASE-1002', '0', { [T]: 'CASE-1003' })]);
    const report = await audit();
    expect(rows(report.findings)).toEqual([['2', '0', 'CASE-1002', 'conflicting_reference_fields'], ['2', '0', 'CASE-1003', 'conflicting_reference_fields']]);
  });

  test('next production Case id: its number and everything later collides, up to the non-production blocks', async () => {
    setDeals([deal(1, 'CASE-1099'), deal(2, 'CASE-1100'), deal(3, 'CASE-5000', '38'), deal(4, 'CASE-999999999'), deal(5, 'CASE-1000000000'), deal(6, 'CASE-2000000007')]);
    const report = await audit();
    expect(rows(report.findings)).toEqual([
      ['2', '0', 'CASE-1100', 'future_production_reference'], ['3', '38', 'CASE-5000', 'future_production_reference'], ['4', '0', 'CASE-999999999', 'future_production_reference'],
    ]);
    expect(report.totals.isolatedNonProduction).toBe(2);
  });

  test('a production Case id range is inclusive, and given in Case ids', async () => {
    setDeals([deal(1, 'CASE-1199'), deal(2, 'CASE-1200'), deal(3, 'CASE-1300'), deal(4, 'CASE-1301')]);
    const report = await audit({ argv: ['--read-only', '--production-case-id-range', '200-300'] });
    expect(report.checked).toEqual({ from: 1200, to: 1300 });
    expect(rows(report.findings)).toEqual([['2', '0', 'CASE-1200', 'in_production_range'], ['3', '0', 'CASE-1300', 'in_production_range']]);
  });
});

describe('missing, invalid and unreadable references', () => {
  test('Deals without a reference are listed apart and do not fail the audit; REQ- references are valid', async () => {
    setDeals([deal(1), deal(2, null), deal(3, '  ', '38', { [T]: false }), deal(4, 'REQ-1044')]);
    const report = await audit();
    expect(report).toMatchObject({ result: 'PASS', findings: [], totals: { requestReferences: 1 } });
    expect(rows(report.missing)).toEqual([['2', '0', '-', 'reference_missing'], ['3', '38', '-', 'reference_missing']]);
  });

  test.each([`CASE-${NAME}`, 'CASE-', 'CASE-12A', 'CASE 1500', `CASE-1500 ${PHONE}`, 'CASE-1234567890123456', EMAIL])('%s is an invalid format, and its text is not repeated', async (value) => {
    setDeals([deal(1, value)]);
    const report = await audit();
    expect(report.result).toBe('REVIEW REQUIRED');
    expect(rows(report.findings)).toEqual([['1', '0', '-', 'reference_format_invalid']]);
    expect(`${format(report)}${JSON.stringify(report)}`).not.toContain(value === 'CASE-' ? 'CASE- ' : value);
  });

  test.each(['case-1500', ' CASE-1500 ', 'CASE-01500'])('a near variant %p is named and still compared', async (value) => {
    setDeals([deal(1, value), deal(2, 'CASE-1500')]);
    const report = await audit();
    expect(report.findings.filter((f) => f.dealId === '1').map((f) => [f.reference, f.code])).toEqual([
      ['CASE-1500', 'reference_format_variant'], ['CASE-1500', 'duplicate_reference'], ['CASE-1500', 'future_production_reference'],
    ]);
  });

  test.each([
    ['a field absent from the answer', { ID: '2', CATEGORY_ID: '0', [A]: 'CASE-1002' }, 'reference_field_absent'],
    ['a field that is not text', deal(2, ['CASE-1002']), 'reference_field_unreadable'],
    ['a category that cannot be read', deal(2, 'CASE-1002', NAME), 'category_unreadable'],
  ])('%s is BLOCKED', async (_name, bad, code) => {
    setDeals([deal(1), bad]);
    const report = await audit();
    expect(report).toMatchObject({ result: 'BLOCKED', exitCode: 2, problem: null });
    expect(report.unreadable.map((u) => u.code)).toEqual([code]);
    expect(format(report)).not.toContain(NAME);
  });
});

describe('API errors and incomplete pagination are BLOCKED, never PASS', () => {
  const timeout = () => { throw Object.assign(new Error(`aborted for ${NAME}`), { name: 'AbortError' }); };
  const many = () => setDeals(Array.from({ length: 60 }, (_, i) => deal(i + 1, `CASE-${1001 + i}`)));
  const onPage = (number, special) => { answer = (_body, page) => (page === number ? special : null); };

  test.each([
    ['a timeout', timeout, 'timeout'],
    ['a lost connection', () => { throw new Error(`reset ${WEBHOOK}`); }, 'network_error'],
    ['a server error', () => reply('oops', 500), 'server_error'],
    ['a rate-limit refusal', () => reply({ error: 'QUERY_LIMIT_EXCEEDED' }, 503), 'bitrix_error'],
    ['a refused permission', () => reply({ error: 'ACCESS_DENIED', error_description: NAME }, 403), 'bitrix_error'],
    ['an HTTP error without a body', () => reply({}, 404), 'http_error'],
    ['text that is not JSON', () => reply('<html>'), 'unreadable_response'],
    ['no list', () => reply({ result: {} }), 'unexpected_shape'],
    ['no total', () => reply({ result: [deal(1)] }), 'pagination_total_unreadable'],
    ['fewer Deals than the total, with no next page', () => reply({ result: [deal(1)], total: 2 }), 'pagination_incomplete'],
    ['a next page announced by an empty one', () => reply({ result: [], total: 9, next: 50 }), 'pagination_incomplete'],
    ['Deals out of order', () => reply({ result: [deal(2), deal(1)], total: 2 }), 'pagination_order_invalid'],
    ['a Deal without a usable ID', () => reply({ result: [{ ID: 'x' }], total: 1 }), 'pagination_order_invalid'],
  ])('%s', async (_name, special, code) => {
    onPage(1, special);
    const report = await audit();
    expect(report).toMatchObject({ result: 'BLOCKED', exitCode: 2, problem: code });
    expect(calls).toHaveLength(1);
    const text = `${format(report)}${JSON.stringify(report)}`;
    expect(text).toContain('RESULT: BLOCKED');
    expect(text).not.toContain(NAME);
    expect(text).not.toContain('webhook-token-value');
  });

  test.each([
    ['a timeout on the second page', timeout, 'timeout'],
    ['a second page that repeats the first', () => reply(pageOf({ filter: { '>ID': 0 } })), 'pagination_order_invalid'],
    ['a second page that ends early', () => reply({ result: [], total: 0 }), 'pagination_incomplete'],
  ])('%s keeps what was read and is BLOCKED', async (_name, special, code) => {
    many();
    onPage(2, special);
    const report = await audit();
    expect(report).toMatchObject({ result: 'BLOCKED', problem: code, totals: { deals: 50 } });
    expect(format(report)).toContain('SCAN INCOMPLETE');
  });

  test('a request that never answers is aborted after the timeout', async () => {
    jest.useFakeTimers();
    try {
      answer = () => (init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
      const pending = audit();
      await jest.advanceTimersByTimeAsync(15000);
      await expect(pending).resolves.toMatchObject({ result: 'BLOCKED', problem: 'timeout' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('a closed gateway sends nothing', async () => {
    const gateway = createDispatcher();
    gateway.run = async (_fn, { refuse }) => { throw refuse('circuit_open'); };
    await expect(audit({ gateway })).resolves.toMatchObject({ result: 'BLOCKED', problem: 'gate_closed' });
    expect(calls).toEqual([]);
  });
});

test('no personal information reaches the report, even when the portal returns it unasked', async () => {
  const personal = { TITLE: NAME, [ACTUAL_FIELD.PATIENT_NAME]: NAME, [ACTUAL_FIELD.CONTACT_NUMBER]: PHONE, EMAIL, [ACTUAL_FIELD.MEDICAL_HISTORY]: 'cardiac history', [ACTUAL_FIELD.MEDICAL_REPORTS]: [{ id: 5, url: 'https://portal.invalid/report.pdf' }] };
  setDeals([deal(1, 'CASE-1500', '0', personal), deal(2, 'CASE-1500', '38', personal), deal(3, null, '0', personal), deal(4, NAME, '0', personal)]);
  const report = await audit();
  const text = `${format(report)}\n${JSON.stringify(report)}`;
  for (const secret of [NAME, 'Asha', PHONE, '9812345678', EMAIL, 'cardiac', 'report.pdf', 'webhook-token-value', 'portal.invalid']) expect(text).not.toContain(secret);
  expect(format(report)).toContain('  1  0  CASE-1500  duplicate_reference');
});

describe('refusals before anything is read', () => {
  test.each([
    [[], 'read_only_flag_required'],
    [['--next-production-case-id', '5'], 'read_only_flag_required'],
    [['--read-only'], 'production_case_ids_required'],
    [['--read-only', '--repair', '5'], 'production_case_ids_required'],
    [[...NEXT, '--delete'], 'production_case_ids_required'],
    [['--read-only', '--next-production-case-id', 'CASE-1005'], 'production_case_ids_invalid'],
    [['--read-only', '--next-production-case-id', '9999999999'], 'production_case_ids_invalid'],
    [['--read-only', '--production-case-id-range', '9-3'], 'production_case_ids_invalid'],
  ])('the arguments %p', async (argv, code) => {
    await expect(audit({ argv })).resolves.toMatchObject({ refused: code, result: 'BLOCKED', exitCode: 2 });
    expect(calls).toEqual([]);
  });

  test.each([
    [{ BITRIX_SYNC_ENABLED: 'false' }, 'bitrix_switches_off'],
    [{ BITRIX24_WEBHOOK_URL: '' }, 'webhook_not_configured'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: '' }, 'portal_allowlist_required'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: 'other.invalid' }, 'portal_host_not_allowed'],
  ])('the environment %p', async (over, code) => {
    await expect(audit({ env: { ...ENV, ...over } })).resolves.toMatchObject({ refused: code });
    expect(calls).toEqual([]);
  });
});

describe('the script cannot write', () => {
  test.each(['crm.deal.add', 'crm.deal.update', 'crm.deal.delete', 'crm.deal.get', 'crm.item.update', 'crm.lead.add'])('%s is refused before it is sent', async (method) => {
    const send = jest.fn();
    await expect(readOnlyFetch(ENV, send)(`${WEBHOOK}${method}.json`, {})).rejects.toThrow('only list Deals');
    expect(send).not.toHaveBeenCalled();
  });

  test('its source names no write method and loads no database', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'audit-bitrix-case-references.js'), 'utf8');
    expect(source).not.toMatch(/crm\.[a-z.]*(add|update|delete)|createDeal|updateDealFiles|@prisma\/client|db\/prisma/);
  });
});
