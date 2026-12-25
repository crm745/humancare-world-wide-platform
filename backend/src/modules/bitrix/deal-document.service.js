// Admin operations for sharing HumanCare documents with the Bitrix24 Deal (the database half; the worker does the Bitrix calls,
// see deal-document-worker.service.js). Everything here happens in ONE transaction under the request's row lock and writes the
// share row, its outbox event, the request audit event and the business audit entry together or not at all. Nothing here calls
// Bitrix24, and nothing here changes or deletes a HumanCare document.
//
//   * Document REVIEW and sharing AUTHORIZATION are separate: reviewing a document never shares it; an Admin must authorize each
//     document explicitly (authorizeShare), before or after the request is approved... but only once the Case and Deal exist.
//   * Only a document that is scanned clean, approved, current and really a PDF, JPEG, PNG or WEBP (read from the file's own bytes,
//     checksum verified) can be authorized.
//   * Revocation (revokeShare) asks the worker to remove the Bitrix attachment only. The original stays in HumanCare.
const { prisma } = require('../../db/prisma');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { httpError, readVerifiedFile } = require('../request-review/request-review.files');
const { ACTION, REASON_MIN, REASON_MAX } = require('../request-review/request-review.config');
const { detectFileType, SHAREABLE_TYPES } = require('../documents/file-type');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { keyFromStoredReference } = require('../../storage/keys');
const {
  isCaseDocumentDealKey, isMortalDealKey, isMortalDocumentAutoShareRequested, mortalDocumentAutoShareAdminId,
  isHomecareDealKey, isHomecareDocumentAutoShareRequested, homecareDocumentAutoShareAdminId, homecareDocumentAutoShareFrom,
  isGroundDealKey, isMarineDealKey,
} = require('./bitrix-config');
const { serviceCapabilityStatus } = require('./deal-services');
const { adminProblem } = require('./deal-document-auto-share');
const { documentOwnershipProblem, shareEligibilityProblem, shareableDocumentType } = require('./deal-document-safeguards');
const { testMarkerProblem } = require('../../common/safety/test-data-marker');
const store = require('./deal-document.store');

const REVOCABLE = ['authorized', 'attaching', 'attached', 'ambiguous', 'failed'];
const NEEDS_ATTENTION = ['failed', 'revoke_failed', 'ambiguous'];
// Why an "authorized" share is being held back (the worker writes these for Home Healthcare only).
const HELD_REASON = /^(deal_not_verified$|automation_admin:|activation_cutoff_missing_or_invalid$)/;

// What an Admin may see of a share (never the file's checksum or the visible token).
const SHARE_SELECT = {
  id: true, requestDocumentId: true, sourceCaseDocumentId: true, caseDocumentId: true, generation: true, detectedType: true, status: true, bitrixFileId: true, tryCount: true,
  attempts: true, lastError: true, authorizedByAdminId: true, authorizedAt: true, attachedAt: true, revokedByAdminId: true, revokedAt: true, revokeReason: true, updatedAt: true,
};

const numericId = (value, label) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) throw httpError(400, `${label} is not valid.`);
  return id;
};

// The request under its row lock, with its Case and Deal link. Private Charter must be approved; Commercial Stretcher / Wheelchair and Human Mortal Remains have no review step.
// Home Healthcare's automatic approval is checked with its other eligibility rules (deal-document-safeguards.js).
// Anything else is "not found" (Corporate Cases have no request at all).
async function lockShareableRequest(tx, requestId) {
  await tx.$queryRaw`SELECT id FROM service_requests WHERE id = ${requestId} FOR UPDATE`;
  const request = await tx.serviceRequest.findUnique({ where: { id: requestId } });
  if (!request) throw httpError(404, 'Request not found');
  if (!isCaseDocumentDealKey(request.serviceKey)) {
    if (request.reviewStatus == null || request.serviceKey !== PRIVATE_CHARTER_KEY) throw httpError(404, 'Request not found');
    if (request.reviewStatus !== 'approved') throw httpError(409, 'Documents can be shared only after the request is approved.', 'request_not_approved');
  }
  const caseRecord = await tx.case.findUnique({ where: { serviceRequestId: request.id }, include: { bitrixDealLink: true } });
  if (!caseRecord || !caseRecord.bitrixDealLink) throw httpError(409, 'The request has no Case and Deal record yet.', 'no_deal_link');
  return { request, caseRecord, link: caseRecord.bitrixDealLink };
}

// `automation` (only the automatic sharing passes it): recorded as the SYSTEM, source "document_auto_share"; the designated Admin's id is still stored.
// The one source of a share, as the identifier written to audit records.
const sourceIds = (share) => (share.sourceCaseDocumentId != null ? { sourceCaseDocumentId: share.sourceCaseDocumentId } : { requestDocumentId: share.requestDocumentId });

const requestEvent = (tx, { request, documentId = null, action, adminId, detail, automation = false }) => tx.requestEvent.create({
  data: { serviceRequestId: request.id, documentId, action, actorType: automation ? 'system' : 'admin', actorId: adminId, detail },
});

const audit = (tx, { caseRecord, share, action, adminId, code, automation = false }) => appendAuditLog(tx, {
  caseId: caseRecord.id, entityType: 'bitrix_deal_document', entityId: String(share.id), action,
  actorType: automation ? 'system' : 'admin', actorId: adminId, source: automation ? 'document_auto_share' : 'admin_portal', reasonCode: code,
  afterData: { caseId: caseRecord.id, caseReference: caseRecord.referenceNumber, shareId: share.id, ...sourceIds(share), status: share.status },
  correlationId: `share:${share.id}`, idempotencyKey: `${action}:share:${share.id}:${share.tryCount}`,
});

const eventData = (kind, share, caseRecord, tryNumber) => ({
  eventType: kind === 'attach' ? store.ATTACH_EVENT : store.REMOVE_EVENT,
  entityType: store.ENTITY_TYPE,
  entityId: store.entityOf(share.id, kind, tryNumber),
  caseId: caseRecord.id,
  idempotencyKey: kind === 'attach' ? store.attachKey(share.id, tryNumber) : store.removeKey(share.id, tryNumber),
  payload: { shareId: share.id, caseId: caseRecord.id, tryNumber },
  status: 'pending',
  nextAttemptAt: new Date(),
});

// ---- authorize ----------------------------------------------------------------------------------------------------------------

// Commercial only: safeguards for a NEW share, before the stored file is opened: whose it is, that the request may share, and (outside production) the test marker.
function assertShareable({ caseRecord, request, link, kind, document, env }) {
  const record = { ...caseRecord, serviceRequest: request };
  if (documentOwnershipProblem({ caseRecord: record, link, kind, document })) throw httpError(409, 'This document cannot be shared: its owner could not be verified.', 'ownership_unverified');
  if (shareEligibilityProblem({ caseRecord: record, link, document })) throw httpError(409, 'This request cannot share documents with Bitrix24.', 'not_eligible');
  if (testMarkerProblem(request.patientName, env)) throw httpError(409, 'Outside production only E2E-TEST records may be shared with Bitrix24.', 'test_marker_required');
}

// Commercial only: the same file content on this Deal, whichever document brought it (a patient who uploads one report twice): a live share is returned as it is; for the
// automation a revoked one also counts, so content an Admin withdrew does not come back as a "new" document. null = this content has not been shared.
async function shareOfSameContent(tx, { link, sha256, auto }) {
  const shares = await tx.bitrixDealDocument.findMany({ where: { dealLinkId: link.id, sha256 }, orderBy: { id: 'asc' } });
  const live = shares.find((s) => s.status !== 'revoked');
  if (live) return { share: live, alreadyAuthorized: true, duplicateContent: true };
  return auto && shares.length ? { share: shares[shares.length - 1], alreadyAuthorized: true, revoked: true, duplicateContent: true } : null;
}

// The file must exist, match its checksum, and REALLY be a PDF or an image (its own bytes decide, not its name or declared type).
async function readShareableFile(readFile, source) {
  const buffer = await readFile(source);
  const detectedType = detectFileType(buffer);
  if (!detectedType) throw httpError(409, `Only ${SHAREABLE_TYPES.join(', ').toUpperCase()} files can be shared.`, 'unsupported_type');
  return { detectedType, byteCount: buffer.length };
}

// HMR automatic authorization boundary: switch must be explicitly enabled, documents_share capability must be active,
// supplied adminId must match the configured HMR auto-share Admin ID, and that Admin must be revalidated as active.
async function assertMortalAutomationAuthorized(tx, { request, adminId, env }) {
  if (!isMortalDocumentAutoShareRequested(env)) {
    throw httpError(409, 'Human Mortal Remains automatic document sharing is switched off.', 'automation_not_allowed');
  }
  if (!serviceCapabilityStatus(request.serviceKey, 'documents_share', env).allowed) {
    throw httpError(409, 'Human Mortal Remains document sharing is switched off.', 'sharing_disabled');
  }
  const configuredAdminId = mortalDocumentAutoShareAdminId(env);
  if (configuredAdminId === null) {
    throw httpError(409, 'Human Mortal Remains automatic document sharing admin is not configured.', 'automation_admin_invalid');
  }
  const suppliedAdminId = Number(adminId);
  if (!Number.isInteger(suppliedAdminId) || suppliedAdminId !== configuredAdminId) {
    throw httpError(409, 'Supplied adminId does not match the configured HMR automatic sharing admin.', 'automation_admin_mismatch');
  }
  const blocked = await adminProblem({ prisma: tx, now: () => new Date() }, configuredAdminId);
  if (blocked) {
    throw httpError(409, 'The configured HMR automatic sharing admin is not active.', blocked);
  }
}

// HHC automatic authorization boundary, the same shape as HMR's: its own switch, capability and configured, active Admin.
async function assertHomecareAutomationAuthorized(tx, { request, adminId, env }) {
  if (!isHomecareDocumentAutoShareRequested(env)) throw httpError(409, 'Home Healthcare automatic document sharing is switched off.', 'automation_not_allowed');
  if (!serviceCapabilityStatus(request.serviceKey, 'documents_share', env).allowed) throw httpError(409, 'Home Healthcare document sharing is switched off.', 'sharing_disabled');
  const configuredAdminId = homecareDocumentAutoShareAdminId(env);
  if (configuredAdminId === null) throw httpError(409, 'Home Healthcare automatic document sharing admin is not configured.', 'automation_admin_invalid');
  if (homecareDocumentAutoShareFrom(env) === null) throw httpError(409, 'Home Healthcare automatic document sharing has no valid activation cutoff.', 'activation_cutoff_missing_or_invalid');
  if (Number(adminId) !== configuredAdminId) throw httpError(409, 'Supplied adminId does not match the configured HHC automatic sharing admin.', 'automation_admin_mismatch');
  const blocked = await adminProblem({ prisma: tx, now: () => new Date() }, configuredAdminId);
  if (blocked) throw httpError(409, 'The configured HHC automatic sharing admin is not active.', blocked);
}

// HHC: a second document record with content this Deal already has (live or revoked) gets no share and no upload, but leaves its own audit record, once.
// Called under the request's row lock, so the check and the write cannot race.
async function auditSkippedDuplicate(tx, { caseRecord, document, share, adminId }) {
  if (share.sourceCaseDocumentId === document.id) return;
  const action = 'bitrix.deal.document.duplicate_skipped';
  const idempotencyKey = `${action}:share:${share.id}:document:${document.id}`;
  const entity = { entityType: 'bitrix_deal_document', entityId: String(share.id) };
  // All three columns of the unique index (entityType, entityId, idempotencyKey): the key alone is not indexed.
  if (await tx.auditLog.findFirst({ where: { ...entity, idempotencyKey }, select: { id: true } })) return;
  await appendAuditLog(tx, {
    caseId: caseRecord.id, ...entity, action,
    actorType: 'system', actorId: adminId, source: 'document_auto_share', reasonCode: share.status === 'revoked' ? 'duplicate_of_revoked' : 'duplicate_content',
    afterData: { caseId: caseRecord.id, caseReference: caseRecord.referenceNumber, shareId: share.id, sourceCaseDocumentId: document.id, status: share.status },
    correlationId: `share:${share.id}`, idempotencyKey,
  });
}

// Commercial Stretcher / Wheelchair and Home Healthcare (a "Medical Report") and Human Mortal Remains (a "Supporting Document"): the source is a document of THIS Case (a `documents` row). There is no document review: a clean scan is
// required. New sharing needs the Commercial documents switch; an existing share is returned as it is, and the automation never re-shares a revoked one.
async function authorizeCaseDocument(tx, { request, caseRecord, link, documentId, adminId, readFile, auto, env }) {
  // Human Mortal Remains automatic sharing requires its own explicit switch, matching configured Admin ID, active Admin revalidation, and documents_share capability.
  if (auto && isMortalDealKey(request.serviceKey)) await assertMortalAutomationAuthorized(tx, { request, adminId, env });
  const homecare = isHomecareDealKey(request.serviceKey);
  // Home Healthcare is shared automatically only: there is no Admin authorization of its documents.
  if (homecare && !auto) throw httpError(409, 'Home Healthcare documents are shared automatically only.', 'manual_sharing_not_supported');
  if (homecare) await assertHomecareAutomationAuthorized(tx, { request, adminId, env });
  const document = await tx.document.findFirst({ where: { id: documentId, caseId: caseRecord.id } });
  if (!document) throw httpError(404, 'Document not found');
  const last = await tx.bitrixDealDocument.findFirst({ where: { dealLinkId: link.id, sourceCaseDocumentId: document.id }, orderBy: { generation: 'desc' } });
  if (last && last.status !== 'revoked') return { share: last, alreadyAuthorized: true };
  if (auto && last) return { share: last, alreadyAuthorized: true, revoked: true };

  const mortal = isMortalDealKey(request.serviceKey);
  if (!serviceCapabilityStatus(request.serviceKey, 'documents_share', env).allowed) throw httpError(409, mortal ? 'Human Mortal Remains document sharing is switched off.' : 'Commercial document sharing is switched off.', 'sharing_disabled');
  if (document.type !== shareableDocumentType(request.serviceKey)) throw httpError(409, mortal ? 'Only a supporting document can be shared.' : 'Only a medical report can be shared.', 'document_type_not_allowed');
  if (document.scanStatus !== 'clean' || !document.sha256) throw httpError(409, 'Only a document whose virus scan is clean can be shared.', 'document_not_clean');
  assertShareable({ caseRecord, request, link, kind: 'case', document, env });
  // HHC: a report uploaded before the activation cutoff is never shared automatically.
  if (homecare && !(new Date(document.uploadedAt) >= homecareDocumentAutoShareFrom(env))) throw httpError(409, 'This report was uploaded before Home Healthcare automatic sharing was activated.', 'document_before_activation_cutoff');
  // Commercial returns the share of the same CONTENT, whichever document brought it. HMR never does: a share belongs to ITS OWN source document (the Admin authorized
  // that document, and revoke / audit / the portal all follow sourceCaseDocumentId), so a second document with identical bytes gets its own share. The worker still
  // uploads the content once: it ends the later share as duplicate_content_on_deal when the same content is already attached to the Deal.
  const duplicate = mortal ? null : await shareOfSameContent(tx, { link, sha256: document.sha256, auto });
  if (duplicate) {
    if (homecare || isGroundDealKey(request.serviceKey) || isMarineDealKey(request.serviceKey)) await auditSkippedDuplicate(tx, { caseRecord, document, share: duplicate.share, adminId });
    return duplicate;
  }

  const stored = { storageKey: keyFromStoredReference(document.fileUrl), sizeBytes: document.fileSizeBytes, sha256: document.sha256 };
  const { detectedType, byteCount } = await readShareableFile(readFile, stored);
  const generation = last ? last.generation + 1 : 1;
  const share = await tx.bitrixDealDocument.create({
    data: {
      dealLinkId: link.id, sourceCaseDocumentId: document.id, generation, sha256: document.sha256, sizeBytes: document.fileSizeBytes || byteCount, detectedType,
      shareToken: `HC-C${document.id}G${generation}-${String(document.sha256).slice(0, 8)}`,
      status: 'authorized', tryCount: 1, authorizedByAdminId: adminId,
    },
  });
  await tx.integrationOutbox.create({ data: eventData('attach', share, caseRecord, 1) });
  // request_events.document_id names a request document, so the Case document is recorded in the detail.
  await requestEvent(tx, { request, action: ACTION.DOCUMENT_SHARE_AUTHORIZED, adminId, detail: { shareId: share.id, generation, sourceCaseDocumentId: document.id }, automation: auto });
  await audit(tx, { caseRecord, share, action: 'bitrix.deal.document.authorized', adminId, code: auto ? 'share_auto_authorized' : 'share_authorized', automation: auto });
  return { share, alreadyAuthorized: false };
}

/** Admin explicitly authorizes ONE document to be attached to the Deal. Idempotent: an active share is returned as it is.
 *  `documentId` is a request document for Private Charter and a Case document for Commercial (the request's service decides).
 *  `automation: true` is passed ONLY by the automatic sharing (deal-document-auto-share.js): a clean scan alone is enough (Admin review is not required, a
 *  rejected document is still refused), the Case document need not exist yet, and a document whose earlier share was REVOKED is never shared again. */
async function authorizeShare({ requestId, documentId, adminId, readFile = readVerifiedFile, automation = false, env = process.env }) {
  const auto = automation === true;
  const rid = numericId(requestId, 'The request');
  const did = numericId(documentId, 'The document');
  return prisma.$transaction(async (tx) => {
    const { request, caseRecord, link } = await lockShareableRequest(tx, rid);
    if (isCaseDocumentDealKey(request.serviceKey)) return authorizeCaseDocument(tx, { request, caseRecord, link, documentId: did, adminId, readFile, auto, env });
    const document = await tx.requestDocument.findFirst({ where: { id: did, serviceRequestId: request.id } });
    if (!document) throw httpError(404, 'Document not found');
    if (document.scanStatus !== 'clean') throw httpError(409, 'Only a document whose virus scan is clean can be shared.', 'document_not_clean');
    if (auto ? document.reviewStatus === 'rejected' : document.reviewStatus !== 'approved') throw httpError(409, auto ? 'A rejected document is never shared.' : 'Only an approved document can be shared.', auto ? 'document_rejected' : 'document_not_approved');
    if (document.supersededAt) throw httpError(409, 'This document was replaced by a newer one.', 'document_superseded');
    if (!auto && document.caseDocumentId == null) throw httpError(409, 'The document is not part of the Case yet.', 'not_in_case');

    const last = await tx.bitrixDealDocument.findFirst({ where: { dealLinkId: link.id, requestDocumentId: document.id }, orderBy: { generation: 'desc' } });
    if (last && last.status !== 'revoked') return { share: last, alreadyAuthorized: true };
    if (auto && last) return { share: last, alreadyAuthorized: true, revoked: true }; // an Admin revoked it: the automation never undoes that

    const { detectedType } = await readShareableFile(readFile, document);

    const generation = last ? last.generation + 1 : 1;
    const share = await tx.bitrixDealDocument.create({
      data: {
        dealLinkId: link.id, requestDocumentId: document.id, caseDocumentId: document.caseDocumentId ?? null, generation,
        sha256: document.sha256, sizeBytes: document.sizeBytes, detectedType,
        shareToken: `HC-D${document.id}G${generation}-${String(document.sha256).slice(0, 8)}`,
        status: 'authorized', tryCount: 1, authorizedByAdminId: adminId,
      },
    });
    await tx.integrationOutbox.create({ data: eventData('attach', share, caseRecord, 1) });
    await requestEvent(tx, { request, documentId: document.id, action: ACTION.DOCUMENT_SHARE_AUTHORIZED, adminId, detail: { shareId: share.id, generation }, automation: auto });
    await audit(tx, { caseRecord, share, action: 'bitrix.deal.document.authorized', adminId, code: auto ? 'share_auto_authorized' : 'share_authorized', automation: auto });
    return { share, alreadyAuthorized: false };
  });
}

// ---- revoke -------------------------------------------------------------------------------------------------------------------

async function shareOfRequest(tx, caseRecord, shareId) {
  const share = await tx.bitrixDealDocument.findUnique({ where: { id: shareId } });
  if (!share || share.dealLinkId !== caseRecord.bitrixDealLink.id) throw httpError(404, 'Share not found');
  return share;
}

/** Admin revokes a share: the worker removes the Bitrix attachment; the HumanCare original and the audit history stay. */
async function revokeShare({ requestId, shareId, adminId, reason }) {
  const rid = numericId(requestId, 'The request');
  const sid = numericId(shareId, 'The share');
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length < REASON_MIN || text.length > REASON_MAX) throw httpError(400, `A reason of ${REASON_MIN} to ${REASON_MAX} characters is required.`, 'reason_required');
  return prisma.$transaction(async (tx) => {
    const { request, caseRecord } = await lockShareableRequest(tx, rid);
    const share = await shareOfRequest(tx, caseRecord, sid);
    if (share.status === 'revoking' || share.status === 'revoked') return { share, alreadyRevoked: true };
    if (!REVOCABLE.includes(share.status)) throw httpError(409, `A share that is ${share.status} cannot be revoked; retry it first.`, 'share_not_revocable');
    const tryNumber = share.tryCount + 1;
    const updated = await tx.bitrixDealDocument.update({
      where: { id: share.id },
      data: { status: 'revoking', revokedByAdminId: adminId, revokeReason: text, attempts: 0, tryCount: tryNumber, lastError: null },
    });
    await tx.integrationOutbox.create({ data: eventData('remove', share, caseRecord, tryNumber) });
    await requestEvent(tx, { request, documentId: share.requestDocumentId, action: ACTION.DOCUMENT_SHARE_REVOKED, adminId, detail: { shareId: share.id } });
    await audit(tx, { caseRecord, share: { ...updated, tryCount: tryNumber }, action: 'bitrix.deal.document.revocation_requested', adminId, code: 'share_revoked' });
    return { share: updated, alreadyRevoked: false };
  });
}

// ---- retry (the Admin side of the escalation) -----------------------------------------------------------------------------------

// HHC: a recorded integrity failure is final. "file:storage_unavailable" is an outage, not a finding about the file, so it may be tried again (and is verified first).
// The Admin Portal applies the same rule (cases/homecareShares.mjs).
const isIntegrityFailure = (code) => code === 'checksum_changed' || (code.startsWith('file:') && code !== 'file:storage_unavailable');

// HHC, before an upload is queued again: the ORIGINAL report must still be there and still be the file that was queued. A removal sends no file, so it is not checked.
async function assertHomecareOriginalIntact(tx, { caseRecord, share, readFile }) {
  if (isIntegrityFailure(String(share.lastError || ''))) {
    throw httpError(409, 'This report failed a file integrity check, so it cannot be retried.', 'integrity_failure_not_retryable');
  }
  const document = await tx.document.findFirst({ where: { id: share.sourceCaseDocumentId, caseId: caseRecord.id } });
  if (!document) throw httpError(409, 'The original report is no longer available, so it cannot be retried.', 'file_missing');
  if (!document.sha256 || document.sha256 !== share.sha256) throw httpError(409, 'The stored report no longer matches what was queued, so it cannot be retried.', 'checksum_changed');
  // Reads the stored bytes: they must be present, match the checksum and really be a PDF or an image.
  await readShareableFile(readFile, { storageKey: keyFromStoredReference(document.fileUrl), sizeBytes: document.fileSizeBytes, sha256: document.sha256 });
}

/** Admin retries a share that failed for good (attach or removal). A new event with a new key; the attempts start again. */
async function retryShare({ requestId, shareId, adminId, readFile = readVerifiedFile }) {
  const rid = numericId(requestId, 'The request');
  const sid = numericId(shareId, 'The share');
  return prisma.$transaction(async (tx) => {
    const { request, caseRecord } = await lockShareableRequest(tx, rid);
    const share = await shareOfRequest(tx, caseRecord, sid);
    if (share.status !== 'failed' && share.status !== 'revoke_failed') throw httpError(409, 'Only a failed share can be retried.', 'share_not_retryable');
    const kind = share.status === 'failed' ? 'attach' : 'remove';
    if (kind === 'attach' && isHomecareDealKey(request.serviceKey)) await assertHomecareOriginalIntact(tx, { caseRecord, share, readFile });
    const tryNumber = share.tryCount + 1;
    const updated = await tx.bitrixDealDocument.update({
      where: { id: share.id }, data: { status: kind === 'attach' ? 'authorized' : 'revoking', attempts: 0, tryCount: tryNumber, lastError: null },
    });
    await tx.integrationOutbox.create({ data: eventData(kind, share, caseRecord, tryNumber) });
    await requestEvent(tx, { request, documentId: share.requestDocumentId, action: ACTION.DOCUMENT_SHARE_RETRIED, adminId, detail: { shareId: share.id, kind } });
    await audit(tx, { caseRecord, share: { ...updated, tryCount: tryNumber }, action: 'bitrix.deal.document.retried', adminId, code: `retry_${kind}` });
    return { share: updated };
  });
}

// ---- list (Admin-visible status) -------------------------------------------------------------------------------------------------

/** The shares of a request's Case with their status, attempts and last error code; `needsAttention` marks the ones a person must look at. */
async function listShares(requestId) {
  const rid = numericId(requestId, 'The request');
  const shares = await prisma.bitrixDealDocument.findMany({
    where: { dealLink: { case: { serviceRequestId: rid } } }, select: SHARE_SELECT, orderBy: { id: 'asc' },
  });
  return shares.map((share) => ({ ...share, needsAttention: NEEDS_ATTENTION.includes(share.status) || (share.status === 'authorized' && HELD_REASON.test(share.lastError || '')) }));
}

module.exports = { authorizeShare, revokeShare, retryShare, listShares, SHARE_SELECT, NEEDS_ATTENTION, REVOCABLE };
