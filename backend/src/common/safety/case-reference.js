// The numbering of a NEW Case reference, CASE-<digits>. Development and production share one Bitrix24 portal, so they must never hand out the same reference:
//   production      CASE-<1000 + case id>, as always. A non-production base must not be configured there.
//   everywhere else CASE-<base + case id>, the base set explicitly in NON_PRODUCTION_CASE_REFERENCE_BASE. There is no fallback to the production numbers.
// "Production" is the existing rule (test-data-marker.js: NODE_ENV, the production-data switch and a database that is not a development / test one),
// further narrowed so that a database NAMED as development, test or staging never numbers like production.
//
// Each base is a block of its own: a multiple of 100,000,000, from 1,000,000,000, and the Case id stays below the block size. Two different bases can
// therefore never give the same reference, none reaches the production numbers, and the result always has the 10 digits the reference checks accept.
// Existing references are never touched. REQ- references (and the Cases that copy them) are not made here. Pure: no database, no network.
const { isProductionDataEnvironment } = require('./test-data-marker');

const BASE_VARIABLE = 'NON_PRODUCTION_CASE_REFERENCE_BASE';
const PRODUCTION_BASE = 1000;
const BLOCK_SIZE = 100_000_000;
const MIN_BASE = 1_000_000_000;
const MAX_BASE = 9_900_000_000;
const PRODUCTION_DATABASE = 'humancare_production';
const NON_PRODUCTION_NAME = /(^|[_-])(dev|devdb|development|test|tests|testing|stage|staging|qa|e2e)\d*($|[_-])/;

function databaseName(env) {
  try { return decodeURIComponent(new URL(String(env.DATABASE_URL)).pathname.replace(/^\//, '')).toLowerCase() || null; } catch { return null; }
}

// -> { production, base } | { problem: <code> }
function caseNumbering(env = process.env) {
  const database = databaseName(env);
  if (!database) return { problem: 'case_reference_database_unknown' };
  const configured = String(env[BASE_VARIABLE] ?? '');
  const isSet = configured.trim() !== '';

  if (isProductionDataEnvironment(env) && !NON_PRODUCTION_NAME.test(database)) {
    return isSet ? { problem: 'case_reference_base_forbidden_in_production' } : { production: true, base: PRODUCTION_BASE };
  }
  // The production database without the full production configuration gets neither numbering.
  if (database === PRODUCTION_DATABASE) return { problem: 'case_reference_production_misconfigured' };

  if (!isSet) return { problem: 'case_reference_base_missing' };
  const base = /^[1-9]\d{9}$/.test(configured) ? Number(configured) : NaN;
  if (!(base >= MIN_BASE && base <= MAX_BASE && base % BLOCK_SIZE === 0)) return { problem: 'case_reference_base_invalid' };
  return { production: false, base };
}

const refusal = (code) => Object.assign(new Error(`Case creation is unavailable: the Case reference numbering is not configured (${code}).`), {
  statusCode: 503, code, publicCode: code,
});

// Call BEFORE the Case row is written, so a refusal leaves nothing behind.
function requireCaseNumbering(env = process.env) {
  const numbering = caseNumbering(env);
  if (numbering.problem) throw refusal(numbering.problem);
  return numbering;
}

function caseReference(numbering, caseId) {
  if (!Number.isSafeInteger(caseId) || caseId < 1 || (!numbering.production && caseId >= BLOCK_SIZE)) throw refusal('case_reference_out_of_range');
  return `CASE-${numbering.base + caseId}`;
}

module.exports = { NON_PRODUCTION_NAME, BASE_VARIABLE, BLOCK_SIZE, MIN_BASE, MAX_BASE, caseNumbering, requireCaseNumbering, caseReference };
