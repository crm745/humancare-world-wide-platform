// @ts-check
// The Reviews page and the Case page's Cancel / Complete, against the MOCKED API. The mock answers as the server does (modules/bitrix/deal-review.js);
// nothing here reaches a backend, Bitrix or a patient.
const { test, expect } = require('@playwright/test');
const { installMockApi } = require('../helpers/mockApi');

const review = (over = {}) => ({
  type: 'won_review', caseId: 3, caseReference: 'REQ-1809', caseStatus: 'in_progress', requestId: 809, bitrixDealId: '9001', bitrixStageId: 'WON',
  since: '2026-11-20T10:00:00.000Z', settlement: 'paid', actions: ['resume', 'complete', 'cancel_case'], ...over,
});
const listing = (over = {}) => ({
  reviews: [review(), review({ type: 'refund_review', caseId: 4, caseReference: 'REQ-1810', settlement: 'refunded', actions: ['cancel_case'] })],
  quarantinedEvents: [{ inboxEventId: 12, caseId: 3, code: 'quarantine:unknown_stage', bitrixStageId: 'UC_X', occurredAt: '2026-11-20T10:00:00.000Z' }],
  paymentsDuringReview: [{ caseId: 3, review: 'lost_review', paymentId: 5, invoiceId: 2, occurredAt: '2026-11-20T10:00:00.000Z' }],
  waitingEvents: { events: 2, deals: 1, oldestReceivedAt: null },
  ...over,
});

const caseRow = (over = {}) => ({
  id: 3, serviceRequestId: 809, corporateId: null, referenceNumber: 'REQ-1809', patientName: 'Maria Fernandez', patientAge: 61, patientGender: 'female', patientContact: '+971500000000',
  serviceType: 'Commercial Airlines', origin: 'Mumbai', destination: 'Dubai', country: 'AE', urgency: 'urgent', careLevel: null, description: null,
  status: 'in_progress', createdAt: '2026-11-02T09:00:00.000Z', updatedAt: '2026-11-02T09:00:00.000Z', corporate: null,
  stageEvents: [], documents: [], serviceRequest: { id: 809, userId: 9, referenceNumber: 'REQ-1809' }, ...over,
});
const requestFor = (serviceKey) => ({
  809: {
    id: 809, userId: 9, referenceNumber: 'REQ-1809', serviceKey, serviceType: 'Commercial Airlines', patientName: 'Maria Fernandez', createdAt: '2026-11-01T09:00:00.000Z',
    reviewStatus: null, user: { id: 9, name: 'Maria', email: 'm@example.com', mobile: '+971' }, requestDocuments: [], requestEvents: [], case: { id: 3, referenceNumber: 'REQ-1809', status: 'in_progress' },
    documentSummary: { current: 0, awaitingScan: 0, scanErrors: 0, infected: 0, awaitingReview: 0, approved: 0, rejected: 0 },
  },
});

const openReviews = async (page, context, initial = {}, data = listing()) => {
  const api = await installMockApi(context, { authed: true, ...initial, override: { 'GET /admin/deal-reviews': { status: 200, body: data }, 'GET /admin/invoices/awaiting': { status: 200, body: { quotations: [] } }, ...initial.override } });
  await page.goto('/reviews');
  await expect(page.getByRole('heading', { level: 1, name: 'Reviews' })).toBeVisible();
  return api;
};
const openCase = async (page, context, { record = caseRow(), serviceKey = 'commercialair_stretcher', override = {}, role = 'superadmin' } = {}) => {
  // Like the server, a Commercial Stretcher / Wheelchair patient Case carries its source fields; its request is then not asked for.
  const commercial = record.serviceRequest && /^commercialair_(stretcher|wheelchair)$/.test(serviceKey);
  const served = commercial ? { ...record, commercialSource: { serviceKey, equipOxygen: null, equipOxygenLpm: null } } : record;
  const api = await installMockApi(context, { authed: true, role, caseDetails: { 3: served }, details: requestFor(serviceKey), override });
  await page.goto('/cases/3');
  await expect(page.getByRole('heading', { level: 1, name: record.referenceNumber })).toBeVisible();
  return api;
};
const dialog = (page) => page.getByRole('dialog');
const sent = (api, method, path) => api.calls.filter((c) => c.method === method && c.path === path);

test.describe('Reviews page', () => {
  test('a Superadmin sees the reviews; a refund review offers no resume or complete', async ({ page, context }) => {
    await openReviews(page, context);
    await expect(page.getByRole('button', { name: 'Resume REQ-1809' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Complete REQ-1809' })).toBeVisible();
    await expect(page.getByRole('button', { name: /REQ-1810/ })).toHaveCount(0);
    await expect(page.getByText('stays under review')).toBeVisible();
    await expect(page.getByText('2 Bitrix24 event(s) for 1 Deal(s)')).toBeVisible();
  });

  test('resolving needs a reason and sends exactly the action and reason code', async ({ page, context }) => {
    const api = await openReviews(page, context, { override: { 'POST /admin/cases/3/deal-review/resolve': { status: 200, body: { caseId: 3, resolved: true, action: 'complete' } } } });
    await page.getByRole('button', { name: 'Complete REQ-1809' }).click();
    const confirm = dialog(page).getByRole('button', { name: 'Complete Case' });
    await expect(confirm).toBeDisabled();
    await dialog(page).getByLabel('Reason').selectOption('payment_verified');
    await confirm.click();
    await expect(page.getByText('The Case was completed.')).toBeVisible();
    const calls = sent(api, 'POST', '/admin/cases/3/deal-review/resolve');
    expect(calls.map((c) => [c.body, c.csrf])).toEqual([[{ action: 'complete', reasonCode: 'payment_verified' }, '1']]);
  });

  test('a refusal is shown and the list is loaded again', async ({ page, context }) => {
    const api = await openReviews(page, context, { override: { 'POST /admin/cases/3/deal-review/resolve': { status: 409, body: { error: 'This Case has a refund that is not reconciled: its review stays open.', code: 'refund_unresolved' } } } });
    await page.getByRole('button', { name: 'Resume REQ-1809' }).click();
    await dialog(page).getByLabel('Reason').selectOption('customer_continuing');
    await dialog(page).getByRole('button', { name: 'Resume Case' }).click();
    await expect(page.getByText('its review stays open')).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    await expect.poll(() => sent(api, 'GET', '/admin/deal-reviews').length).toBeGreaterThan(1);
  });

  test('a Superadmin dismisses a quarantined event', async ({ page, context }) => {
    const api = await openReviews(page, context, { override: { 'POST /admin/deal-reviews/quarantined/12/dismiss': { status: 200, body: { inboxEventId: 12, dismissed: true } } } });
    await page.getByRole('tab', { name: /Quarantined events/ }).click();
    await page.getByRole('button', { name: 'Dismiss event 12' }).click();
    await dialog(page).getByLabel('Reason').selectOption('reviewed_no_action');
    await dialog(page).getByRole('button', { name: 'Dismiss event' }).click();
    await expect(page.getByText('The event was dismissed.')).toBeVisible();
    expect(sent(api, 'POST', '/admin/deal-reviews/quarantined/12/dismiss').map((c) => c.body)).toEqual([{ reasonCode: 'reviewed_no_action' }]);
  });

  test('an Admin can look but not resolve or dismiss', async ({ page, context }) => {
    await openReviews(page, context, { role: 'admin' });
    await expect(page.getByRole('link', { name: 'REQ-1809' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Resume|Complete/ })).toHaveCount(0);
    await expect(page.getByText('Only a Superadmin can resolve this review.')).toBeVisible();
    await page.getByRole('tab', { name: /Quarantined events/ }).click();
    await expect(page.getByRole('button', { name: /Dismiss/ })).toHaveCount(0);
  });

  test('shows payments received during a review, and an empty list', async ({ page, context }) => {
    await openReviews(page, context, {}, listing({ reviews: [], waitingEvents: { events: 0, deals: 0 } }));
    await expect(page.getByText('No Case needs a decision')).toBeVisible();
    await page.getByRole('tab', { name: /Payments during review/ }).click();
    await expect(page.getByRole('cell', { name: 'Deal lost' })).toBeVisible();
  });
});

test.describe('Cancel and Complete on the Case page', () => {
  const PATCH = 'PATCH /admin/cases/3/stage';

  for (const serviceKey of ['commercialair_stretcher', 'commercialair_wheelchair', 'commercialair']) {
    test(`offered for ${serviceKey}`, async ({ page, context }) => {
      const api = await openCase(page, context, { serviceKey });
      await expect(page.getByRole('button', { name: 'Mark completed' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Cancel Case' })).toBeVisible();
      if (/_(stretcher|wheelchair)$/.test(serviceKey)) expect(api.calls.filter((c) => c.path.startsWith('/admin/requests'))).toEqual([]);
    });
  }

  test('not offered for Private Charter', async ({ page, context }) => {
    await openCase(page, context, { serviceKey: 'privatecharter' });
    await expect(page.getByRole('link', { name: 'REQ-1809' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Mark completed|Cancel Case/ })).toHaveCount(0);
  });

  test('not offered for another service, a closed Case or a corporate Case', async ({ page, context }) => {
    await openCase(page, context, { serviceKey: 'ground' });
    await expect(page.getByRole('link', { name: 'REQ-1809' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Mark completed|Cancel Case/ })).toHaveCount(0);
    await openCase(page, context, { record: caseRow({ status: 'completed' }) });
    await expect(page.getByRole('button', { name: /Mark completed|Cancel Case/ })).toHaveCount(0);
    await openCase(page, context, { record: caseRow({ serviceRequestId: null, serviceRequest: null, corporateId: 2 }) });
    await expect(page.getByRole('button', { name: /Mark completed|Cancel Case/ })).toHaveCount(0);
  });

  test('cancel asks first, then sends only the stage', async ({ page, context }) => {
    const api = await openCase(page, context, { override: { [PATCH]: { status: 200, body: { case: caseRow({ status: 'cancelled' }) } } } });
    await page.getByRole('button', { name: 'Cancel Case' }).click();
    expect(sent(api, 'PATCH', '/admin/cases/3/stage')).toEqual([]);
    await expect(dialog(page)).toContainText('No refund is made');
    await dialog(page).getByRole('button', { name: 'Cancel Case' }).click();
    await expect(page.getByText('The Case was cancelled.')).toBeVisible();
    expect(sent(api, 'PATCH', '/admin/cases/3/stage').map((c) => [c.body, c.csrf])).toEqual([[{ stage: 'cancelled' }, '1']]);
  });

  test('the server refusing an unpaid completion is shown in the dialog', async ({ page, context }) => {
    await openCase(page, context, { override: { [PATCH]: { status: 409, body: { error: 'The Case is not fully settled (unpaid).', code: 'payment_not_settled' } } } });
    await page.getByRole('button', { name: 'Mark completed' }).click();
    await dialog(page).getByRole('button', { name: 'Mark completed' }).click();
    await expect(dialog(page)).toContainText('not fully settled (unpaid). Check the Reviews page.');
  });

  test('an Admin is told that a Case under review needs a Superadmin', async ({ page, context }) => {
    await openCase(page, context, { role: 'admin', override: { [PATCH]: { status: 403, body: { error: 'Superadmin access required', code: 'superadmin_required' } } } });
    await page.getByRole('button', { name: 'Cancel Case' }).click();
    await dialog(page).getByRole('button', { name: 'Cancel Case' }).click();
    await expect(dialog(page)).toContainText('only a Superadmin');
  });

  test('a Case that changed meanwhile is left alone', async ({ page, context }) => {
    const api = await openCase(page, context, {});
    await page.getByRole('button', { name: 'Cancel Case' }).click();
    api.caseDetails[3] = caseRow({ status: 'completed' });
    await dialog(page).getByRole('button', { name: 'Cancel Case' }).click();
    await expect(page.getByText('Nothing was changed: the Case is now Completed.')).toBeVisible();
    expect(sent(api, 'PATCH', '/admin/cases/3/stage')).toEqual([]);
  });
});

test.describe('Awaiting invoices', () => {
  const LIST = 'GET /admin/invoices/awaiting';
  const RETRY = 'POST /admin/quotations/21/invoice';
  const rows = [
    { id: 21, caseId: 3, caseReference: 'REQ-1809', versionNumber: 2, acceptedAt: '2026-11-20T10:00:00.000Z' },
    { id: 22, caseId: 4, caseReference: null, versionNumber: 1, acceptedAt: null },
  ];
  const first = 'Retry invoice for REQ-1809 version 2';
  const second = 'Retry invoice for Case 4 version 1';
  const open = async (page, context, initial = {}, override = {}) => {
    const api = await openReviews(page, context, { ...initial, override: { [LIST]: { status: 200, body: { quotations: rows } }, ...override } });
    await page.getByRole('tab', { name: /Awaiting invoices/ }).click();
    return api;
  };
  const retries = (api) => sent(api, 'POST', '/admin/quotations/21/invoice');

  test('names each Case, and any Admin may retry', async ({ page, context }) => {
    await open(page, context, { role: 'admin' });
    await expect(page.getByRole('tab', { name: /Awaiting invoices/ })).toContainText('2');
    await expect(page.getByRole('link', { name: 'REQ-1809' })).toHaveAttribute('href', '/cases/3');
    await expect(page.getByRole('cell', { name: 'Version 2', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Case 4' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Not created yet' })).toHaveCount(2);
    await expect(page.getByRole('button', { name: first })).toBeEnabled();
  });

  test('a successful retry names the invoice and reloads the list', async ({ page, context }) => {
    let created = false;
    const api = await open(page, context, {}, {
      [LIST]: () => ({ status: 200, body: { quotations: created ? [rows[1]] : rows } }),
      [RETRY]: () => { created = true; return { status: 201, body: { created: true, invoice: { id: 5, invoiceNumber: 'INV-REQ-1809-V2' } } }; },
    });
    await page.getByRole('button', { name: first }).click();
    await expect(page.getByText('Invoice INV-REQ-1809-V2 was created for REQ-1809.')).toBeVisible();
    await expect(page.getByRole('button', { name: first })).toHaveCount(0);
    expect(retries(api).map((c) => c.csrf)).toEqual(['1']);
  });

  test('while one retry runs, every Retry button is disabled and nothing is sent twice', async ({ page, context }) => {
    const api = await open(page, context);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    // answered later than the other mocks: registered last, so it is tried first
    await context.route('**/admin/quotations/21/invoice', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await gate;
      return route.fallback();
    });
    api.override[RETRY] = { status: 200, body: { created: false, invoice: { id: 5, invoiceNumber: 'INV-REQ-1809-V2' } } };
    await page.getByRole('button', { name: first }).dblclick();
    await expect(page.getByRole('button', { name: first })).toBeDisabled();
    await expect(page.getByRole('button', { name: second })).toBeDisabled();
    release();
    await expect(page.getByText('already existed')).toBeVisible();
    expect(retries(api)).toHaveLength(1);
    await expect(page.getByRole('button', { name: second })).toBeEnabled();
  });

  test('a refusal and an unknown result are shown, and the row stays', async ({ page, context }) => {
    const api = await open(page, context, {}, { [RETRY]: { status: 409, body: { error: 'This request is closed.', code: 'case_closed' } } });
    await page.getByRole('button', { name: first }).click();
    await expect(page.getByText('REQ-1809: This request is closed.')).toBeVisible();
    await expect(page.getByRole('button', { name: first })).toBeEnabled();
    api.override[RETRY] = { status: 500, body: { error: 'Internal server error' } };
    await page.getByRole('button', { name: first }).click();
    await expect(page.getByText('the result is not known')).toBeVisible();
    expect(retries(api)).toHaveLength(2);
  });

  test('shows loading, a failed load and an empty list', async ({ page, context }) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const api = await openReviews(page, context, { override: { [LIST]: { status: 500, body: { error: 'Internal server error' } } } });
    await page.getByRole('tab', { name: /Awaiting invoices/ }).click();
    await expect(page.getByText('Internal server error')).toBeVisible();
    await context.route('**/admin/invoices/awaiting*', async (route) => { await gate; return route.fallback(); });
    api.override[LIST] = { status: 200, body: { quotations: [] } };
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByRole('status', { name: 'Loading' })).toBeVisible();
    release();
    await expect(page.getByText('No quotation is waiting for an invoice')).toBeVisible();
  });
});

test.describe('Awaiting invoices: Commercial Airlines only', () => {
  test('the list is always asked for Commercial Airlines', async ({ page, context }) => {
    const asked = [];
    page.on('request', (request) => { if (request.method() === 'GET' && request.url().includes('/admin/invoices/awaiting')) asked.push(new URL(request.url()).search); });
    await installMockApi(context, { authed: true, override: { 'GET /admin/deal-reviews': { status: 200, body: { reviews: [], quarantinedEvents: [], paymentsDuringReview: [], waitingEvents: null } }, 'GET /admin/invoices/awaiting': { status: 200, body: { quotations: [] } } } });
    await page.goto('/reviews');
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    expect([...new Set(asked)]).toEqual(['?service=commercial']);
  });
});
