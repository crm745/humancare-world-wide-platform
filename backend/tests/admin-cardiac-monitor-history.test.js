// Cardiac Monitor (equipCardiacMonitor) is a retired form item. The column and the values of older requests are kept, and:
//   - admin request details (GET /admin/requests/:id) return the stored value, so staff can still see what an older request recorded;
//   - every other response (the patient's request, the patient's list, the admin list) leaves it out, because src/db/prisma.js omits it globally;
//   - no new request can set it: a submission that still sends it is accepted but the value is never stored.
// Needs the dedicated test database (backend/.env.test), like the other suites that call the API.
jest.mock('../src/modules/auth/otp-delivery.service', () => ({
  deliverOtp: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/modules/bitrix/bitrix.service', () => ({
  createLead: jest.fn().mockResolvedValue(12345),
  sendMedicalReportToBitrix: jest.fn().mockResolvedValue(true),
}));

const request = require('supertest');
const { app } = require('../src/app');
const { prisma } = require('../src/db/prisma');
const { createPatient, createAdminAndLogin } = require('./helpers');

let admin;
beforeAll(async () => {
  admin = await createAdminAndLogin();
});
afterAll(async () => {
  await prisma.$disconnect();
});

const auth = (token) => ({ Authorization: `Bearer ${token}` });
const stored = (id) => prisma.serviceRequest.findUnique({ where: { id }, omit: { equipCardiacMonitor: false } });

// An older request, as it was saved while Cardiac Monitor was still offered. It is in the review workflow, so the admin endpoints can see it.
async function historicalRequest(equipCardiacMonitor) {
  const { token, user } = await createPatient();
  const row = await prisma.serviceRequest.create({
    data: {
      userId: user.id, serviceType: 'Ground Ambulance (GA)', serviceKey: 'ground', patientName: 'Old Patient', patientAge: 70, patientGender: 'Male',
      origin: 'Pune', destination: 'Mumbai', careLevel: 'ICU / Critical', mobility: 'bedridden', equipOxygen: true, equipCardiacMonitor,
      urgency: 'urgent_24h', referenceNumber: `TEST-CARDIAC-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, status: 'submitted', reviewStatus: 'in_review',
    },
  });
  return { token, row };
}

describe('historical Cardiac Monitor value', () => {
  it.each([[true], [false]])('admin request details return the stored value (%s)', async (value) => {
    const { row } = await historicalRequest(value);
    const res = await request(app).get(`/admin/requests/${row.id}`).set(auth(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.request).toHaveProperty('equipCardiacMonitor', value);
    expect(res.body.request).toMatchObject({ id: row.id, equipOxygen: true });
  });

  it('a request that never had a value reads as null in admin details', async () => {
    const { row } = await historicalRequest(null);
    const res = await request(app).get(`/admin/requests/${row.id}`).set(auth(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.request.equipCardiacMonitor).toBeNull();
  });

  it("the patient's own request response omits it, though the value is stored", async () => {
    const { token, row } = await historicalRequest(true);
    const one = await request(app).get(`/requests/me/${row.id}`).set(auth(token));
    expect(one.status).toBe(200);
    expect(one.body.request).not.toHaveProperty('equipCardiacMonitor');
    const list = await request(app).get('/requests/me').set(auth(token));
    expect(list.status).toBe(200);
    const listed = list.body.requests.find((r) => r.id === row.id);
    expect(listed).toBeDefined();
    expect(listed).not.toHaveProperty('equipCardiacMonitor');
    expect(await stored(row.id)).toMatchObject({ equipCardiacMonitor: true });
  });

  it('the admin list omits it', async () => {
    const { row } = await historicalRequest(true);
    const res = await request(app).get('/admin/requests').set(auth(admin.token));
    expect(res.status).toBe(200);
    const listed = res.body.requests.find((r) => r.id === row.id);
    expect(listed).toBeDefined();
    for (const r of res.body.requests) expect(r).not.toHaveProperty('equipCardiacMonitor');
  });

  it('a plain query still omits it (the global omission is unchanged)', async () => {
    const { row } = await historicalRequest(true);
    expect(await prisma.serviceRequest.findUnique({ where: { id: row.id } })).not.toHaveProperty('equipCardiacMonitor');
  });
});

describe('new submissions cannot use Cardiac Monitor', () => {
  it.each([[true], [false]])('a submission that sends %s is accepted, and nothing is stored or returned', async (value) => {
    const { token } = await createPatient();
    const res = await request(app).post('/requests').set(auth(token)).send({
      serviceType: 'Ground Ambulance', serviceKey: 'ground', patientName: 'Asha Nair', patientAge: 61, patientGender: 'Female',
      origin: 'Pune, India', destination: 'Mumbai, India', patientContact: '+91 98765 43210',
      preferredDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      description: 'Post-surgical patient, needs ICU transfer.', urgency: 'urgent_24h', equipCardiacMonitor: value,
    });
    expect(res.status).toBe(201);
    expect(res.body.request).not.toHaveProperty('equipCardiacMonitor');
    expect(await stored(res.body.request.id)).toMatchObject({ equipCardiacMonitor: null });
  });
});
