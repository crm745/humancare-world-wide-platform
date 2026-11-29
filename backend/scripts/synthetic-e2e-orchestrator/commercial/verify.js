// Read-only checks of a Commercial run against the database. Every function only reads; a failed check throws StepError with a code.
const crypto = require('crypto');
const { StepError } = require('./engine');
const { TRAVEL_TYPES } = require('./sequence');
const quotationPdf = require('./quotationPdf');
const { buildActualCommercialFields } = require('../../../src/modules/bitrix/bitrix-deal-commercial'); // pure: the mapper the Deal worker uses

const ensure = (condition, step, code) => { if (!condition) throw new StepError(step, code); };
const UNFINISHED = ['pending', 'processing', 'ambiguous', 'failed'];

async function submitted(prisma, { requestId, travelType, patientName, patientUserId, patientContact, reportSha256 }) {
  const step = 'verify-submitted';
  const request = await prisma.serviceRequest.findUnique({ where: { id: requestId } });
  ensure(request && request.serviceKey === TRAVEL_TYPES[travelType].serviceKey, step, 'wrong_service');
  ensure(request.patientName === patientName, step, 'patient_name_mismatch');
  ensure(Number.isInteger(patientUserId) && request.userId === patientUserId, step, 'request_not_this_runs_account');
  ensure(request.bitrixLeadId == null, step, 'lead_created');
  const caseRecord = await prisma.case.findUnique({ where: { serviceRequestId: requestId }, include: { bitrixDealLink: true, documents: true } });
  ensure(caseRecord && caseRecord.referenceNumber === request.referenceNumber, step, 'case_missing');
  ensure(caseRecord.bitrixDealLink && !caseRecord.bitrixDealLink.bitrixDealId && caseRecord.bitrixDealLink.profile === 'actual', step, 'deal_link_unexpected');
  const events = await prisma.integrationOutbox.findMany({ where: { caseId: caseRecord.id } });
  ensure(events.length === 1 && events[0].eventType === 'bitrix.deal.create' && events[0].status === 'pending' && events[0].attempts === 0, step, 'creation_event_unexpected');
  const documents = caseRecord.documents;
  ensure(documents.length === 1 && documents[0].scanStatus === 'clean' && documents[0].uploadedByUserId === request.userId, step, 'report_not_clean_or_not_the_patients');
  // The request was typed by hand: its number, its file and whether a Deal can be made from it are checked before anything is sent.
  const digits = (value) => String(value || '').replace(/\D/g, '');
  ensure(digits(patientContact).length >= 10 && digits(request.patientContact).endsWith(digits(patientContact).slice(-10)), step, 'contact_not_the_reserved_number');
  ensure(typeof reportSha256 === 'string' && documents[0].sha256 === reportSha256, step, 'report_is_not_the_synthetic_file');
  try {
    buildActualCommercialFields(caseRecord, request); // no call: only whether the fields can be built
  } catch (err) {
    throw new StepError(step, `deal_mapping_${err.code || 'failed'}`);
  }
  return {
    requestId, caseId: caseRecord.id, caseReference: caseRecord.referenceNumber, patientId: request.userId, travelType,
    eventId: events[0].id, storageKeys: [documents[0].fileUrl],
  };
}

async function deal(prisma, { caseId }) {
  const link = await prisma.bitrixDealLink.findUnique({ where: { caseId } });
  ensure(link && link.bitrixDealId && String(link.categoryId) === '0' && link.profile === 'actual', 'verify-deal', 'deal_not_linked_in_category_0');
  return { dealId: link.bitrixDealId };
}

async function attached(prisma, { caseId }) {
  const shares = await prisma.bitrixDealDocument.findMany({ where: { dealLink: { caseId } } });
  ensure(shares.length === 1 && shares[0].status === 'attached', 'verify-attached', 'share_not_attached_exactly_once');
  return { shareId: shares[0].id };
}

const quotations = (prisma, caseId) => prisma.caseQuotation.findMany({ where: { caseId }, orderBy: { versionNumber: 'asc' } });
// Everything about a decided version that must never change afterwards.
const versionRecord = (q) => ({
  id: q.id, versionNumber: q.versionNumber, status: q.status, storageKey: q.storageKey, bitrixFileId: q.bitrixFileId, amount: String(q.amount), currency: q.currency,
  decidedAt: q.decidedAt ? new Date(q.decidedAt).toISOString() : null, rejectionReason: q.rejectionReason ?? null, contentFingerprint: q.contentFingerprint,
});

// Right after the download: SOURCE-TO-STORED integrity. `sourceSha256` is the digest of the operator's copy of the PDF in the Deal's quotation field (a real
// Operations document; the harness generates none), and the stored file must be exactly it. The storage key is recorded for cleanup first, so it is kept
// even when the check fails.
async function synced(prisma, { caseId }, round, sourceSha256, recordKey) {
  const step = `verify-synced-${round}`;
  const all = await quotations(prisma, caseId);
  const latest = all[all.length - 1];
  if (latest && latest.storageKey) recordKey(latest.storageKey);
  ensure(all.length === round && latest && latest.status === 'draft', step, 'no_new_draft_quotation');
  ensure(typeof sourceSha256 === 'string' && sourceSha256.length === 64, step, 'source_quotation_pdf_unknown');
  ensure(latest.sha256 === sourceSha256, step, 'stored_file_differs_from_source');
  ensure(!latest.validationError && Number(latest.amount) > 0 && Boolean(latest.currency), step, 'quotation_amount_or_currency_invalid');
  return { quotationId: latest.id, versionNumber: latest.versionNumber };
}

// After a CLEAN scan: the scanned draft is still the operator's file, byte for byte. The PDF's content is not read: which Case, Deal, amount, currency and
// travel type it belongs to comes from the database and Bitrix24 records (the publication step reads the Deal again).
async function content(prisma, { caseId }, round, { source }) {
  const step = `verify-content-${round}`;
  const all = await quotations(prisma, caseId);
  const latest = all[all.length - 1];
  ensure(latest && all.length === round && latest.status === 'draft' && latest.scanStatus === 'clean', step, 'no_clean_scanned_draft');
  ensure(Boolean(source && source.sourcePath), step, 'source_quotation_pdf_unknown');
  let read;
  try {
    read = quotationPdf.readSource(source.sourcePath);
  } catch (err) {
    throw new StepError(step, err.code || 'source_file_unusable');
  }
  ensure(read.sha256 === source.sha256 && read.sha256 === latest.sha256, step, 'source_file_changed');
  return { quotationId: latest.id };
}

// Milliseconds until the scanned version is old enough for the automatic publication (0 = now).
async function settleRemaining(prisma, { caseId }, settleSeconds, now = Date.now()) {
  const all = await quotations(prisma, caseId);
  const latest = all[all.length - 1];
  ensure(latest && latest.scannedAt, 'quotation-settle', 'no_scanned_quotation');
  const since = Math.max(+new Date(latest.createdAt), +new Date(latest.scannedAt));
  return Math.max(0, since + settleSeconds * 1000 - now);
}

// The publication was made by the APPLICATION, not by a person: both audit rows are the system's (source quotation_auto, the designated Admin), no person
// confirmed or published this version, the evidence names the source file, and the patient has exactly one notification.
async function published(prisma, { caseId }, round, { sourceSha256, adminId }) {
  const step = `verify-published-${round}`;
  const all = await quotations(prisma, caseId);
  const live = all.filter((q) => q.status === 'published');
  if (!live.length) {
    const blocked = await prisma.auditLog.findMany({ where: { caseId, action: 'quotation.auto_publish_blocked' }, orderBy: { id: 'asc' } });
    const last = blocked[blocked.length - 1];
    throw new StepError(step, 'no_single_clean_published_version', `nothing was published automatically${last ? `: blocked (${last.reasonCode})` : ''}`);
  }
  ensure(live.length === 1 && live[0].scanStatus === 'clean', step, 'no_single_clean_published_version');
  const [version] = live;
  ensure(all.length === round && version.versionNumber === Math.max(...all.map((q) => q.versionNumber)), step, 'version_count_unexpected');
  ensure(version.sha256 === sourceSha256, step, 'published_file_is_not_the_source');
  const rows = await prisma.auditLog.findMany({ where: { entityType: 'case_quotation', entityId: String(version.id) } });
  const actions = rows.filter((a) => a.action === 'quotation.confirmed' || a.action === 'quotation.published');
  const bySystem = (a) => a.actorType === 'system' && a.source === 'quotation_auto' && a.actorId === String(adminId);
  ensure(['quotation.confirmed', 'quotation.published'].every((action) => actions.some((a) => a.action === action)) && actions.every(bySystem), step, 'not_published_automatically');
  const publication = actions.find((a) => a.action === 'quotation.published');
  ensure(publication.afterData && publication.afterData.sha256 === sourceSha256, step, 'publication_evidence_missing');
  const notices = await prisma.notification.findMany({ where: { quotationId: version.id, kind: 'quotation_ready' } });
  ensure(notices.length === 1, step, 'not_exactly_one_notification');
  return { quotationId: version.id, versionNumber: version.versionNumber, storageKey: version.storageKey, amount: String(version.amount), currency: version.currency };
}

async function rejected(prisma, { caseId }) {
  const [first] = await quotations(prisma, caseId);
  ensure(first && first.status === 'rejected', 'verify-rejected-1', 'first_version_not_rejected');
  ensure(!(await prisma.invoice.findMany({ where: { caseId } })).length, 'verify-rejected-1', 'invoice_after_rejection');
  return { rejectedVersion: versionRecord(first) };
}

async function versions(prisma, { caseId }, rejectedVersion) {
  const step = 'verify-versions';
  const all = await quotations(prisma, caseId);
  const first = all.find((q) => q.id === rejectedVersion.id);
  ensure(first && JSON.stringify(versionRecord(first)) === JSON.stringify(rejectedVersion), step, 'rejected_version_changed');
  const accepted = all.filter((q) => q.status === 'accepted');
  ensure(accepted.length === 1 && accepted[0].id !== first.id && accepted[0].versionNumber > first.versionNumber, step, 'replacement_not_a_new_accepted_version');
  ensure(accepted[0].storageKey !== first.storageKey && accepted[0].contentFingerprint !== first.contentFingerprint, step, 'replacement_reuses_the_old_file');
  return { acceptedQuotationId: accepted[0].id };
}

async function invoice(prisma, { caseId }) {
  const accepted = (await quotations(prisma, caseId)).filter((q) => q.status === 'accepted');
  const invoices = await prisma.invoice.findMany({ where: { caseId } });
  ensure(accepted.length === 1 && invoices.length === 1 && invoices[0].quotationId === accepted[0].id, 'verify-invoice', 'not_exactly_one_invoice');
  ensure(String(invoices[0].amount) === String(accepted[0].amount) && invoices[0].currency === accepted[0].currency, 'verify-invoice', 'invoice_amount_mismatch');
  return { invoiceId: invoices[0].id };
}

async function caseStatus(prisma, { caseId }, step, completed) {
  const caseRecord = await prisma.case.findUnique({ where: { id: caseId } });
  ensure(caseRecord && (caseRecord.status === 'completed') === completed, step, completed ? 'case_not_completed' : 'case_completed_too_early');
  return { status: caseRecord.status };
}

// The Razorpay payment of this invoice that has an order (the newest one).
async function openPayment(prisma, { invoiceId }) {
  const payments = await prisma.payment.findMany({ where: { invoiceId, kind: 'payment' }, orderBy: { id: 'desc' } });
  const payment = payments.find((p) => p.razorpayOrderId);
  ensure(payment, 'await-webhook', 'no_razorpay_order');
  return { paymentId: payment.id, orderId: payment.razorpayOrderId };
}

const WEBHOOK_EVENTS = Object.freeze({ failed: ['payment.failed'], captured: ['payment.captured', 'order.paid'] });
const storedWebhooks = async (prisma, orderId, outcome) => prisma.integrationInbox.findMany({
  where: { source: 'razorpay', entityType: 'order', entityId: orderId, eventType: { in: WEBHOOK_EVENTS[outcome] } }, orderBy: { id: 'asc' },
});

async function unpaid(prisma, { caseId, invoiceId }, settlement) {
  const step = 'verify-unpaid';
  const completed = await prisma.payment.findMany({ where: { invoiceId, status: 'completed' } });
  ensure(!completed.length, step, 'payment_completed_after_a_failure');
  const result = await settlement(prisma, caseId);
  ensure(!result.settled, step, 'case_settled_after_a_failure');
  await caseStatus(prisma, { caseId }, step, false);
  return { settlement: result.code };
}

async function settled(prisma, { caseId, invoiceId }, settlement, step = 'verify-settled') {
  const completed = await prisma.payment.findMany({ where: { invoiceId, status: 'completed', kind: 'payment' } });
  ensure(completed.length === 1, step, 'not_exactly_one_completed_payment');
  const result = await settlement(prisma, caseId);
  ensure(result.settled, step, 'not_fully_settled');
  ensure((await prisma.invoice.findMany({ where: { caseId } })).length === 1, step, 'not_exactly_one_invoice');
  await caseStatus(prisma, { caseId }, step, false);
  return { completedPaymentId: completed[0].id };
}

// Digests of every row that existed BEFORE the run and does not belong to this run's Case. Rows created meanwhile by others are not a change.
const SNAPSHOT_TABLES = ['case', 'integrationOutbox', 'integrationInbox', 'payment', 'invoice', 'bitrixDealLink'];
async function unrelatedSnapshot(prisma) {
  const out = {};
  for (const table of SNAPSHOT_TABLES) {
    const rows = await prisma[table].findMany({ orderBy: { id: 'asc' } });
    out[table] = Object.fromEntries(rows.map((r) => [r.id, crypto.createHash('sha256').update(JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).digest('hex')]));
  }
  return out;
}
function changedUnrelated(before, after) {
  return SNAPSHOT_TABLES.flatMap((table) => Object.entries(before[table] || {}).filter(([id, digest]) => (after[table] || {})[id] !== digest).map(([id]) => `${table}:${id}`));
}

async function unfinishedEvents(prisma, { caseId }) {
  const rows = await prisma.integrationOutbox.findMany({ where: { caseId, status: { in: UNFINISHED } } });
  return rows.map((r) => ({ id: r.id, eventType: r.eventType, status: r.status }));
}

module.exports = {
  submitted, deal, attached, synced, content, settleRemaining, published, rejected, versions, invoice, caseStatus, openPayment, storedWebhooks, unpaid, settled,
  unrelatedSnapshot, changedUnrelated, unfinishedEvents, versionRecord, WEBHOOK_EVENTS,
};
