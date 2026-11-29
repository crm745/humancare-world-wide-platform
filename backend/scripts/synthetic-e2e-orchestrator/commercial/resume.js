// WHEN a stopped Commercial run may be continued (--resume-run), and with which steps. Only checks live here (pure, or database READS); run.js does the work.
//
// Two points can be resumed, and nothing else.
//   detect-1      the run stopped at the first inbound detection: every step before it done, no quotation, invoice or payment, and the database still saying
//                 exactly what the manifest says. Once.
//   publication   the run stopped at quotation-settle-N, quotation-publish-N or verify-published-N. THE DATABASE decides where it continues: a version the
//                 system already published is only verified (never published again); a draft, or one the system confirmed, goes through the settle wait and
//                 the publication. Anything else is refused. Once per round.
// A resumed session gets ONLY the steps from its restart point on, so nothing earlier can be repeated.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { StepError } = require('./engine');
const { buildSequence, TRAVEL_TYPES } = require('./sequence');
const verify = require('./verify');
const { isReviewStatus } = require('../../../src/common/constants/deal-review.constants');

const RESUME_FROM = 'detect-1';
const PRESERVED = Object.freeze(['manifest.json', 'gate-report.json', 'egress-evidence.jsonl', 'commercial-pids.json', 'deal-result.json']);
const SHA = /^[0-9a-f]{64}$/;
const id = (value) => Number.isInteger(value) && value > 0;

const resumeSteps = (travelType) => {
  const sequence = buildSequence(travelType);
  return sequence.slice(sequence.findIndex((s) => s.id === RESUME_FROM));
};

// What every resume needs of the manifest, whatever the point.
function identityProblems(manifest, runId) {
  if (!manifest || typeof manifest !== 'object') return ['manifest_unreadable'];
  const problems = [];
  const target = manifest.target || {};
  if (manifest.runId !== runId) problems.push('manifest_run_id_mismatch');
  if (!TRAVEL_TYPES[manifest.travelType]) return [...problems, 'manifest_travel_type_invalid'];
  if (target.travelType !== manifest.travelType) problems.push('manifest_travel_type_mismatch');
  if (!id(target.requestId) || !id(target.caseId) || !id(target.patientId) || !id(target.eventId) || !/^[1-9]\d*$/.test(String(target.dealId || '')) || !/^REQ-\d+$/.test(target.caseReference || '')) {
    problems.push('manifest_target_incomplete');
  }
  if (manifest.patientName !== `E2E-TEST ${runId}`) problems.push('manifest_patient_name_unexpected');
  if (!manifest.registration || manifest.registration.userId !== target.patientId) problems.push('manifest_registration_mismatch');
  if (!manifest.deal || manifest.deal.verification !== 'verified' || String(manifest.deal.dealId) !== String(target.dealId)) problems.push('manifest_deal_not_verified');
  if (!Array.isArray(manifest.storageKeys) || !manifest.storageKeys.length) problems.push('manifest_storage_keys_missing');
  if (!SHA.test(manifest.reportSha256 || '')) problems.push('manifest_report_digest_missing');
  return problems;
}

// The operator's copy of the Deal's PDF for this round must be recorded and unchanged.
function sourceProblems(manifest, round) {
  const source = (manifest.quotations || {})[round];
  if (!source || !SHA.test(source.sha256 || '') || !source.sourcePath) return ['manifest_quotation_source_missing'];
  let same = false;
  try { same = crypto.createHash('sha256').update(fs.readFileSync(source.sourcePath)).digest('hex') === source.sha256; } catch { /* missing */ }
  return same ? [] : ['quotation_source_missing_or_changed'];
}

// -> codes ([] = the manifest is complete and stopped at detect-1).
function manifestProblems(manifest, { runId }) {
  const problems = identityProblems(manifest, runId);
  if (!manifest || !TRAVEL_TYPES[manifest.travelType]) return problems;
  problems.push(...sourceProblems(manifest, 1)); // the first upload is done before detect-1

  const steps = manifest.steps || {};
  const sequence = buildSequence(manifest.travelType);
  const from = sequence.findIndex((s) => s.id === RESUME_FROM);
  if (manifest.resume) problems.push('run_already_resumed');
  if (manifest.outcome) problems.push('run_already_finished');
  if (!sequence.slice(0, from).every((s) => steps[s.id] && steps[s.id].status === 'done')) problems.push('manifest_earlier_step_not_done');
  if (!steps[RESUME_FROM] || steps[RESUME_FROM].status !== 'failed_after_start') problems.push('not_stopped_at_detect_1');
  if (sequence.slice(from + 1).some((s) => steps[s.id])) problems.push('later_steps_already_recorded');
  return problems;
}

// The run's own request, patient, Case and Deal link, as the manifest says. -> { problems, caseRecord, link }. Reads only.
async function identityRecords(prisma, manifest) {
  const { target } = manifest;
  const problems = [];
  const expect = (condition, code) => { if (!condition) problems.push(code); };

  const request = await prisma.serviceRequest.findUnique({ where: { id: target.requestId } });
  expect(request && request.userId === target.patientId && request.serviceKey === TRAVEL_TYPES[manifest.travelType].serviceKey && request.patientName === manifest.patientName
    && request.referenceNumber === target.caseReference && request.bitrixLeadId == null && request.status === 'submitted', 'request_mismatch');
  expect((await prisma.serviceRequest.count({ where: { patientName: manifest.patientName } })) === 1, 'run_name_not_unique');
  const patient = await prisma.user.findUnique({ where: { id: target.patientId }, select: { deletedAt: true } });
  expect(patient && !patient.deletedAt, 'patient_account_missing');

  const caseRecord = await prisma.case.findUnique({ where: { id: target.caseId }, include: { bitrixDealLink: true, documents: true } });
  expect(caseRecord && caseRecord.serviceRequestId === target.requestId && caseRecord.referenceNumber === target.caseReference && caseRecord.corporateId == null
    && caseRecord.bitrixLeadId == null && caseRecord.status === 'submitted', 'case_mismatch');
  if (!caseRecord) return { problems, caseRecord, link: null };
  const link = caseRecord.bitrixDealLink;
  expect(link && String(link.bitrixDealId) === String(target.dealId) && link.profile === 'actual' && String(link.categoryId) === '0', 'deal_link_mismatch');
  return { problems, caseRecord, link };
}

// -> codes ([] = the database still says what the manifest says, and nothing beyond the report attachment has happened). Reads only.
async function recordProblems(prisma, manifest) {
  const { target } = manifest;
  const { problems, caseRecord, link } = await identityRecords(prisma, manifest);
  const expect = (condition, code) => { if (!condition) problems.push(code); };
  if (!caseRecord) return problems;
  // The failed detection must have written nothing.
  expect(link && link.stageId === 'NEW' && !link.externalModifiedAt && !caseRecord.charterStage, 'detection_already_applied');
  expect((await prisma.integrationInbox.findMany({ where: { source: 'bitrix24', entityId: String(target.dealId) } })).length === 0, 'deal_events_already_recorded');

  const report = caseRecord.documents.filter((d) => d.sha256 === manifest.reportSha256 && d.scanStatus === 'clean');
  expect(caseRecord.documents.length === 1 && report.length === 1, 'report_mismatch');
  const shares = await prisma.bitrixDealDocument.findMany({ where: { dealLink: { caseId: target.caseId } } });
  const recorded = manifest.steps['verify-attached'] && manifest.steps['verify-attached'].data;
  expect(shares.length === 1 && shares[0].status === 'attached' && recorded && shares[0].id === recorded.shareId && report.length === 1 && shares[0].sourceCaseDocumentId === report[0].id,
    'report_attachment_mismatch');

  const events = await prisma.integrationOutbox.findMany({ where: { caseId: target.caseId } });
  const creation = events.find((e) => e.id === target.eventId);
  expect(creation && creation.eventType === 'bitrix.deal.create' && creation.status === 'completed', 'deal_creation_event_mismatch');
  expect(events.every((e) => e.status === 'completed'), 'unfinished_events');
  expect(!events.some((e) => e.eventType === 'bitrix.quotation.sync'), 'quotation_sync_already_queued');

  expect((await prisma.caseQuotation.findMany({ where: { caseId: target.caseId } })).length === 0, 'quotation_already_exists');
  const invoices = await prisma.invoice.findMany({ where: { caseId: target.caseId } });
  const payments = await prisma.payment.findMany({ where: { caseId: target.caseId } });
  expect(invoices.length === 0 && payments.length === 0, 'payment_activity_exists');
  return problems;
}

// ---- resuming at the publication of a quotation ------------------------------------------------------------------------------------------------
const PUBLICATION_STEP = /^(quotation-settle|quotation-publish|verify-published)-([12])$/;
const publicationIds = (round) => [`quotation-settle-${round}`, `quotation-publish-${round}`, `verify-published-${round}`];
const doneIn = (steps) => (id) => Boolean(steps[id] && steps[id].status === 'done');
// A round whose publication was VERIFIED is finished, even if an earlier session left its settle or publish record failed (it was never repeated).
function finished(steps, id) {
  const match = PUBLICATION_STEP.exec(id);
  return doneIn(steps)(id) || Boolean(match && doneIn(steps)(`verify-published-${match[2]}`));
}

// -> { round, failedStep } when the first unfinished step of the run is one of the three publication steps, otherwise null.
function publicationPoint(manifest) {
  if (!manifest || !TRAVEL_TYPES[manifest.travelType]) return null;
  const steps = manifest.steps || {};
  const first = buildSequence(manifest.travelType).find((s) => !finished(steps, s.id));
  const match = first && PUBLICATION_STEP.exec(first.id);
  return match ? { round: Number(match[2]), failedStep: first.id } : null;
}

function publicationManifestProblems(manifest, { runId }, { round }) {
  const problems = identityProblems(manifest, runId);
  const steps = manifest.steps || {};
  const sequence = buildSequence(manifest.travelType);
  if (manifest.outcome) problems.push('run_already_finished');
  if ((manifest.publicationResumes || {})[round]) problems.push('publication_already_resumed');
  if (!manifest.startedAt) problems.push('manifest_start_time_missing'); // the automatic publication's cutoff
  problems.push(...sourceProblems(manifest, round));
  if (round === 2 && !manifest.rejectedVersion) problems.push('manifest_rejected_version_missing');
  const last = sequence.findIndex((s) => s.id === `verify-published-${round}`);
  if (sequence.slice(last + 1).some((s) => steps[s.id])) problems.push('later_steps_already_recorded');
  return problems;
}

// -> { problems, restartAt }. What the database holds decides the restart point. Reads only.
async function publicationState(prisma, manifest, { round, adminId }) {
  const { target } = manifest;
  const { problems, caseRecord, link } = await identityRecords(prisma, manifest);
  const expect = (condition, code) => { if (!condition) problems.push(code); };
  const refused = () => ({ problems, restartAt: null });
  if (!caseRecord) return refused();
  expect(link && !isReviewStatus(link.syncStatus), 'deal_under_review');
  const events = await prisma.integrationOutbox.findMany({ where: { caseId: target.caseId } });
  expect(events.every((e) => e.status === 'completed'), 'unfinished_events');
  const invoices = await prisma.invoice.findMany({ where: { caseId: target.caseId } });
  const payments = await prisma.payment.findMany({ where: { caseId: target.caseId } });
  expect(invoices.length === 0 && payments.length === 0, 'payment_activity_exists');

  const all = await prisma.caseQuotation.findMany({ where: { caseId: target.caseId }, orderBy: { versionNumber: 'asc' } });
  const latest = all[all.length - 1];
  const source = (manifest.quotations || {})[round] || {};
  expect(all.length === round, 'version_count_unexpected');
  if (!latest) return refused();
  expect(latest.sha256 === source.sha256, 'stored_file_differs_from_source');
  expect(latest.scanStatus === 'clean', 'scan_not_clean');
  expect(!latest.validationError && Number(latest.amount) > 0 && Boolean(latest.currency), 'quotation_amount_or_currency_invalid');
  // Round 2: the rejected first version must be exactly as it was recorded.
  if (round === 2) expect(Boolean(all[0] && all[0].status === 'rejected') && JSON.stringify(verify.versionRecord(all[0])) === JSON.stringify(manifest.rejectedVersion), 'rejected_version_changed');

  const audits = await prisma.auditLog.findMany({ where: { entityType: 'case_quotation', entityId: String(latest.id) } });
  const notices = await prisma.notification.findMany({ where: { quotationId: latest.id, kind: 'quotation_ready' } });
  let restartAt = null;
  if (latest.status === 'published') {
    try {
      await verify.published(prisma, target, round, { sourceSha256: source.sha256, adminId }); // system publication, evidence, exactly one notification
      restartAt = `verify-published-${round}`;
    } catch (err) {
      problems.push(err.code || 'publication_state_unreadable');
    }
  } else if (latest.status === 'draft' || latest.status === 'confirmed') {
    expect(notices.length === 0 && !audits.some((a) => a.action === 'quotation.published'), 'publication_traces_on_an_unpublished_version');
    if (latest.status === 'confirmed') {
      // The same rule as the application's sweep: it carries on only a confirmation it made itself for this exact revision.
      expect(audits.some((a) => a.action === 'quotation.confirmed' && a.actorType === 'system' && a.source === 'quotation_auto' && a.actorId === String(adminId)
        && a.idempotencyKey === `quotation.confirmed:${latest.id}:r${latest.revision - 1}`), 'confirmed_not_by_the_system');
    }
    restartAt = `quotation-settle-${round}`;
  } else {
    problems.push('quotation_state_unexpected');
  }
  return problems.length ? refused() : { problems, restartAt };
}

// The steps from the restart point on, and the publication records that are run again (cleared from the manifest; the original is kept in the session folder).
function publicationSteps(travelType, restartAt) {
  const sequence = buildSequence(travelType);
  const from = sequence.findIndex((s) => s.id === restartAt);
  const ids = publicationIds(Number(restartAt.slice(-1)));
  return { steps: sequence.slice(from), cleared: ids.slice(ids.indexOf(restartAt)) };
}

function refuseOn(problems, code) {
  if (problems.length) throw Object.assign(new Error(`${code}: ${problems.join(', ')}`), { code, problems });
}

// The files of the stopped run, read BEFORE anything (orphan recovery included) may touch one of them.
const readOriginals = (runDir) => PRESERVED.filter((name) => fs.existsSync(path.join(runDir, name))).map((name) => [name, fs.readFileSync(path.join(runDir, name))]);

// A NEW folder for this attempt (never an existing one), holding a copy of each original. Everything the resumed session produces goes here.
function createSession(runDir, originals, now = new Date()) {
  const session = path.join(runDir, `resume-${now.toISOString().replace(/[-:.]/g, '')}`);
  fs.mkdirSync(session);
  fs.mkdirSync(path.join(session, 'original'));
  for (const [name, bytes] of originals) fs.writeFileSync(path.join(session, 'original', name), bytes, { flag: 'wx' });
  return session;
}

// The detection's read-only readiness pass must succeed before the run is marked as resumed, so that a wrong Deal stage does not use up the one resume.
async function requireReady(run) {
  const result = await run();
  if (result.code !== 0) throw new StepError(RESUME_FROM, 'resume_readiness_failed', 'the detection is not ready; read its output above. The run is not marked as resumed');
}

module.exports = { RESUME_FROM, PRESERVED, resumeSteps, publicationPoint, publicationManifestProblems, publicationState, publicationSteps, manifestProblems, recordProblems, refuseOn, readOriginals, createSession, requireReady };
