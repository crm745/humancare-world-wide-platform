// Fail-closed isolation & routing bridge for local fake Bitrix24 and fake Razorpay services.
//
// Why this exists without altering production code:
//   * Production bitrix-deal.api.js#downloadBitrixFile strictly requires `https:` and no `:port` on `urlMachine`.
//   * Production razorpay.api.js hardcodes `https://api.razorpay.com/v1` and refuses any other host.
//   * In an isolated E2E process (never production), this bridge intercepts `globalThis.fetch` AFTER egressGuard:
//       - `https://<portalHost>/fake-bitrix/files/...` -> `http://127.0.0.1:<fakeBitrixPort>/fake-bitrix/files/...`
//       - `https://api.razorpay.com/v1/...`           -> `http://127.0.0.1:<fakeRazorpayPort>/v1/...`
//     Every other request to `api.razorpay.com`, `*.bitrix24.*`, or any unallowed host is NOT rewritten and is
//     blocked by egressGuard at both fetch and socket/TLS/DNS levels.
//   * If a fake server is down, the loopback connection fails with ECONNREFUSED (`not_sent`); there is zero fallback.
const { isDevelopmentDatabase } = require('../../../src/common/safety/development-databases');
const { databaseOfUrl } = require('../../../src/common/safety/synthetic-e2e-marker');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function parseLoopbackHttpUrl(raw, label) {
  let parsed;
  try {
    parsed = new URL(String(raw));
  } catch {
    throw new Error(`${label}_url_invalid`);
  }
  if (parsed.protocol !== 'http:') throw new Error(`${label}_must_be_http_loopback`);
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) throw new Error(`${label}_host_not_loopback`);
  if (!parsed.port) throw new Error(`${label}_port_required`);
  return parsed;
}

function validateFakeProcessConfig(env = process.env) {
  const problems = [];
  if (env.NODE_ENV === 'production') problems.push('production_refused');
  if (env.PAYMENTS_LIVE_MODE === 'true') problems.push('payments_live_mode_refused');
  if (env.BITRIX_PRODUCTION_DATA_ENABLED === 'true') problems.push('production_data_switch_refused');

  const dbName = databaseOfUrl(env.DATABASE_URL || '');
  if (!isDevelopmentDatabase(dbName)) problems.push('database_not_development');

  let fakeBitrixUrl = null;
  let fakeRazorpayUrl = null;
  try { fakeBitrixUrl = parseLoopbackHttpUrl(env.HC_FAKE_BITRIX_URL, 'fake_bitrix'); } catch (e) { problems.push(e.message); }
  try { fakeRazorpayUrl = parseLoopbackHttpUrl(env.HC_FAKE_RAZORPAY_URL, 'fake_razorpay'); } catch (e) { problems.push(e.message); }

  // Validate actual Bitrix webhook endpoint points to our local fake Bitrix
  try {
    const wh = parseLoopbackHttpUrl(env.BITRIX24_WEBHOOK_URL, 'bitrix_webhook');
    const allowed = String(env.BITRIX_ALLOWED_PORTAL_HOST || '').trim().toLowerCase();
    if (!LOOPBACK_HOSTS.has(allowed) || wh.hostname.toLowerCase() !== allowed) {
      problems.push('bitrix_allowed_portal_host_mismatch');
    }
    if (fakeBitrixUrl && wh.origin !== fakeBitrixUrl.origin) {
      problems.push('bitrix_webhook_not_fake_origin');
    }
  } catch (e) {
    problems.push(e.message);
  }

  // Validate Razorpay test-only credentials (never live, webhook secret distinct)
  const keyId = String(env.RAZORPAY_KEY_ID || '');
  const keySecret = String(env.RAZORPAY_KEY_SECRET || '');
  const whSecret = String(env.RAZORPAY_WEBHOOK_SECRET || '');
  if (!/^rzp_test_[A-Za-z0-9]{6,40}$/.test(keyId)) problems.push('razorpay_key_not_test_mode');
  if (keySecret.length < 8) problems.push('razorpay_key_secret_invalid');
  if (whSecret.length < 16 || whSecret === keySecret) problems.push('razorpay_webhook_secret_invalid');

  if (problems.length) {
    const err = new Error(`Fake service isolation validation failed: ${problems.join(', ')}`);
    err.problems = problems;
    throw err;
  }

  return {
    fakeBitrixOrigin: fakeBitrixUrl.origin,
    fakeRazorpayOrigin: fakeRazorpayUrl.origin,
    portalHost: String(env.BITRIX_ALLOWED_PORTAL_HOST).trim().toLowerCase(),
  };
}

function rewriteFakeUrl(rawUrl, { fakeBitrixOrigin, fakeRazorpayOrigin, portalHost }) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return null;
  }
  if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'api.razorpay.com' && parsed.port === '' && parsed.pathname.startsWith('/v1/')) {
    return { target: 'fake_razorpay', url: `${fakeRazorpayOrigin}${parsed.pathname}${parsed.search}` };
  }
  if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === portalHost && parsed.port === '' && parsed.pathname.startsWith('/fake-bitrix/files/')) {
    return { target: 'fake_bitrix', url: `${fakeBitrixOrigin}${parsed.pathname}${parsed.search}` };
  }
  return null;
}

function installFakeServiceBridge({ env = process.env, target = globalThis, onRoute = null } = {}) {
  const config = validateFakeProcessConfig(env);
  const innerFetch = target.fetch;
  if (typeof innerFetch !== 'function') throw new Error('globalThis.fetch is required for fake service bridge');

  const routed = [];
  target.fetch = function bridgedFakeFetch(input, init) {
    const raw = typeof input === 'string' ? input : (input && input.url) || String(input);
    const rewritten = rewriteFakeUrl(raw, config);
    if (!rewritten) {
      return innerFetch.call(target, input, init);
    }
    const entry = { target: rewritten.target, fromHost: new URL(raw).hostname, toOrigin: new URL(rewritten.url).origin, at: new Date().toISOString() };
    routed.push(entry);
    if (typeof onRoute === 'function') onRoute(entry);
    if (typeof input === 'string' || !input || typeof input !== 'object') {
      return innerFetch.call(target, rewritten.url, init);
    }
    const nextInit = {
      method: init && init.method ? init.method : input.method,
      headers: init && init.headers ? init.headers : input.headers,
      body: init && init.body !== undefined ? init.body : input.body,
      redirect: (init && init.redirect) || input.redirect || 'error',
      signal: (init && init.signal) || input.signal,
    };
    return innerFetch.call(target, rewritten.url, nextInit);
  };

  return {
    config,
    routed,
    restore: () => { target.fetch = innerFetch; },
  };
}

async function verifyFakeEndpointsReachable({ fakeBitrixOrigin, fakeRazorpayOrigin, fetchImpl = (...args) => fetch(...args) }) {
  const probe = async (origin, expectedService) => {
    const parsed = parseLoopbackHttpUrl(origin, expectedService);
    let res;
    try {
      res = await fetchImpl(`${parsed.origin}/__fake/health`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(4000) });
    } catch (err) {
      const e = new Error(`${expectedService} is unavailable (${err && (err.code || err.message)})`);
      e.code = 'fake_service_unavailable';
      throw e;
    }
    if (!res.ok) {
      const e = new Error(`${expectedService} health check returned HTTP ${res.status}`);
      e.code = 'fake_service_unavailable';
      throw e;
    }
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true || data.service !== expectedService) {
      const e = new Error(`${expectedService} health check returned unexpected identity`);
      e.code = 'fake_service_identity_invalid';
      throw e;
    }
    return data;
  };
  const [bitrix, razorpay] = await Promise.all([
    probe(fakeBitrixOrigin, 'fake-bitrix'),
    probe(fakeRazorpayOrigin, 'fake-razorpay'),
  ]);
  return { bitrix, razorpay };
}

module.exports = {
  LOOPBACK_HOSTS,
  parseLoopbackHttpUrl,
  validateFakeProcessConfig,
  rewriteFakeUrl,
  installFakeServiceBridge,
  verifyFakeEndpointsReachable,
};
