// What an Admin may SEE about Ground Ambulance (GA) automatic document sharing beyond the share rows themselves (GET /admin/requests/:id/shares). Read only:
// nothing here authorizes, shares, retries or revokes. Identifiers, codes and times only: never a file name, path, checksum, token or anything from a report.
const { prisma } = require('../../db/prisma');
const { GROUND_SERVICE_KEY } = require('./bitrix-config');
const { groundAutoShareGate, REFUSAL_ENTITY, REFUSED_ACTION, FAILING_ACTION } = require('./ga-document-auto-share');

const DUPLICATE_ACTION = 'bitrix.deal.document.duplicate_skipped';
const RANK = { refused: 3, duplicate: 2, failing: 1 };
const STATE_OF = { [REFUSED_ACTION]: 'refused', [DUPLICATE_ACTION]: 'duplicate', [FAILING_ACTION]: 'failing' };

/** `shares` as listShares returned them for this request. -> null for any other service, else { sharing: { active, reason }, notShared: [] }. */
async function groundShareStatus(requestId, shares, env = process.env) {
  const rid = Number(requestId);
  const request = await prisma.serviceRequest.findUnique({ where: { id: rid }, select: { serviceKey: true, case: { select: { id: true } } } });
  if (!request || request.serviceKey !== GROUND_SERVICE_KEY) return null;

  const gate = await groundAutoShareGate({ prisma, env, now: () => new Date() });
  const sharing = { active: gate.ok, reason: gate.ok ? null : gate.code };
  if (!request.case) return { sharing, notShared: [] };

  const rows = await prisma.auditLog.findMany({
    where: {
      caseId: request.case.id,
      OR: [{ entityType: REFUSAL_ENTITY, action: { in: [REFUSED_ACTION, FAILING_ACTION] } }, { entityType: 'bitrix_deal_document', action: DUPLICATE_ACTION }],
    },
    orderBy: { id: 'asc' },
    select: { action: true, entityId: true, reasonCode: true, afterData: true, occurredAt: true },
  });
  const shared = new Set(shares.map((share) => share.sourceCaseDocumentId));
  const byDocument = new Map();
  for (const row of rows) {
    const state = STATE_OF[row.action];
    const duplicate = state === 'duplicate';
    const documentId = Number(duplicate ? row.afterData && row.afterData.sourceCaseDocumentId : row.entityId);
    if (!state || !Number.isInteger(documentId) || documentId < 1 || shared.has(documentId)) continue;
    const held = byDocument.get(documentId);
    if (held && RANK[held.state] > RANK[state]) continue;
    byDocument.set(documentId, {
      sourceCaseDocumentId: documentId, state, reasonCode: row.reasonCode, recordedAt: row.occurredAt, ...(duplicate && { shareId: Number(row.entityId) }),
    });
  }
  return { sharing, notShared: [...byDocument.values()] };
}

module.exports = { groundShareStatus };
