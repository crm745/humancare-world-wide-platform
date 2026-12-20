// Dedicated Admin action to mark a Teleconsultation Case as "Medical review cleared".
// Uses existing CaseStageEvent + AuditLog with an idempotencyKey — no schema changes required.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { isTeleSpaKey } = require('../bitrix/bitrix-config');
const { appendAuditLog } = require('../../common/audit/business-audit');

const MEDICAL_REVIEW_CLEARED_STAGE = 'medical_review_cleared';
const CLOSED_CASE_STATUSES = new Set(['completed', 'cancelled']);
const ALLOWED_ADMIN_ROLES = new Set(['admin', 'superadmin']);

function httpError(statusCode, message, publicCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (publicCode) err.publicCode = publicCode;
  return err;
}

async function clearTeleMedicalReview({ caseId, adminId, adminRole }, deps = {}) {
  const prisma = deps.prisma || defaultPrisma;
  const admin = Number(adminId);
  if (!Number.isInteger(admin) || admin < 1) throw httpError(401, 'Invalid admin session', 'admin_required');
  const role = typeof adminRole === 'string' ? adminRole.trim().toLowerCase() : '';
  if (!ALLOWED_ADMIN_ROLES.has(role)) throw httpError(403, 'Admin role required', 'admin_role_required');

  const idText = String(caseId);
  if (!/^[1-9]\d{0,9}$/.test(idText)) throw httpError(404, 'Case not found', 'case_not_found');
  const id = Number(idText);
  const idemKey = `tele.medical_review_cleared:${id}`;

  return prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw`SELECT id, status FROM cases WHERE id = ${id} FOR UPDATE`;
    if (!locked) throw httpError(404, 'Case not found', 'case_not_found');

    const caseRecord = await tx.case.findUnique({
      where: { id },
      include: { serviceRequest: true },
    });
    if (!caseRecord) throw httpError(404, 'Case not found', 'case_not_found');
    if (!caseRecord.serviceRequest || !isTeleSpaKey(caseRecord.serviceRequest.serviceKey)) {
      throw httpError(400, 'Medical review clearance is only available for Teleconsultation cases.', 'not_teleconsultation');
    }
    if (CLOSED_CASE_STATUSES.has(locked.status)) {
      throw httpError(409, 'Closed or cancelled cases cannot be updated.', 'case_closed');
    }

    const existing = await tx.caseStageEvent.findFirst({
      where: { caseId: id, idempotencyKey: idemKey },
    });
    if (existing) {
      return {
        alreadyCleared: true,
        caseId: id,
        stage: existing.stage,
        clearedAt: existing.occurredAt ? new Date(existing.occurredAt).toISOString() : null,
        clearedByAdminId: existing.actorId || null,
      };
    }

    const event = await tx.caseStageEvent.create({
      data: {
        caseId: id,
        stage: MEDICAL_REVIEW_CLEARED_STAGE,
        note: 'Medical review cleared by Admin.',
        previousStage: locked.status,
        actorType: 'admin',
        actorId: String(admin),
        source: 'admin_portal',
        reasonCode: MEDICAL_REVIEW_CLEARED_STAGE,
        idempotencyKey: idemKey,
      },
    });

    await appendAuditLog(tx, {
      caseId: id,
      entityType: 'case',
      entityId: id,
      action: 'tele.medical_review_cleared',
      actorType: 'admin',
      actorId: String(admin),
      actorRole: role,
      source: 'admin_portal',
      reasonCode: MEDICAL_REVIEW_CLEARED_STAGE,
      afterData: {
        caseId: id,
        caseReference: caseRecord.referenceNumber,
        serviceKey: caseRecord.serviceRequest.serviceKey,
      },
      correlationId: `tele-medical-review:${id}`,
      idempotencyKey: idemKey,
    });

    return {
      alreadyCleared: false,
      caseId: id,
      stage: event.stage,
      clearedAt: event.occurredAt ? new Date(event.occurredAt).toISOString() : null,
      clearedByAdminId: event.actorId || String(admin),
    };
  });
}

module.exports = {
  clearTeleMedicalReview,
  MEDICAL_REVIEW_CLEARED_STAGE,
};
