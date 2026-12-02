// The logic of scripts/seed-dev-payable-invoice.js: ONE synthetic Private Charter request that is payable online, for a Razorpay TEST MODE payment test in the local
// development database `humancare_worldwide_dev`. Pure and testable: every collaborator is injected, nothing here reads a file or the environment at import.
//
// WHAT IT WRITES (only with --execute; ONE transaction; seven INSERTs, never an UPDATE or a DELETE, nothing existing is touched):
//   admin_users            a synthetic, DISABLED admin with no password: it can never sign in. It exists only because a published quotation must name who confirmed
//                          and published it (a real admin is never named for something they did not do)
//   users                  the synthetic patient (email on the reserved .invalid domain, no password, no phone, no social id)
//   service_requests       one Private Charter request, reviewStatus NULL (no review-based job can match it), no Bitrix Lead
//   cases                  its Case
//   bitrix_deal_links      required by the database (case_quotations.deal_link_id is NOT NULL): bitrix_deal_id NULL, profile "test", sync_status "pending". A link with no
//                          Deal id is "not a Deal": the reconcile sweep reads only links that HAVE one, an inbound event can only name an id of 1 to 18 digits, and a Deal
//                          is created only from an integration_outbox event, which this never writes
//   case_quotations        version 1, accepted and live, INR 1500.00. bitrix_deal_id is '' (the column is NOT NULL): not an id, never equal to a link's, and the only code
//                          that would send it to Bitrix (quotation-deal-check.js) stops at "deal_not_linked" because the link has no Deal id
//   invoices               issued, source "quotation", linked to that quotation (the database enforces that Case, currency and amount match)
// It NEVER writes payments, audit_logs, integration_outbox, integration_inbox or auth_sessions, never calls Razorpay or Bitrix, and creates no session or token.
//
// SAFETY, in order, before and inside the transaction (every refusal is a short code and nothing is written):
//   - the database named by DATABASE_URL is exactly humancare_worldwide_dev on a loopback host (the script applies dev-payments-runner rules) AND the server answers
//     SELECT DATABASE() with the same name;
//   - the planned records are checked as pure data: names carry the SEED-PAYTEST marker and never the E2E-TEST one (that prefix is a permission to share with Bitrix),
//     emails are on example.invalid, the link has no Deal id, the quotation's Deal id is not an id, the admin cannot sign in, no integration row is planned;
//   - nothing named SEED-PAYTEST exists yet;
//   - inside the transaction, AFTER the inserts and before the commit: the invoice is loaded as the payment service loads it and must pass the real payment
//     eligibility rules and belong to the patient, and no integration_inbox / integration_outbox row may have appeared. Any failure rolls everything back.
// Dry run is the default: it checks and prints the plan and writes nothing.
const crypto = require('crypto');
const { REQUIRED_DATABASE, identityOk } = require('./dev-payments-runner');

const MARK = 'SEED-PAYTEST';
const AMOUNT = '1500.00';
const CURRENCY = 'INR';
const DUE_DAYS = 30;
const PRIVATE_CHARTER_KEY = 'privatecharter';
const SERVICE_TYPE = 'Private Charter Air Ambulance Service';
const DEAL_ID = /^[1-9]\d{0,17}$/; // the shape of a Bitrix Deal id the inbound controller accepts
const RUN_ID = /^\d{8}-[0-9A-F]{6}$/;

class SeedRefused extends Error {
  constructor(code) { super(code); this.name = 'SeedRefused'; this.code = code; }
}
const refuse = (code) => new SeedRefused(code);

// ---- arguments ---------------------------------------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { execute: false };
  for (const arg of argv) {
    if (arg !== '--execute') throw refuse('unknown_argument');
    if (out.execute) throw refuse('argument_repeated');
    out.execute = true;
  }
  return out;
}

function newRunId(now, random = crypto.randomBytes(3)) {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `${d}-${Buffer.from(random).toString('hex').toUpperCase()}`;
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ---- the records ---------------------------------------------------------------------------------------------------------------------------
// Pure. Each function returns the `data` of ONE create. The ones that depend on an earlier row take its id, so the dry run can print the same shapes with
// placeholders and the real run passes the real ids.
function buildRecords(runId, at) {
  if (!RUN_ID.test(runId)) throw refuse('run_id_invalid');
  const lower = runId.toLowerCase();
  const reference = `SEED-${runId}`;
  const patientName = `${MARK} ${runId}`;
  const origin = 'Mumbai, Maharashtra, India';
  const destination = 'Delhi, Delhi, India';
  const ago = (ms) => new Date(at.getTime() - ms);
  return {
    admin: {
      name: `${MARK} Admin ${runId}`, email: `seed-paytest-admin-${lower}@example.invalid`, passwordHash: null, role: 'admin', corporateReview: false,
      status: 'disabled', disabledAt: at, disabledReason: `${MARK} synthetic record: cannot sign in`, disabledBy: null, emailVerifiedAt: null,
    },
    user: {
      name: `${MARK} Patient ${runId}`, email: `seed-paytest-${lower}@example.invalid`, isVerified: true, passwordHash: null, mobile: null, googleId: null, appleId: null, emailVerifiedAt: null,
    },
    request: (userId) => ({
      userId, serviceType: SERVICE_TYPE, serviceKey: PRIVATE_CHARTER_KEY, patientName, origin, destination, referenceNumber: reference,
      status: 'submitted', reviewStatus: null, bitrixLeadId: null, clientRequestId: null,
    }),
    kase: (serviceRequestId) => ({
      serviceRequestId, referenceNumber: reference, patientName, serviceType: SERVICE_TYPE, origin, destination, status: 'submitted', charterStage: null, closedAt: null,
    }),
    link: (caseId) => ({ caseId, bitrixDealId: null, categoryId: null, profile: 'test', stageId: null, syncStatus: 'pending' }),
    quotation: ({ caseId, dealLinkId, adminId, userId }) => ({
      caseId, dealLinkId, bitrixDealId: '', versionNumber: 1, bitrixFileId: 'SEED-NO-FILE',
      contentFingerprint: sha256(`${MARK}|${runId}|content`), storageKey: `${reference}-KEY`, sizeBytes: 100, sha256: sha256(`${MARK}|${runId}|file`),
      scanStatus: 'clean', amount: AMOUNT, currency: CURRENCY, status: 'accepted', workingSlot: null, liveSlot: 1,
      confirmedByAdminId: adminId, confirmedAt: ago(3000), publishedByAdminId: adminId, publishedAt: ago(2000), decidedByUserId: userId, decidedAt: ago(1000),
      validUntil: null, supersededAt: null,
    }),
    invoice: ({ caseId, quotationId }) => ({
      caseId, quotationId, source: 'quotation', status: 'issued', amount: AMOUNT, currency: CURRENCY, invoiceNumber: `INV-${reference}`, idempotencyKey: `${reference}-INV`,
      issueDate: at, dueDate: new Date(at.getTime() + DUE_DAYS * 86400000), allowPartialPayment: false,
      partialPaymentAuthorizedByAdminId: null, partialPaymentAuthorizedAt: null,
    }),
  };
}

// The records with placeholders for the ids a real run gets from the database: what a dry run prints.
function describePlan(records) {
  const P = { admin: '<admin_users.id>', user: '<users.id>', request: '<service_requests.id>', kase: '<cases.id>', link: '<bitrix_deal_links.id>', quotation: '<case_quotations.id>' };
  return [
    { order: 1, table: 'admin_users', model: 'AdminUser', data: records.admin },
    { order: 2, table: 'users', model: 'User', data: records.user },
    { order: 3, table: 'service_requests', model: 'ServiceRequest', data: records.request(P.user) },
    { order: 4, table: 'cases', model: 'Case', data: records.kase(P.request) },
    { order: 5, table: 'bitrix_deal_links', model: 'BitrixDealLink', data: records.link(P.kase) },
    { order: 6, table: 'case_quotations', model: 'CaseQuotation', data: records.quotation({ caseId: P.kase, dealLinkId: P.link, adminId: P.admin, userId: P.user }) },
    { order: 7, table: 'invoices', model: 'Invoice', data: records.invoice({ caseId: P.kase, quotationId: P.quotation }) },
  ];
}

// ---- checks on the PLANNED data (pure; each is a refusal code) -------------------------------------------------------------------------------
function plannedProblem(records) {
  const user = records.user;
  const request = records.request(0);
  const link = records.link(0);
  const quotation = records.quotation({ caseId: 0, dealLinkId: 0, adminId: 0, userId: 0 });
  const invoice = records.invoice({ caseId: 0, quotationId: 0 });
  const names = [records.admin.name, user.name, request.patientName];
  if (names.some((n) => typeof n !== 'string' || !n.startsWith(MARK) || n.startsWith('E2E-TEST'))) return 'marker_missing_or_bitrix_shareable';
  if (![records.admin.email, user.email].every((e) => /@example\.invalid$/.test(e))) return 'email_not_reserved_domain';
  if (user.passwordHash !== null || user.mobile !== null || user.googleId !== null || user.appleId !== null) return 'patient_can_sign_in';
  if (records.admin.passwordHash !== null || records.admin.status !== 'disabled' || records.admin.emailVerifiedAt !== null) return 'admin_can_sign_in';
  if (request.serviceKey !== PRIVATE_CHARTER_KEY || request.reviewStatus !== null || request.bitrixLeadId !== null) return 'request_matches_a_bitrix_job';
  if (link.bitrixDealId !== null || link.profile !== 'test' || link.syncStatus !== 'pending' || link.categoryId !== null || link.stageId !== null) return 'link_not_inert';
  if (quotation.bitrixDealId !== '' || DEAL_ID.test(quotation.bitrixDealId)) return 'quotation_deal_id_not_inert';
  if (quotation.status !== 'accepted' || quotation.liveSlot !== 1 || quotation.workingSlot !== null || quotation.supersededAt !== null) return 'quotation_not_live_accepted';
  if (invoice.source !== 'quotation' || invoice.status !== 'issued' || invoice.allowPartialPayment !== false) return 'invoice_shape_wrong';
  if (invoice.amount !== quotation.amount || invoice.currency !== quotation.currency) return 'invoice_quotation_mismatch';
  return null;
}

// ---- collaborators (loaded lazily so a unit test never loads the Prisma client unless it asks) -----------------------------------------------
function defaultDeps() {
  const { loadInvoice } = require('../../src/modules/payments/payment-orders.store');
  const { eligibilityProblem, ownedBy } = require('../../src/modules/payments/payment-orders.service');
  return { loadInvoice, eligibilityProblem, ownedBy };
}

// The shape store.loadInvoice returns, for the PLANNED data, so the real eligibility rules can judge the plan before anything is written.
function simulatedInvoice(records, at) {
  const invoice = records.invoice({ caseId: 1, quotationId: 1 });
  const quotation = records.quotation({ caseId: 1, dealLinkId: 1, adminId: 1, userId: 1 });
  const request = records.request(1);
  return {
    id: 1, caseId: 1, source: invoice.source, status: invoice.status, amount: invoice.amount, currency: invoice.currency, dueDate: invoice.dueDate, quotationId: 1,
    allowPartialPayment: invoice.allowPartialPayment, invoiceNumber: invoice.invoiceNumber, issueDate: invoice.issueDate,
    quotation: { id: 1, status: quotation.status, supersededAt: quotation.supersededAt, versionNumber: quotation.versionNumber },
    case: { id: 1, status: 'submitted', closedAt: null, referenceNumber: request.referenceNumber, serviceRequestId: 1, bitrixDealLink: { syncStatus: 'pending', profile: 'test', categoryId: null, bitrixDealId: null },
      serviceRequest: { id: 1, userId: 1, serviceKey: request.serviceKey, referenceNumber: request.referenceNumber, bitrixLeadId: null, patientName: request.patientName } },
  };
}

// ---- reads ---------------------------------------------------------------------------------------------------------------------------------------
async function databaseProblem(db) {
  let rows;
  try { rows = await db.$queryRaw`SELECT DATABASE() AS db`; } catch { return 'database_identity_unreadable'; }
  return identityOk(rows && rows[0]) ? null : 'database_not_humancare_worldwide_dev';
}

// Nothing of an earlier run may exist (a second seed would only add confusion). Which one is never printed.
async function existingProblem(db) {
  const found = await Promise.all([
    db.adminUser.findFirst({ where: { email: { startsWith: 'seed-paytest-admin-' } }, select: { id: true } }),
    db.user.findFirst({ where: { email: { startsWith: 'seed-paytest-' } }, select: { id: true } }),
    db.serviceRequest.findFirst({ where: { referenceNumber: { startsWith: 'SEED-' } }, select: { id: true } }),
  ]);
  return found.some(Boolean) ? 'seed_records_already_exist' : null;
}

const integrationCounts = async (db) => ({ outbox: await db.integrationOutbox.count(), inbox: await db.integrationInbox.count() });

// ---- the run -----------------------------------------------------------------------------------------------------------------------------------
/**
 * @param db   the Prisma client
 * @param options { execute }
 * @param ctx  { now?, runId?, deps? }  (tests only: the script passes none)
 * Resolves { executed: false, runId, plan, integrationRows } (a dry run) or { executed: true, runId, created } where created holds ids only.
 * Throws SeedRefused with a short code, having written nothing (or having rolled the transaction back).
 */
async function runSeed(db, options, { now = () => new Date(), runId: givenRunId, deps } = {}) {
  const at = now();
  const runId = givenRunId || newRunId(at);
  const records = buildRecords(runId, at);
  const d = deps || defaultDeps();

  const planned = plannedProblem(records);
  if (planned) throw refuse(planned);
  const dbProblem = await databaseProblem(db);
  if (dbProblem) throw refuse(dbProblem);
  // The real payment eligibility rules judge the PLAN first (pure), so a wrong plan is refused before a single read of existing rows.
  const simulated = simulatedInvoice(records, at);
  if (!d.ownedBy(simulated, 1)) throw refuse('planned_invoice_not_owned');
  const unpayable = d.eligibilityProblem(simulated, at);
  if (unpayable) throw refuse(`planned_invoice_not_payable_${unpayable}`);
  const exists = await existingProblem(db);
  if (exists) throw refuse(exists);

  if (!options.execute) return { executed: false, runId, plan: describePlan(records), integrationRows: await integrationCounts(db) };

  const created = await db.$transaction(async (tx) => {
    // Everything is re-checked under the transaction, so nothing can slip in between the checks above and the inserts.
    const txDb = await databaseProblem(tx);
    if (txDb) throw refuse(txDb);
    const txExists = await existingProblem(tx);
    if (txExists) throw refuse(txExists);
    const before = await integrationCounts(tx);

    const admin = await tx.adminUser.create({ data: records.admin });
    const user = await tx.user.create({ data: records.user });
    const request = await tx.serviceRequest.create({ data: records.request(user.id) });
    const kase = await tx.case.create({ data: records.kase(request.id) });
    const link = await tx.bitrixDealLink.create({ data: records.link(kase.id) });
    const quotation = await tx.caseQuotation.create({ data: records.quotation({ caseId: kase.id, dealLinkId: link.id, adminId: admin.id, userId: user.id }) });
    const invoice = await tx.invoice.create({ data: records.invoice({ caseId: kase.id, quotationId: quotation.id }) });

    // The stored invoice, read back exactly as the payment service reads it, must pass the REAL eligibility rules and belong to the patient.
    const loaded = await d.loadInvoice(tx, invoice.id);
    if (!loaded || !d.ownedBy(loaded, user.id)) throw refuse('invoice_not_owned_by_patient');
    const problem = d.eligibilityProblem(loaded, now());
    if (problem) throw refuse(`invoice_not_payable_${problem}`);

    // No Bitrix outbox or inbox row may exist because of this seed.
    const after = await integrationCounts(tx);
    if (after.outbox !== before.outbox || after.inbox !== before.inbox || (await tx.integrationOutbox.count({ where: { caseId: kase.id } })) !== 0) throw refuse('integration_rows_created');

    return { adminId: admin.id, userId: user.id, requestId: request.id, caseId: kase.id, dealLinkId: link.id, quotationId: quotation.id, invoiceId: invoice.id };
  });
  return { executed: true, runId, created };
}

module.exports = {
  parseArgs, newRunId, buildRecords, describePlan, plannedProblem, simulatedInvoice, runSeed, databaseProblem, existingProblem,
  SeedRefused, MARK, AMOUNT, CURRENCY, DUE_DAYS, DEAL_ID, REQUIRED_DATABASE,
};
