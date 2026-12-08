// READ-ONLY audit: which Bitrix24 Deals, in ANY category, carry a Case reference that production may generate, whether or not a database links them?
//
//   node scripts/audit-bitrix-case-references.js --read-only --next-production-case-id <N>
//   node scripts/audit-bitrix-case-references.js --read-only --production-case-id-range <A>-<B>
//
//   <N> is the id the next production Case will get; <A>-<B> are production Case ids. Both are Case IDS, not reference numbers: production
//   numbers Case <id> as CASE-<1000 + id> (common/safety/case-reference.js).
//
// It changes nothing and repairs nothing:
//   * --read-only must be given; there is no other mode.
//   * NO database is opened.
//   * Bitrix24 gets crm.deal.list and nothing else: the one function that sends requests refuses every other method.
//   * Needs BITRIX_SYNC_ENABLED=true, BITRIX24_WEBHOOK_URL and BITRIX_ALLOWED_PORTAL_HOST (required here).
// Every Deal is listed (no category filter), page by page in ID order, and both reference fields the application has used are read.
// Output: counts, Deal IDs, category ids, CASE-<digits> and short codes. No other field is requested, and a field value that is not a Case
// reference is never printed (it could hold anything, a patient's name included).
//
// Overall result and exit code:  PASS 0 | REVIEW REQUIRED 1 (collisions or bad references for a person, or no Deal visible at all) |
//                                BLOCKED 2 (refused to start, an API error, incomplete pagination or an unreadable field: the audit is not complete).
const path = require('path');
const { BitrixDealCallError, exactDealId, REQUEST_TIMEOUT_MS } = require('../src/modules/bitrix/bitrix-deal.api');
const { isBitrixSyncEnabled, bitrixHostProblem } = require('../src/modules/bitrix/bitrix-config');
const { FIELD } = require('../src/modules/bitrix/bitrix-deal');
const { ACTUAL_FIELD } = require('../src/modules/bitrix/bitrix-profiles');
const { sharedDispatcher, BLOCKING_BITRIX_CODES } = require('../src/modules/bitrix/queue/dispatcher');
const { MIN_BASE } = require('../src/common/safety/case-reference');

const READ_ONLY_FLAG = '--read-only';
const NEXT_FLAG = '--next-production-case-id';
const RANGE_FLAG = '--production-case-id-range';
const METHOD = 'crm.deal.list.json';
const PRODUCTION_BASE = 1000;
const PAGE_SIZE = 50; // Bitrix24's fixed page size
const MAX_PAGES = 20000; // a million Deals: beyond this something is wrong
const REFERENCE_FIELDS = Object.freeze([ACTUAL_FIELD.CASE_REFERENCE, FIELD.REFERENCE]);
const EXIT = { PASS: 0, 'REVIEW REQUIRED': 1, BLOCKED: 2 };

const CASE_REFERENCE = /^CASE-([1-9]\d{0,14})$/;
const NEAR_REFERENCE = /^\s*case-(\d{1,15})\s*$/i; // other letter case, surrounding spaces or leading zeros
const REQUEST_REFERENCE = /^REQ-\d{1,15}$/; // a Commercial Case copies its request's REQ- reference: valid, and never a Case number

const safeCode = (code) => (typeof code === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(code) ? code : 'unknown');
const refused = (code) => ({ refused: code, result: 'BLOCKED', exitCode: EXIT.BLOCKED });
const incomplete = (code) => Object.assign(new BitrixDealCallError('ambiguous', code), { audit: true });

// -> { from, to, code } in REFERENCE NUMBERS, or { problem }
function parseArguments(argv) {
  const [flag, mode, value] = argv;
  if (flag !== READ_ONLY_FLAG) return { problem: 'read_only_flag_required' };
  if (argv.length !== 3 || (mode !== NEXT_FLAG && mode !== RANGE_FLAG)) return { problem: 'production_case_ids_required' };
  const match = (mode === NEXT_FLAG ? /^([1-9]\d{0,9})$/ : /^([1-9]\d{0,9})-([1-9]\d{0,9})$/).exec(value);
  if (!match) return { problem: 'production_case_ids_invalid' };
  const from = PRODUCTION_BASE + Number(match[1]);
  // With only a next id there is no end: everything up to the non-production blocks (MIN_BASE and above) is a number production still has to hand out.
  const to = mode === NEXT_FLAG ? MIN_BASE - 1 : PRODUCTION_BASE + Number(match[2]);
  if (from > to) return { problem: 'production_case_ids_invalid' };
  return { from, to, code: mode === NEXT_FLAG ? 'future_production_reference' : 'in_production_range' };
}

function environmentProblem(env) {
  if (!isBitrixSyncEnabled(env)) return 'bitrix_switches_off';
  if (!env.BITRIX24_WEBHOOK_URL) return 'webhook_not_configured';
  if (!String(env.BITRIX_ALLOWED_PORTAL_HOST || '').trim()) return 'portal_allowlist_required';
  return bitrixHostProblem(env) ? 'portal_host_not_allowed' : null;
}

// The only way a request leaves this script.
function readOnlyFetch(env, fetchImpl) {
  return async (url, init) => {
    if (String(url) !== `${env.BITRIX24_WEBHOOK_URL}${METHOD}`) throw new Error('The audit may only list Deals.');
    return fetchImpl(url, { ...init, redirect: 'error' });
  };
}

// One page of Deals with an ID above `afterId`, in ID order. Throws a BitrixDealCallError for anything that is not a usable answer.
async function exchange(send, env, afterId) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res;
  let text;
  try {
    res = await send(`${env.BITRIX24_WEBHOOK_URL}${METHOD}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filter: { '>ID': afterId }, select: ['ID', 'CATEGORY_ID', ...REFERENCE_FIELDS], order: { ID: 'ASC' }, start: 0 }),
      signal: controller.signal,
    });
    text = await res.text(); // inside the timer: a stalled body is also a timeout
  } catch (err) {
    throw incomplete(err && err.name === 'AbortError' ? 'timeout' : 'network_error');
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  const bitrixCode = data && typeof data.error === 'string' ? data.error.toUpperCase() : null;
  if (!BLOCKING_BITRIX_CODES.has(bitrixCode) && (res.status >= 500 || res.status === 408)) throw incomplete('server_error');
  if (data && data.error) throw Object.assign(incomplete('bitrix_error'), { httpStatus: res.status, bitrixCode });
  if (!res.ok) throw Object.assign(incomplete('http_error'), { httpStatus: res.status });
  if (data === null || typeof data !== 'object') throw incomplete('unreadable_response');
  if (!Array.isArray(data.result)) throw incomplete('unexpected_shape');
  return data;
}

// -> { id, category, references: [{ reference, number, variant }], missing, invalid, unreadable: [codes], requestReference }
function readDeal(deal, id) {
  const category = /^\d{1,10}$/.test(String(deal.CATEGORY_ID)) ? String(deal.CATEGORY_ID) : null;
  const read = { id, category: category ?? '-', references: [], invalid: false, requestReference: false, unreadable: category === null ? ['category_unreadable'] : [] };
  let empty = 0;
  for (const field of REFERENCE_FIELDS) {
    const value = deal[field];
    // A selected field that is not in the answer at all is not "empty": it may be hidden from this webhook user, or not exist.
    if (!Object.prototype.hasOwnProperty.call(deal, field)) { read.unreadable.push('reference_field_absent'); continue; }
    if (value === null || value === false || (typeof value === 'string' && value.trim() === '')) { empty += 1; continue; }
    if (typeof value !== 'string') { read.unreadable.push('reference_field_unreadable'); continue; }
    if (REQUEST_REFERENCE.test(value)) { read.requestReference = true; continue; }
    const exact = CASE_REFERENCE.exec(value);
    const near = exact || NEAR_REFERENCE.exec(value);
    if (!near) { read.invalid = true; continue; }
    const number = Number(near[1]);
    const reference = `CASE-${number}`; // rebuilt from the digits, never the field's own text
    const known = read.references.find((r) => r.reference === reference);
    if (known) known.variant = known.variant || !exact;
    else read.references.push({ reference, number, variant: !exact });
  }
  read.missing = empty === REFERENCE_FIELDS.length;
  read.unreadable = [...new Set(read.unreadable)];
  return read;
}

// Every Deal of the portal. -> { deals, pages, problem } where problem is null only when the listing is known to be complete.
async function scan({ send, env, gateway }) {
  const deals = [];
  let afterId = 0;
  let pages = 0;
  let announced = null; // how many Deals the first page said there are
  try {
    for (;;) {
      if (pages >= MAX_PAGES) throw incomplete('page_limit_reached');
      const page = () => exchange(send, env, afterId);
      const data = gateway ? await gateway.run(page, { refuse: () => incomplete('gate_closed') }) : await page();
      pages += 1;
      const more = data.next !== undefined && data.next !== null;
      if (!Number.isInteger(data.total) || data.total < data.result.length) throw incomplete('pagination_total_unreadable');
      if (announced === null) announced = data.total;
      for (const deal of data.result) {
        const id = deal && exactDealId(deal.ID);
        // IDs must keep rising: otherwise the filter or the order was not honoured and Deals may be skipped or repeated.
        if (!id || !(Number(id) > afterId)) throw incomplete('pagination_order_invalid');
        afterId = Number(id);
        deals.push(readDeal(deal, id));
      }
      if (more && data.result.length === 0) throw incomplete('pagination_incomplete');
      if (!more) {
        if (data.total > data.result.length || deals.length < announced) throw incomplete('pagination_incomplete');
        return { deals, pages, problem: null };
      }
      if (data.result.length > PAGE_SIZE) throw incomplete('unexpected_shape');
    }
  } catch (err) {
    return { deals, pages, problem: err && err.audit ? safeCode(err.code) : 'audit_error' }; // never the error's text
  }
}

function summarise({ deals, pages, problem }, wanted) {
  const owners = new Map(); // reference -> Deal IDs carrying it
  for (const deal of deals) for (const { reference } of deal.references) owners.set(reference, [...(owners.get(reference) || []), deal.id]);

  const findings = [];
  const missing = [];
  const unreadable = [];
  for (const deal of deals) {
    const row = (reference, code) => ({ dealId: deal.id, category: deal.category, reference, code });
    for (const code of deal.unreadable) unreadable.push(row('-', code));
    if (deal.missing) missing.push(row('-', 'reference_missing'));
    if (deal.invalid) findings.push(row('-', 'reference_format_invalid'));
    for (const { reference, number, variant } of deal.references) {
      if (variant) findings.push(row(reference, 'reference_format_variant'));
      if (owners.get(reference).length > 1) findings.push(row(reference, 'duplicate_reference'));
      if (number >= wanted.from && number <= wanted.to) findings.push(row(reference, wanted.code));
    }
    if (deal.references.length > 1) for (const { reference } of deal.references) findings.push(row(reference, 'conflicting_reference_fields'));
  }

  const categories = {};
  for (const { category } of deals) categories[category] = (categories[category] || 0) + 1;
  const totals = {
    pages,
    deals: deals.length,
    caseReferences: owners.size,
    isolatedNonProduction: [...owners.keys()].filter((reference) => Number(reference.slice(5)) >= MIN_BASE).length,
    requestReferences: deals.filter((deal) => deal.requestReference).length,
  };
  let result = findings.length || !deals.length ? 'REVIEW REQUIRED' : 'PASS';
  if (problem || unreadable.length) result = 'BLOCKED';
  return { result, exitCode: EXIT[result], problem, checked: { from: wanted.from, to: wanted.to }, totals, categories, findings, missing, unreadable };
}

function format(report) {
  if (report.refused) return `Bitrix24 Case reference audit: refused (${report.refused}). Nothing was audited.\nRESULT: BLOCKED`;
  const { totals, categories, checked } = report;
  const section = (title, rows) => (rows.length ? ['', `${title} (Deal ID, category, Case reference, reason code):`, ...rows.map((r) => `  ${r.dealId}  ${r.category}  ${r.reference}  ${r.code}`)] : []);
  return [
    'Bitrix24 Case reference audit (read-only), all categories',
    ...(report.problem ? [`SCAN INCOMPLETE (${report.problem}): what follows covers only the Deals read before it stopped.`] : []),
    `Production references checked:        CASE-${checked.from} to CASE-${checked.to}`,
    `Pages read:                           ${totals.pages}`,
    `Deals read:                           ${totals.deals}`,
    `Deals per category:                   ${Object.keys(categories).sort((a, b) => Number(a) - Number(b)).map((id) => `${id}=${categories[id]}`).join(', ') || 'none'}`,
    `Distinct Case references:             ${totals.caseReferences}`,
    `  in non-production blocks:           ${totals.isolatedNonProduction}`,
    `Deals with a REQ- reference:          ${totals.requestReferences}`,
    `Findings:                             ${report.findings.length}`,
    `Deals with no reference:              ${report.missing.length}`,
    `Unreadable reference fields:          ${report.unreadable.length}`,
    ...section('Findings', report.findings),
    ...section('No reference', report.missing),
    ...section('Unreadable', report.unreadable),
    '',
    `RESULT: ${report.result}`,
  ].join('\n');
}

// `fetchImpl` and `gateway` are replaced by tests.
async function run({ argv, env, fetchImpl, gateway }) {
  const wanted = parseArguments(argv);
  if (wanted.problem) return refused(wanted.problem);
  const problem = environmentProblem(env);
  if (problem) return refused(problem);

  const send = readOnlyFetch(env, fetchImpl || ((...args) => fetch(...args)));
  const gate = gateway || (fetchImpl ? null : sharedDispatcher()); // real calls keep the rate limit and circuit breaker
  return summarise(await scan({ send, env, gateway: gate }), wanted);
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  // This script uses no database; nothing loaded by it may hold the application's connection either.
  process.env.DATABASE_URL = 'mysql://blocked:blocked@127.0.0.1:1/audit_uses_no_database';
  let report;
  try {
    report = await run({ argv: process.argv.slice(2), env: process.env });
  } catch {
    report = refused('unexpected_error');
  }
  console.log(format(report));
  process.exitCode = report.exitCode;
}

if (require.main === module) main();

module.exports = { run, format, readOnlyFetch, REFERENCE_FIELDS };
