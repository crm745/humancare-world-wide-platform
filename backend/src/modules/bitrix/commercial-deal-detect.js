// ONE-TIME inbound detection for ONE Commercial Deal (src/commercial-deal-detect-worker.js): makes HumanCare notice what Operations did in Bitrix24, without the webhook.
// Detection is the existing reconcileDeals() (scoped to the Deal) and the existing runInboxWorker(); the pinned one-read client, the one-Deal inbox store and the
// "everything else is unchanged" digest are those of the single-Deal runner (single-deal-detect.js), unchanged. The stage applied is the stage that was verified.
// Push deliveries are never queued; the in-app notification is written as usual. Guards: common/safety/commercial-verification-target.js.
//
// --expect-stage must equal the live Deal's stage: UC_R55CKV (Quoted), UC_9E9NRI (Confirmed), UC_HS6O2F (Activate), WON or LOSE.
// WON and LOSE change the Case's state: --once also needs --confirm-state-change <STAGE>:<case reference> (for example WON:REQ-12). The preview is printed first.
const guard = require('../../common/safety/commercial-verification-target');
const { resolveProfile, ACTUAL_STAGE_LOST } = require('./bitrix-profiles');
const { lookupProfileStage } = require('./bitrix-profile-runtime');
const { quotationFieldsForProfile } = require('./quotation-outbox');
const { pinnedApi, scopedStore, snapshotOthers } = require('./single-deal-detect');
const { isReviewStatus } = require('./deal-review');
const { caseSettlement } = require('../payments/case-settlement');
const { suppressedEnqueuePush } = require('../notifications/push-delivery-enqueue');

const QUOTED = 'UC_R55CKV';
const STAGES = Object.freeze([QUOTED, 'UC_9E9NRI', 'UC_HS6O2F', 'WON', ACTUAL_STAGE_LOST]);
const STATE_CHANGING = new Set(['WON', ACTUAL_STAGE_LOST]);
const SOURCE = 'bitrix24';

const confirmationFor = (args) => `${args.expectStage}:${args.caseReference}`;

const dealRows = async (prisma, dealId) => prisma.integrationInbox.findMany({
  where: { source: SOURCE, entityId: String(dealId) }, select: { id: true, status: true, lastError: true }, orderBy: { id: 'asc' },
});

const unchangedSinceApplied = ({ link, deal }) => Boolean(link.stageId === deal.STAGE_ID && link.externalModifiedAt
  && new Date(deal.DATE_MODIFY).getTime() <= new Date(link.externalModifiedAt).getTime());

// What the existing processor is EXPECTED to do. The processor decides under the Case lock; this is a preview, not a promise.
async function expectedEffect({ prisma, found, args }) {
  if (unchangedSinceApplied(found)) return { effect: 'nothing_to_apply' };
  const underReview = isReviewStatus(found.link.syncStatus);
  if (args.expectStage === ACTUAL_STAGE_LOST) return { effect: underReview ? 'review_already_open' : 'opens_lost_review' };
  if (args.expectStage === 'WON') {
    if (underReview) return { effect: 'held_by_open_review' };
    const settlement = await caseSettlement(prisma, found.caseRecord.id);
    return { effect: settlement.settled ? 'completes_case' : 'opens_won_review', settlement: settlement.code };
  }
  return { effect: 'applies_stage_if_forward' };
}

const stage = {
  label: 'commercial-deal-detect',
  args: {
    '--expect-stage': { key: 'expectStage', required: true, test: (v) => STAGES.includes(v) },
    '--confirm-state-change': { key: 'confirmStateChange', required: false, test: (v) => /^(WON|LOSE):REQ-\d{1,10}$/.test(v) },
  },
  apiMethods: ['getDeal'],
  capability: () => 'stage_sync',
  configProblems(env, args) {
    const quoted = args.expectStage === QUOTED;
    const problems = guard.bitrixProblems(env, args.serviceKey, quoted ? ['stage_sync', 'quotation'] : ['stage_sync']);
    if (!problems.length && quoted && !quotationFieldsForProfile(resolveProfile(env))) problems.push('quotation_fields_not_configured');
    if (!STATE_CHANGING.has(args.expectStage) && args.confirmStateChange !== undefined) problems.push('confirmation_not_applicable');
    return problems;
  },
  async liveProblems({ env, args, found }) {
    const { deal } = found;
    if (typeof deal.DATE_MODIFY !== 'string' || Number.isNaN(Date.parse(deal.DATE_MODIFY))) return ['deal_modified_time_invalid'];
    if (deal.STAGE_ID !== args.expectStage) return ['expect_stage_mismatch'];
    if (args.expectStage !== ACTUAL_STAGE_LOST && !lookupProfileStage(resolveProfile(env), deal.STAGE_ID, deal, { serviceKey: args.serviceKey }).ok) return ['stage_not_approved'];
    return [];
  },
  async preview({ prisma, args, found }) {
    const { caseRecord, link, deal } = found;
    return {
      case: { status: caseRecord.status, charterStage: caseRecord.charterStage ?? null, stageVersion: Number(caseRecord.stageVersion) },
      link: { stageId: link.stageId ?? null, syncStatus: link.syncStatus },
      dealStageId: deal.STAGE_ID,
      waitingEvents: (await dealRows(prisma, args.dealId)).filter((r) => r.status === 'received').length,
      ...(await expectedEffect({ prisma, found, args })),
      ...(STATE_CHANGING.has(args.expectStage) ? { confirmationRequired: confirmationFor(args) } : {}),
    };
  },
  async confirmProblem({ args }) {
    return STATE_CHANGING.has(args.expectStage) && args.confirmStateChange !== confirmationFor(args) ? 'state_change_confirmation_required' : null;
  },
  async execute({ prisma, env, log, args, found, deps }) {
    if (unchangedSinceApplied(found)) return { report: { nothingToApply: true }, failed: false };
    const reconcile = deps.reconcile || require('./deal-reconcile.service').reconcileDeals;
    const runInbox = deps.runInbox || require('./deal-inbox.service').runInboxWorker;
    const baseStore = deps.store || require('./deal-inbox.store');
    const pinned = pinnedApi(args.dealId, found.deal);
    const target = { dealId: args.dealId, caseId: args.caseId };

    const mineBefore = new Map((await dealRows(prisma, args.dealId)).map((r) => [r.id, `${r.status}|${r.lastError}`]));
    const before = await snapshotOthers(prisma, target);
    const reconciled = await reconcile({ prisma, api: pinned, env, log, scope: { dealId: args.dealId, ignoreRecheck: true } });
    const processed = await runInbox({ prisma, api: pinned, env, log, store: scopedStore(baseStore, args.dealId), enqueuePush: suppressedEnqueuePush });
    const after = await snapshotOthers(prisma, target);

    const othersUnchanged = before.digest === after.digest;
    const events = (await dealRows(prisma, args.dealId)).filter((r) => mineBefore.get(r.id) !== `${r.status}|${r.lastError}`)
      .map((r) => ({ id: r.id, status: r.status, code: guard.shortCode(r.lastError) }));
    const caseAfter = await prisma.case.findUnique({ where: { id: args.caseId }, include: { bitrixDealLink: true } });
    const quotationEventsPending = await prisma.integrationOutbox.count({ where: { caseId: args.caseId, eventType: 'bitrix.quotation.sync', status: 'pending' } });
    return {
      report: {
        queued: reconciled.queued, claimed: processed.claimed, ...(processed.paused ? { paused: true } : {}), events,
        case: { status: caseAfter.status, charterStage: caseAfter.charterStage ?? null, syncStatus: caseAfter.bitrixDealLink && caseAfter.bitrixDealLink.syncStatus },
        quotationEventsPending, othersUnchanged,
      },
      failed: !othersUnchanged || Boolean(processed.paused)
        || events.some((e) => e.status === 'failed' || e.status === 'processing' || String(e.code).startsWith('quarantined')),
    };
  },
};

module.exports = { stage, STAGES, STATE_CHANGING, confirmationFor };
