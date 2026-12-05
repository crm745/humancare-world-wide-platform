/* global describe, test, expect, beforeEach, afterEach, jest */
// POST /admin/refresh on a production server whose Admin origin settings (ADMIN_WEBAUTHN_*) are missing or invalid: it answered an
// unexplained 500, because the origin guard fails closed before anything else runs. It must stay closed, but say why in the log and at
// start-up (variable names only). With the settings in place every protection answers as designed and a refresh rotates the cookie.
// The database is a fake: no network, no database.
jest.mock('../../src/db/prisma', () => {
  const prisma = {
    adminRefreshToken: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    adminSession: { findUnique: jest.fn(), updateMany: jest.fn() },
    adminUser: { findUnique: jest.fn() },
    securityEvent: { create: jest.fn() },
  };
  prisma.$transaction = jest.fn(async (work) => work(prisma));
  return { prisma };
});
jest.mock('../../src/middleware/upload.middleware', () => {
  const pass = () => (req, res, next) => next();
  return { UPLOAD_DIR: require('os').tmpdir(), upload: { single: pass, array: pass, fields: pass, any: pass, none: pass }, uploadPatient: { single: pass, array: pass, fields: pass, any: pass, none: pass } };
});
jest.mock('../../src/integrations/clamav/clamav', () => ({}));

const request = require('supertest');

const ORIGIN = 'https://admin.example.com';
const KEYS = ['NODE_ENV', 'JWT_ACCESS_SECRET', 'CORS_ALLOWED_ORIGINS', 'ADMIN_WEBAUTHN_RP_ID', 'ADMIN_WEBAUTHN_ORIGIN', 'ADMIN_WEBAUTHN_RP_NAME', 'ADMIN_PORTAL_URL', 'CORPORATE_PORTAL_URL', 'TRUST_PROXY'];
const CONFIGURED = { ADMIN_WEBAUTHN_RP_ID: 'admin.example.com', ADMIN_WEBAUTHN_ORIGIN: ORIGIN, ADMIN_WEBAUTHN_RP_NAME: 'Test Admin', ADMIN_PORTAL_URL: ORIGIN };
const TOKEN = 'A'.repeat(43);

let saved;
let logged;
let app;
let prisma;

// A production-like server: CORS already allows the portal (as deployed), the Admin settings are whatever the test gives.
function boot(settings = {}) {
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'production', JWT_ACCESS_SECRET: 'unit-test-only-secret', CORS_ALLOWED_ORIGINS: ORIGIN, TRUST_PROXY: '1' }, settings);
  jest.isolateModules(() => {
    ({ app } = require('../../src/app'));
    ({ prisma } = require('../../src/db/prisma'));
  });
}

const refresh = ({ origin = ORIGIN, csrf = '1', cookie } = {}) => {
  const call = request(app).post('/admin/refresh');
  if (origin) call.set('Origin', origin);
  if (csrf) call.set('X-HC-Admin', csrf);
  if (cookie) call.set('Cookie', cookie);
  return call;
};
const everyLogLine = () => logged.join('\n');

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  jest.clearAllMocks();
  logged = [];
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation((...args) => logged.push(args.map(String).join(' ')));
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  jest.restoreAllMocks();
});

describe('the production failure: Admin origin settings missing while CORS works', () => {
  test.each([
    ['none of them', {}],
    ['no RP ID', { ...CONFIGURED, ADMIN_WEBAUTHN_RP_ID: '' }],
    ['no RP name', { ...CONFIGURED, ADMIN_WEBAUTHN_RP_NAME: '' }],
    ['a trailing slash on the origin', { ...CONFIGURED, ADMIN_WEBAUTHN_ORIGIN: `${ORIGIN}/` }],
    ['an RP ID of another domain', { ...CONFIGURED, ADMIN_WEBAUTHN_RP_ID: 'other.test' }],
  ])('%s: refresh is 500 (closed), the database is never reached, and the log says why', async (_name, settings) => {
    boot(settings);
    const response = await refresh({ cookie: `hc_admin_refresh=${TOKEN}` });
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'Internal server error' });
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(prisma.adminRefreshToken.findUnique).not.toHaveBeenCalled();
    expect(everyLogLine()).toContain('"code":"admin_origin_not_configured"');
    expect(everyLogLine()).not.toContain(TOKEN);
  });

  test('start-up can name the settings that are wrong, and never their values', () => {
    const { adminSignInConfigProblems } = require('../../src/modules/admin/auth/admin-origin.middleware');
    const problems = adminSignInConfigProblems({ NODE_ENV: 'production', ADMIN_WEBAUTHN_ORIGIN: 'http://localhost:5173' });
    expect(problems.join(' ')).toMatch(/ADMIN_WEBAUTHN_RP_ID is required/);
    expect(problems.join(' ')).toMatch(/ADMIN_WEBAUTHN_RP_NAME is required/);
    expect(problems.join(' ')).toMatch(/ADMIN_WEBAUTHN_ORIGIN must be an https/);
    expect(problems.join(' ')).toMatch(/ADMIN_PORTAL_URL is required/);
    expect(problems.join(' ')).toMatch(/JWT_ACCESS_SECRET is required/);
    expect(problems.join(' ')).not.toContain('localhost:5173');
    expect(adminSignInConfigProblems({ NODE_ENV: 'production', JWT_ACCESS_SECRET: 'x', ...CONFIGURED })).toEqual([]);
  });
});

describe('with the settings in place every protection answers as designed', () => {
  beforeEach(() => boot(CONFIGURED));

  test('no Origin or a foreign one: 403; no CSRF header: 403; none of them reaches the database', async () => {
    for (const [options, code] of [[{ origin: null }, 'origin_not_allowed'], [{ origin: 'https://evil.example.net' }, 'origin_not_allowed'], [{ csrf: null }, 'csrf_required']]) {
      const response = await refresh({ cookie: `hc_admin_refresh=${TOKEN}`, ...options });
      expect([response.status, response.body.code]).toEqual([403, code]);
    }
    expect(prisma.adminRefreshToken.findUnique).not.toHaveBeenCalled();
  });

  test('no cookie: 401 invalid_session (not 500) and the cookies are cleared', async () => {
    const response = await refresh();
    expect([response.status, response.body.code]).toEqual([401, 'invalid_session']);
    expect(response.headers['set-cookie'].join('\n')).toMatch(/hc_admin_refresh=;/);
    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  test('an unknown token: 401', async () => {
    prisma.adminRefreshToken.findUnique.mockResolvedValue(null);
    expect((await refresh({ cookie: `hc_admin_refresh=${TOKEN}` })).status).toBe(401);
  });

  const liveSession = (token) => {
    const later = new Date(Date.now() + 3600 * 1000);
    const session = { id: 3, adminId: 1, revokedAt: null, absoluteExpiresAt: later, idleExpiresAt: later };
    prisma.adminRefreshToken.findUnique.mockImplementation(async () => ({ id: 9, sessionId: 3, usedAt: null, revokedAt: null, expiresAt: later, ...token }));
    prisma.adminSession.findUnique.mockResolvedValue(session);
    prisma.adminSession.updateMany.mockResolvedValue({ count: 1 });
    prisma.adminUser.findUnique.mockResolvedValue({ id: 1, status: 'active', role: 'superadmin' });
    prisma.adminRefreshToken.create.mockResolvedValue({ id: 10 });
    prisma.adminRefreshToken.updateMany.mockResolvedValue({ count: 1 });
  };

  test('a valid cookie rotates: new HttpOnly, Secure, SameSite=Strict cookies on their paths, and no token in the body', async () => {
    liveSession();
    const response = await refresh({ cookie: `hc_admin_refresh=${TOKEN}` });
    expect(response.status).toBe(200);
    const cookies = response.headers['set-cookie'];
    const next = cookies.find((c) => c.startsWith('hc_admin_refresh='));
    const access = cookies.find((c) => c.startsWith('hc_admin_token='));
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/admin/refresh']) expect(next).toContain(attribute);
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/admin;']) expect(access).toContain(attribute);
    expect(next).not.toContain(TOKEN);
    expect(next).not.toContain('Domain=');
    expect(JSON.stringify(response.body)).not.toMatch(/eyJ|hc_admin/);
    expect(prisma.adminRefreshToken.updateMany).toHaveBeenCalledWith({ where: { id: 9, usedAt: null, revokedAt: null }, data: { usedAt: expect.any(Date), replacedById: 10 } });
  });

  test('a token used again after the grace period still revokes the session', async () => {
    liveSession({ usedAt: new Date(Date.now() - 60 * 1000) });
    const response = await refresh({ cookie: `hc_admin_refresh=${TOKEN}` });
    expect(response.status).toBe(401);
    expect(prisma.adminSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ revokedReason: 'refresh_reuse' }) }));
    expect(prisma.adminRefreshToken.create).not.toHaveBeenCalled();
  });
});
