// Which explicitly selected requests may be used for ONE live production end-to-end test of a Commercial Stretcher request with an ordinary fictional
// patient name, while BITRIX_PRODUCTION_DATA_ENABLED stays off. This module only answers the question; it changes nothing by itself.
//
//   BITRIX_COMMERCIAL_LIVE_E2E_TARGETS   1 to 3 comma-separated <requestId>:<ownerUserId> pairs, without spaces
//   BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES   ISO 8601 UTC time, YYYY-MM-DDTHH:MM:SSZ (milliseconds optional), in the future and at most 72 hours ahead
//
// It fails CLOSED: any problem with the environment, the expiry or ANY entry of the list means there is no target at all. Nothing is trimmed or repaired,
// and nothing is logged. Pure: no database, no network.
const { DEVELOPMENT_DATABASES } = require('./development-databases');

const TARGETS_VARIABLE = 'BITRIX_COMMERCIAL_LIVE_E2E_TARGETS';
const EXPIRES_VARIABLE = 'BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES';
const MAX_TARGETS = 3;
const MAX_WINDOW_MS = 72 * 60 * 60 * 1000;
const SERVICE_KEY = 'commercialair_stretcher';
const NON_PRODUCTION_DATABASES = new Set([...DEVELOPMENT_DATABASES, 'humancare_test']);
const REFUSED_NAME_PREFIXES = ['E2E-TEST', 'ZZ-SYNTHETIC']; // those records keep their own rules
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const PAIR = /^([1-9]\d*):([1-9]\d*)$/;
const DATABASE_NAME = /^[A-Za-z0-9_$-]+$/;

// True only for a mysql URL that names one database which is not a development or test one. A URL that cannot be read is NOT production.
function namesProductionDatabase(databaseUrl) {
  if (typeof databaseUrl !== 'string') return false;
  const url = new URL(databaseUrl);
  if (url.protocol !== 'mysql:' || !url.hostname) return false;
  const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  return DATABASE_NAME.test(name) && !NON_PRODUCTION_DATABASES.has(name.toLowerCase());
}

function expiryIsOpen(value, now) {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) return false;
  const expires = Date.parse(value);
  // A date that does not exist (30 February, hour 24) is refused, not rolled over to another one.
  if (Number.isNaN(expires) || new Date(expires).toISOString().slice(0, 19) !== value.slice(0, 19)) return false;
  return expires > now && expires - now <= MAX_WINDOW_MS;
}

function parsePairs(value) {
  if (typeof value !== 'string' || value === '') return [];
  const entries = value.split(',');
  if (entries.length > MAX_TARGETS || new Set(entries).size !== entries.length) return [];
  const pairs = [];
  for (const entry of entries) {
    const match = PAIR.exec(entry);
    if (!match) return [];
    const requestId = Number(match[1]);
    const userId = Number(match[2]);
    if (!Number.isSafeInteger(requestId) || !Number.isSafeInteger(userId)) return [];
    pairs.push({ requestId, userId });
  }
  return pairs;
}

// -> [{ requestId, userId }], empty unless every condition holds.
function liveTargets(env = process.env, now = Date.now()) {
  try {
    if (!Number.isFinite(now)) return [];
    if (env.NODE_ENV !== 'production' || env.BITRIX_PRODUCTION_DATA_ENABLED === 'true') return [];
    if (!namesProductionDatabase(env.DATABASE_URL)) return [];
    if (!expiryIsOpen(env[EXPIRES_VARIABLE], now)) return [];
    return parsePairs(env[TARGETS_VARIABLE]);
  } catch {
    return [];
  }
}

// Is this STORED request (id, userId, serviceKey, patientName) one of the selected targets? Both ids must match the same pair.
function isLiveTarget(request, env = process.env, now = Date.now()) {
  try {
    if (!request || request.serviceKey !== SERVICE_KEY) return false;
    if (typeof request.patientName !== 'string') return false;
    const name = request.patientName.trim().toUpperCase();
    if (!name || REFUSED_NAME_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
    return liveTargets(env, now).some((target) => target.requestId === request.id && target.userId === request.userId);
  } catch {
    return false;
  }
}

module.exports = { liveTargets, isLiveTarget };
