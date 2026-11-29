// What the Admin needs on the Case page of a Commercial Airlines (Stretcher / Wheelchair) Case. These requests are not in the request review workflow
// (review_status NULL), so GET /admin/requests/:id answers 404 for them and their medical reports are `documents` rows of the Case, not request documents.
//
//   adminCaseView            the extra, safe fields of GET /admin/cases/:id (never a stored path or checksum)
//   resolveAdminCaseDownload the verified bytes of one document of one such Case, audited
//
// ELIGIBLE: a patient's Case whose request is commercialair_stretcher or commercialair_wheelchair and that no corporate holds. Everything else (Private
// Charter, Corporate Cases, the legacy bare "commercialair", other services) is returned unchanged and gets 404 on the download.
// Only the Admin router uses this module, so authentication and the Admin role are checked before any call.
const { prisma } = require('../../db/prisma');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { keyFromStoredReference } = require('../../storage/keys');
const { isCommercialDealKey } = require('../bitrix/bitrix-config');
const { isScanClean } = require('../documents/document-scan');
const { findWorkflowSource, readVerifiedFile, httpError } = require('../request-review/request-review.files');

const ID = /^[1-9]\d{0,9}$/;
const REQUEST_SELECT = { serviceKey: true, equipOxygen: true, equipOxygenLpm: true };

const isEligible = (caseRecord, request) => !!caseRecord && caseRecord.corporateId == null && !!request && isCommercialDealKey(request.serviceKey);

// Why this stored row may not be opened here, or null. The same rules decide the `downloadable` flag and the download itself.
async function documentProblem(document) {
  if (!isScanClean(document)) return httpError(409, 'This document cannot be opened: it has not passed a virus scan.', 'document_not_clean');
  if (!document.sha256) return httpError(409, 'No checksum was recorded for this document, so it will not be opened.', 'checksum_missing');
  // A file of the request review workflow is only ever opened under that workflow's own rules.
  if (await findWorkflowSource(document.fileUrl)) return httpError(409, 'This document belongs to a request review, so it cannot be opened from the Case.', 'not_verified');
  return null;
}

/** `caseRecord` as getCaseById returns it. Returns it unchanged unless the Case is eligible. */
async function adminCaseView(caseRecord) {
  if (!caseRecord.serviceRequest) return caseRecord;
  const request = await prisma.serviceRequest.findUnique({ where: { id: caseRecord.serviceRequest.id }, select: REQUEST_SELECT });
  if (!isEligible(caseRecord, request)) return caseRecord;
  const rows = await prisma.document.findMany({ where: { caseId: caseRecord.id }, select: { id: true, fileUrl: true, sha256: true, scanStatus: true } });
  const downloadable = new Set();
  for (const row of rows) if (!(await documentProblem(row))) downloadable.add(row.id);
  return {
    ...caseRecord,
    commercialSource: { serviceKey: request.serviceKey, equipOxygen: request.equipOxygen ?? null, equipOxygenLpm: request.equipOxygenLpm ?? null },
    documents: (caseRecord.documents || []).map((d) => ({ ...d, downloadable: downloadable.has(d.id) })),
  };
}

/**
 * -> { buffer, name }. `caseId` is the numeric id or the reference, as GET /admin/cases/:id accepts. The audit row is written before the bytes are handed
 * back: if it cannot be written, this throws and nothing is sent.
 */
async function resolveAdminCaseDownload({ caseId, documentId, adminId, adminRole }) {
  const numeric = Number(caseId);
  const caseRecord = await prisma.case.findUnique({
    where: Number.isInteger(numeric) ? { id: numeric } : { referenceNumber: String(caseId) },
    select: { id: true, corporateId: true, serviceRequest: { select: REQUEST_SELECT } },
  });
  // One answer for "no such Case", "not a Commercial Case" and "not this Case's document".
  const notFound = () => httpError(404, 'Document not found');
  if (!isEligible(caseRecord, caseRecord && caseRecord.serviceRequest) || !ID.test(String(documentId))) throw notFound();
  const document = await prisma.document.findFirst({ where: { id: Number(documentId), caseId: caseRecord.id } });
  if (!document) throw notFound();

  const problem = await documentProblem(document);
  if (problem) throw problem;
  // Read once, checked against the recorded size and digest; the very buffer that was checked is what is sent.
  const buffer = await readVerifiedFile({ storageKey: keyFromStoredReference(document.fileUrl), sha256: document.sha256, sizeBytes: document.fileSizeBytes });

  await appendAuditLog(prisma, {
    caseId: caseRecord.id, entityType: 'case_document', entityId: String(document.id), action: 'case_document.downloaded',
    actorType: 'admin', actorId: String(adminId), actorRole: adminRole || null, source: 'admin_portal', reasonCode: 'admin_downloaded',
    afterData: { caseId: caseRecord.id, sourceCaseDocumentId: document.id },
  });
  return { buffer, name: document.name };
}

module.exports = { adminCaseView, resolveAdminCaseDownload };
