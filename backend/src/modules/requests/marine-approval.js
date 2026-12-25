// Marine Medical Safety automatic approval gate. The request is created before its optional reports upload,
// so approval is based on the selected report count captured at submission and the clean Case documents
// actually stored after ClamAV. A failed, deferred, or unavailable scan never satisfies this gate.

const MARINE_SERVICE_KEY = 'marine';
const MEDICAL_REPORT_TYPE = 'Medical Report';
const { ensureMarineDealCreation } = require('../bitrix/deal-outbox');

/**
 * Mark a Marine request internally approved when all reports selected at submission are present
 * as clean, hash-verified Case documents. Zero expected reports approves immediately at submission.
 * Missing/null expected report count fails closed (never treated as zero).
 *
 * Always enqueues the pending Marine Deal creation event inside the same winning transaction,
 * even when BITRIX_MARINE_DEAL_ENABLED is disabled (the worker processes it once enabled).
 */
async function markMarineApprovedIfReady(db, requestOrId, caseRecord = null, now = new Date()) {
  const request = typeof requestOrId === 'object' && requestOrId !== null
    ? requestOrId
    : await db.serviceRequest.findUnique({
      where: { id: Number(requestOrId) },
      include: { case: true },
    });

  if (!request || request.serviceKey !== MARINE_SERVICE_KEY) return { approved: false, reason: 'not_marine' };
  if (request.marineApprovedAt) return { approved: true, alreadyApproved: true };

  const linkedCase = caseRecord || request.case || await db.case.findUnique({ where: { serviceRequestId: request.id } });
  if (!linkedCase || linkedCase.serviceRequestId !== request.id) return { approved: false, reason: 'case_missing' };

  const expected = request.marineExpectedReportCount;
  if (!Number.isInteger(expected) || expected < 0 || expected > 10) {
    return { approved: false, reason: 'expected_report_count_invalid' };
  }

  const cleanCount = await db.document.count({
    where: {
      caseId: linkedCase.id,
      type: MEDICAL_REPORT_TYPE,
      scanStatus: 'clean',
      sha256: { not: null },
    },
  });
  if (cleanCount < expected) return { approved: false, reason: 'reports_pending', expected, cleanCount };

  // Compare-and-set: two simultaneous final uploads can both observe the count, but only one
  // transaction updates marineApprovedAt and enqueues the Deal link + outbox event.
  const changed = await db.serviceRequest.updateMany({
    where: { id: request.id, serviceKey: MARINE_SERVICE_KEY, marineApprovedAt: null },
    data: { marineApprovedAt: now },
  });
  if (changed.count === 1) {
    await ensureMarineDealCreation(db, linkedCase, { ...request, marineApprovedAt: now });
    return { approved: true, alreadyApproved: false, expected, cleanCount };
  }
  const latest = await db.serviceRequest.findUnique({ where: { id: request.id }, select: { marineApprovedAt: true } });
  return latest && latest.marineApprovedAt
    ? { approved: true, alreadyApproved: true, expected, cleanCount }
    : { approved: false, reason: 'approval_race_lost', expected, cleanCount };
}

module.exports = { MARINE_SERVICE_KEY, MEDICAL_REPORT_TYPE, markMarineApprovedIfReady };
