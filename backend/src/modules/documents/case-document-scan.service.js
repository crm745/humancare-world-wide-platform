// Retry scanner for deferred `documents` rows (non-review patient uploads where ClamAV was temporarily unavailable).
// Reuses SCAN_RETRY backoff/lease configuration from request-review.config.js, ClamAV readiness & scanning from
// integrations/clamav/clamav.js, and post-clean Bitrix / Homecare hooks. Never touches historical rows (sha256 NULL).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MAX_UPLOAD_BYTES } = require('../../storage/ingest');
const { prisma: defaultPrisma } = require('../../db/prisma');
const clamav = require('../../integrations/clamav/clamav');
const { storageFor } = require('../../storage');
const { keyFromStoredReference } = require('../../storage/keys');
const { StorageError, isNotFound } = require('../../storage/errors');
const { moveToQuarantine, isS3Mode } = require('../../storage/quarantine');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { hashFile } = require('../request-review/request-review.files');
const { SCAN_RETRY, scanBackoffMs, isStorageErrorCode } = require('../request-review/request-review.config');
const { PENDING, CLEAN, INFECTED, ERROR, FAILED, isScanClean } = require('./document-scan');
const { stageObject, releaseStaged } = require('./object-staging');
const { isMortalRequestKey } = require('../requests/mortal-remains.validation');
const { isMortalDealKey, isGroundDealKey, isMvtSpaKey } = require('../bitrix/bitrix-config');
const { sendMedicalReportToBitrix } = require('../bitrix/bitrix.service');
const { leadInputFromRequest, commentWithReports } = require('../bitrix/bitrix-lead');
const { afterMortalScanClean } = require('../bitrix/hmr-document-auto-share');
const { afterGroundScanClean } = require('../bitrix/ga-document-auto-share');
const { afterMvtScanClean } = require('../bitrix/mvt-document-auto-share');
const { afterHomecareUpload } = require('../bitrix/hhc-document-auto-share');
const { afterMarineUpload } = require('../bitrix/marine-document-auto-share');
const { markHomecareApprovedIfReady } = require('../requests/homecare-approval');
const { markMarineApprovedIfReady } = require('../requests/marine-approval');
const { QUARANTINE_DIR, QUARANTINE_DIR_MODE, QUARANTINE_FILE_MODE } = require('./legacy-scan');

const clip = (text, max) => (text == null ? null : String(text).slice(0, max));

async function claimCaseDocumentScan(db, documentId, { clock = Date.now } = {}) {
  const now = clock();
  const leaseUntil = new Date(now + SCAN_RETRY.leaseMs);
  const { count } = await db.document.updateMany({
    where: {
      id: documentId,
      sha256: { not: null },
      scanStatus: { in: [PENDING, ERROR] },
      OR: [{ scanNextAttemptAt: null }, { scanNextAttemptAt: { lte: new Date(now) } }],
    },
    data: { scanStatus: PENDING, scanNextAttemptAt: leaseUntil, scanAttempts: { increment: 1 } },
  });
  if (count !== 1) return { claimed: false, document: await db.document.findUnique({ where: { id: documentId } }) };
  const document = await db.document.findUnique({ where: { id: documentId } });
  return { claimed: true, document, attempts: document.scanAttempts };
}

async function recordQuarantineFailure(db, document) {
  try {
    await appendAuditLog(db, {
      caseId: document.caseId,
      entityType: 'document',
      entityId: String(document.id),
      action: 'case_document_quarantine_failed',
      actorType: 'system',
      source: 'scan_worker',
      reasonCode: 'quarantine_failed',
      afterData: { sourceCaseDocumentId: document.id, status: INFECTED },
    });
  } catch (auditErr) {
    console.error(`[scan] could not write quarantine failure audit for document ${document.id}: ${auditErr && auditErr.message}`);
  }
}

async function quarantineCaseDocument(db, document, key, adapter, signature) {
  if (isS3Mode()) {
    try {
      await moveToQuarantine({
        from: adapter,
        key,
        sha256: document.sha256,
        source: 'case-document-scan',
        recordId: document.id,
        signature,
      });
    } catch (err) {
      console.error(`[scan] infected case document ${document.id} could not be moved to S3 quarantine (${err && err.code}); remains blocked by infected status.`);
      await recordQuarantineFailure(db, document);
    }
    return;
  }
  const localPath = adapter.pathOf ? adapter.pathOf(key) : null;
  if (!localPath) return;
  try {
    await fs.promises.mkdir(QUARANTINE_DIR, { recursive: true, mode: QUARANTINE_DIR_MODE });
    const target = path.join(QUARANTINE_DIR, path.basename(localPath));
    await fs.promises.rename(localPath, target);
    await fs.promises.chmod(QUARANTINE_DIR, QUARANTINE_DIR_MODE).catch(() => undefined);
    await fs.promises.chmod(target, QUARANTINE_FILE_MODE).catch(() => undefined);
  } catch (err) {
    console.error(`[scan] infected case document ${document.id} could not be moved to local quarantine (${err && err.code}); remains blocked by infected status.`);
    await recordQuarantineFailure(db, document);
  }
}

async function runPostCleanHooks(db, document) {
  if (!document || !document.caseId) return;
  const caseRecord = await db.case.findUnique({
    where: { id: document.caseId },
    include: { serviceRequest: true },
  });
  const request = caseRecord && caseRecord.serviceRequest;
  if (!request) return;

  const mortal = isMortalRequestKey(request.serviceKey);
  if (!mortal && request.bitrixLeadId) {
    const reports = await db.document.findMany({
      where: { caseId: caseRecord.id, type: 'Medical Report' },
      orderBy: { uploadedAt: 'asc' },
    });
    const user = request.userId ? await db.user.findUnique({ where: { id: request.userId } }) : null;
    const comments = commentWithReports(
      leadInputFromRequest(request, user).comments,
      reports.filter(isScanClean).map((r) => r.name),
    );
    await sendMedicalReportToBitrix(request.bitrixLeadId, document, { comments });
  }
  if (isMortalDealKey(request.serviceKey)) {
    await afterMortalScanClean({ requestId: request.id, documentId: document.id }).catch(() => undefined);
  }
  if (isGroundDealKey(request.serviceKey)) {
    await afterGroundScanClean({ requestId: request.id, documentId: document.id }).catch(() => undefined);
  }
  if (isMvtSpaKey(request.serviceKey)) {
    await afterMvtScanClean({ requestId: request.id, documentId: document.id }).catch(() => undefined);
  }
  if (request.serviceKey === 'homecare') {
    await afterHomecareUpload({ requestId: request.id }).catch(() => undefined);
  }
  if (request.serviceKey === 'marine') {
    await afterMarineUpload({ requestId: request.id }).catch(() => undefined);
  }
}

async function attemptCaseDocumentScan(documentId, { prisma = defaultPrisma, scanner, streamScanner, health, clock = Date.now, rng = Math.random } = {}) {
  const scan = scanner || clamav.scanFile;
  const isScannerUp = health || (scanner ? async () => true : clamav.isReady);
  if (!scanner && !health && !(await isScannerUp())) {
    return { document: await prisma.document.findUnique({ where: { id: documentId } }), scannerDown: true };
  }

  const claim = await claimCaseDocumentScan(prisma, documentId, { clock });
  if (!claim.claimed) return { document: claim.document, scannerDown: false };
  const { document, attempts } = claim;

  const key = keyFromStoredReference(document.fileUrl);
  const adapter = storageFor(key);
  const localPath = adapter.pathOf ? adapter.pathOf(key) : null;
  let staged = null;
  let verdict;
  try {
    let targetPath = localPath;
    if (!targetPath) {
      staged = await stageObject(adapter, key, { tempDir: os.tmpdir(), maxBytes: MAX_UPLOAD_BYTES });
      targetPath = staged.file;
    }
    const before = await hashFile(targetPath);
    if (!document.sha256 || before !== document.sha256) {
      verdict = { status: 'failed', permanent: true, detail: 'the stored file does not match its upload checksum' };
    } else {
      verdict = streamScanner
        ? await streamScanner((await adapter.download(key)).stream)
        : await scan(targetPath);
      if (verdict && verdict.status === CLEAN) {
        const after = await hashFile(targetPath);
        if (after !== before) {
          verdict = { status: 'failed', permanent: true, detail: 'the file changed while it was being scanned' };
        }
      }
    }
  } catch (err) {
    if (isNotFound(err) || (err && err.code === 'ENOENT')) {
      verdict = { status: 'failed', permanent: true, detail: 'the stored file is missing' };
    } else if (err instanceof StorageError || isStorageErrorCode(err && err.code)) {
      verdict = { status: 'error', storage: true, detail: `the stored object could not be read (${(err && err.code) || 'storage_error'})` };
    } else {
      verdict = { status: 'error', detail: `the scan could not be completed (${(err && (err.code || err.message)) || 'unknown'})` };
    }
  } finally {
    if (staged) await releaseStaged(staged).catch(() => undefined);
  }

  const definite = verdict && (verdict.status === CLEAN || verdict.status === INFECTED);
  let status = definite ? verdict.status : verdict && verdict.permanent ? FAILED : ERROR;
  let detail = clip(
    status === INFECTED
      ? verdict.signature
      : status === CLEAN
        ? (verdict.detail || (!scanner && clamav.lastSummary())) || null
        : verdict && verdict.detail,
    255,
  );

  const now = clock();
  const at = new Date(now);
  let savedAttempts = attempts;
  let nextAttemptAt = null;
  let scannerDown = false;

  if (status === ERROR) {
    const storageProblem = Boolean(verdict && verdict.storage);
    scannerDown = storageProblem ? false : !(await isScannerUp());
    if (storageProblem) {
      savedAttempts = Math.max(0, attempts - 1);
      nextAttemptAt = new Date(now + SCAN_RETRY.storageRecheckMs);
    } else if (scannerDown) {
      savedAttempts = Math.max(0, attempts - 1);
      nextAttemptAt = null;
    } else if (attempts >= SCAN_RETRY.maxAttempts) {
      status = FAILED;
      detail = clip(`retries exhausted after ${attempts} attempts: ${detail || 'scan error'}`, 255);
    } else {
      nextAttemptAt = new Date(now + scanBackoffMs(attempts, { rng }));
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const { count } = await tx.document.updateMany({
      where: { id: document.id, scanStatus: PENDING, scanAttempts: attempts },
      data: {
        scanStatus: status,
        scanEngine: clamav.ENGINE || 'clamav',
        scanDetail: detail,
        scanAttempts: savedAttempts,
        scanNextAttemptAt: nextAttemptAt,
        ...(definite ? { scannedAt: at } : {}),
      },
    });
    if (count !== 1) return null;
    await appendAuditLog(tx, {
      caseId: document.caseId,
      entityType: 'document',
      entityId: String(document.id),
      action: 'case_document_scan',
      actorType: 'system',
      source: 'scan_worker',
      reasonCode: `scan_${status}`,
      afterData: { sourceCaseDocumentId: document.id, status },
    });
    if (status === CLEAN && document.caseId) {
      const caseRow = await tx.case.findUnique({
        where: { id: document.caseId },
        select: { serviceRequest: { select: { id: true, serviceKey: true } } },
      });
      if (caseRow && caseRow.serviceRequest && caseRow.serviceRequest.serviceKey === 'homecare') {
        await markHomecareApprovedIfReady(tx, caseRow.serviceRequest.id);
      }
      if (caseRow && caseRow.serviceRequest && caseRow.serviceRequest.serviceKey === 'marine') {
        await markMarineApprovedIfReady(tx, caseRow.serviceRequest.id);
      }
    }
    return tx.document.findUnique({ where: { id: document.id } });
  });

  if (updated && status === INFECTED) {
    await quarantineCaseDocument(prisma, updated, key, adapter, detail);
  }
  if (updated && status === CLEAN) {
    await runPostCleanHooks(prisma, updated);
  }
  return { document: updated || (await prisma.document.findUnique({ where: { id: document.id } })), scannerDown };
}

async function sweepPendingCaseDocuments({ prisma = defaultPrisma, limit = 25, scanner, streamScanner, health, clock = Date.now, rng } = {}) {
  const now = clock();
  const due = await prisma.document.findMany({
    where: {
      sha256: { not: null },
      scanStatus: { in: [PENDING, ERROR] },
      OR: [{ scanNextAttemptAt: null }, { scanNextAttemptAt: { lte: new Date(now) } }],
    },
    orderBy: [{ scanNextAttemptAt: 'asc' }, { id: 'asc' }],
    take: limit,
    select: { id: true },
  });
  if (!due.length) return { checked: 0, scanned: 0, failed: 0, waiting: 0, due: 0, scannerUnavailable: false };

  const isScannerUp = health || (scanner ? async () => true : clamav.isReady);
  if (!(await isScannerUp())) return { checked: 0, scanned: 0, failed: 0, waiting: due.length, due: due.length, scannerUnavailable: true };

  let checked = 0;
  let scanned = 0;
  let failed = 0;
  let scannerUnavailable = false;
  for (const { id } of due) {
    const result = await attemptCaseDocumentScan(id, { prisma, scanner, streamScanner, health, clock, ...(rng && { rng }) });
    if (result.scannerDown) {
      scannerUnavailable = true;
      break;
    }
    checked += 1;
    const finalStatus = result.document && result.document.scanStatus;
    if (finalStatus === CLEAN || finalStatus === INFECTED) scanned += 1;
    else if (finalStatus === FAILED) failed += 1;
  }
  return {
    checked,
    scanned,
    failed,
    waiting: Math.max(0, due.length - scanned - failed),
    due: due.length,
    scannerUnavailable,
  };
}

module.exports = { attemptCaseDocumentScan, sweepPendingCaseDocuments, claimCaseDocumentScan, runPostCleanHooks };
