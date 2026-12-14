// Home Healthcare (Category 22): records the patient's tracking milestones from the Deal's stage. HHC-only, built like hmr-stage-sync.js; the Private Charter /
// Commercial inbound processor never sees an HHC link.
//
// WHAT IT DOES: while BITRIX_HOMECARE_STAGE_SYNC_ENABLED is on (and the HHC Deal and master switches are), every pass reads a few linked HHC Deals that have not yet
// reached Case Completed (one crm.deal.get each, sequential, stopping after MAX_CONSECUTIVE_FAILURES uncertain reads in a row). For a Deal that is verifiably THIS Case's
// Deal and sits in a stage with a `milestone` (bitrix-profiles.js HOMECARE_STAGES), it records ONE stage event per milestone per Case, with an audit entry. The app's
// tracking is cumulative over those events, so a later stage includes the earlier ones (a Deal first seen at Confirmed or Activate needs no earlier event)
// and a Deal moved back never takes a milestone away. No event is made up for a stage the Deal was not seen in, so a skipped step has no invented time.
//
// WHAT IT NEVER DOES: write to Bitrix24 (getDeal only); change a Case's or request's status, closedAt or stage version (a completed Case would stop an invoice being paid:
// this sync is for tracking only); touch quotations, invoices, payments or documents; notify the patient; record anything for a cancelled Case or request.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { HOMECARE_SERVICE_KEY, HOMECARE_STAGE_SYNC_FLAG, dealFlagState } = require('./bitrix-config');
const { dealServiceStatus } = require('./deal-services');
const { HOMECARE_PROFILE, HOMECARE_STAGES, PROFILE_HHC, lookupActualStage } = require('./bitrix-profiles');
const { dealProblem, linkProfileProblem } = require('./bitrix-profile-runtime');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { testMarkerProblem } = require('../../common/safety/test-data-marker');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { gatewayForPass } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const bitrixDealApi = require('./bitrix-deal.api');

const BATCH_SIZE = 10;
const MAX_CONSECUTIVE_FAILURES = 3;

// May the sweep run at all? Its own switch AND everything HHC Deal creation needs. Off, absent or invalid = off.
const isHomecareStageSyncActive = (env = process.env) => dealFlagState(HOMECARE_STAGE_SYNC_FLAG, env) === 'on' && dealServiceStatus(HOMECARE_SERVICE_KEY, env).active;

// Records one milestone under the Case row lock. Returns true only when a new event was written.
async function recordMilestone(ctx, link, caseRecord, stageId, milestone, modifiedAt) {
  const idemKey = `bitrix.hhc.milestone:${milestone}`;
  let applied = false;
  await ctx.prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw`SELECT id, status FROM cases WHERE id = ${caseRecord.id} FOR UPDATE`;
    if (!current || current.status === 'cancelled') return;
    const [requestRow] = await tx.$queryRaw`SELECT id, status FROM service_requests WHERE id = ${caseRecord.serviceRequest.id} FOR UPDATE`;
    if (!requestRow || requestRow.status === 'cancelled') return;
    // Already on the timeline (an earlier pass, or staff recorded the stage): the first time it was reached is kept.
    if (await tx.caseStageEvent.findFirst({ where: { caseId: caseRecord.id, stage: milestone }, select: { id: true } })) return;
    await tx.caseStageEvent.create({
      data: {
        caseId: caseRecord.id, stage: milestone, note: null, actorType: 'bitrix', actorId: null, source: 'bitrix_poll',
        reasonCode: `bitrix:${stageId}`, idempotencyKey: idemKey, externalModifiedAt: modifiedAt,
      },
    });
    await appendAuditLog(tx, {
      caseId: caseRecord.id, entityType: 'case', entityId: caseRecord.id, action: 'bitrix.hhc.stage_synced', actorType: 'bitrix', source: 'bitrix_poll',
      reasonCode: `stage:${milestone}`,
      afterData: { status: current.status, bitrixStageId: stageId, bitrixDealId: link.bitrixDealId, caseReference: caseRecord.referenceNumber },
      correlationId: `hhc-stage:${link.bitrixDealId}`, idempotencyKey: `${idemKey}:case:${caseRecord.id}`,
    });
    applied = true;
  });
  return applied;
}

async function syncHomecareStages(overrides = {}) {
  const ctx = { prisma: defaultPrisma, api: bitrixDealApi, env: process.env, log: console, ...overrides };
  if (!isHomecareStageSyncActive(ctx.env)) return { active: false, checked: 0, applied: 0 };
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStart(PRIVATE_CHARTER_QUEUE);
  if (!start.ok) return { active: true, checked: 0, applied: 0, paused: start.reason };

  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: { not: null }, profile: PROFILE_HHC, categoryId: String(HOMECARE_PROFILE.categoryId),
      // A Case completed by staff already shows every step; one with a "completed" event has nothing left to record.
      case: { is: { status: { notIn: ['completed', 'cancelled'] }, stageEvents: { none: { stage: 'completed' } }, serviceRequest: { is: { serviceKey: HOMECARE_SERVICE_KEY, bitrixLeadId: null, homecareApprovedAt: { not: null } } } } },
    },
    include: { case: { include: { serviceRequest: true } } },
    orderBy: { lastSyncedAt: 'asc' }, // every look is stamped, so the least recently looked-at Deals come first
    take: BATCH_SIZE,
  });

  let checked = 0; let applied = 0; let failures = 0;
  for (const link of links) {
    if (failures >= MAX_CONSECUTIVE_FAILURES) break;
    const caseRecord = link.case;
    const request = caseRecord && caseRecord.serviceRequest;
    // Stamped first, so a Deal that cannot be read or verified never holds the front of the queue.
    await ctx.prisma.bitrixDealLink.update({ where: { id: link.id }, data: { lastSyncedAt: new Date() } });
    if (!request || linkProfileProblem(link, HOMECARE_PROFILE)) continue; // a link of another profile is never read
    if (testMarkerProblem(request.patientName, ctx.env)) continue; // outside explicit production data only E2E-TEST records are used
    checked += 1;

    try {
      const read = await ctx.api.getDeal(link.bitrixDealId, { env: ctx.env, serviceKey: HOMECARE_SERVICE_KEY });
      if (read.status !== 'ok') {
        failures += read.status === 'uncertain' ? 1 : 0;
        ctx.log.warn(`[hhc-stage-sync] deal ${link.bitrixDealId}: ${read.status}${read.reason ? ` (${read.reason})` : ''}`);
        continue;
      }
      failures = 0;
      const problem = dealProblem(HOMECARE_PROFILE, read.deal, link.bitrixDealId, caseRecord.referenceNumber) || serviceValueProblem(HOMECARE_SERVICE_KEY, read.deal, ctx.env);
      if (problem) { ctx.log.warn(`[hhc-stage-sync] deal ${link.bitrixDealId}: not verifiable (${problem}), skipped`); continue; }

      // Enquiry, Invoice and an unknown, missing, lost, junk or duplicate stage record nothing: what the patient already saw stays.
      const stage = lookupActualStage(read.deal.STAGE_ID, HOMECARE_STAGES);
      if (!stage.ok || !stage.entry.milestone) continue;
      const modifiedAt = new Date(read.deal.DATE_MODIFY);
      const known = typeof read.deal.DATE_MODIFY === 'string' && !Number.isNaN(modifiedAt.getTime());
      if (await recordMilestone(ctx, link, caseRecord, read.deal.STAGE_ID, stage.entry.milestone, known ? modifiedAt : null)) applied += 1;
    } catch (err) {
      ctx.log.warn(`[hhc-stage-sync] deal ${link.bitrixDealId}: not applied (${err && err.name ? err.name : 'error'}); retried on a later pass`);
    }
  }
  return { active: true, checked, applied };
}

module.exports = { syncHomecareStages, isHomecareStageSyncActive, BATCH_SIZE };
