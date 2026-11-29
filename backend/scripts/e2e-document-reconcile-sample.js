// *** RETIRED (2026-11-26). main() refuses at once: no environment is loaded, no database is opened and Bitrix24 is not contacted. ***
// The former one-off reconciliation of one uncertain attachment.
// It was a one-off run against fixed records of an earlier test database. Those record ids mean nothing in humancare_dev (the same numbers may be other
// records there), so they are not carried over. TARGET is kept only as the fixture of the guard functions' safe tests; it is never looked up anywhere.
// For development work use src/deal-document-attach-worker.js (humancare_dev only, readiness check by default, --once --case-id for one Case).

const TARGET = Object.freeze({
  caseId: 2206, caseReference: 'CASE-3206', requestId: 3845, documentId: 2662, documentRequestId: null, caseDocumentId: 706,
  shareId: 4, generation: 1, shareToken: 'HC-D2662G1-abce4555', eventId: 420,
  dealId: '21760', categoryId: '38', fileField: 'UF_CRM_1794832401', referenceField: 'UF_CRM_1794548440549',
  portalHost: 'b24-4orefh.bitrix24.in',
  confirmedFileId: '65616', recordedFileIdsBefore: ['65608'],
  // Read-only: the earlier attachment (its file 65608 no longer exists in Bitrix; it is NOT repaired here).
  otherShareId: 3, otherDocumentId: 2663, otherFileId: '65608', otherEventId: 419,
  maxReads: 1,
});
// A PERSON identified file 65616 in Bitrix24 ("HC-D2662G1-abce4555__test-sample _1_.pdf"). The worker no longer adopts an id on its own when a prior file
// (65608) has gone from the Deal, so this explicit confirmation of exactly this id for exactly this share is passed to it.
const CONFIRMED_FILE_IDS = Object.freeze({ [TARGET.shareId]: TARGET.confirmedFileId });
const DOCUMENT_NAME = 'test-sample (1).pdf';

class RunError extends Error {
  constructor(message) { super(`Reconciliation (test-sample): ${message}`); this.name = 'RunError'; }
}
const refuse = (message) => new RunError(message);

function parseArgs(argv) {
  const out = { execute: false, confirmed: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--execute') out.execute = true;
    else if (arg === '--confirm') {
      if (argv[i + 1] !== TARGET.caseReference) throw refuse(`--confirm must be followed by ${TARGET.caseReference}.`);
      out.confirmed = true;
      i += 1;
    } else throw refuse(`unknown argument "${String(arg).slice(0, 30)}". Use: [--execute --confirm ${TARGET.caseReference}] (the target is fixed in the script).`);
  }
  if (out.execute && !out.confirmed) throw refuse(`--execute needs --confirm ${TARGET.caseReference}.`);
  if (out.confirmed && !out.execute) throw refuse('--confirm only applies together with --execute.');
  return out;
}

// ---- the HTTP layer: ONE crm.deal.get for Deal 21760, nothing else ---------------------------------------------------------------
function makeFetchGuard(nativeFetch, { maxReads = TARGET.maxReads } = {}) {
  const state = { reads: 0, refused: [] };
  const deny = (why) => { state.refused.push(why); throw new Error(`Guarded fetch: ${why}.`); };
  const guardedFetch = async (url, init) => {
    let parsed;
    try { parsed = new URL(String(url)); } catch { return deny('unusable URL'); }
    if (parsed.hostname.toLowerCase() !== TARGET.portalHost) return deny('host is not the allowed portal');
    if (!init || init.method !== 'POST') return deny('POST only');
    if (!parsed.pathname.endsWith('/crm.deal.get.json')) return deny('only crm.deal.get is allowed');
    let body;
    try { body = JSON.parse(init.body); } catch { return deny('unreadable body'); }
    if (!body || String(body.id) !== TARGET.dealId) return deny('not Deal 21760');
    if (state.reads + 1 > maxReads) return deny('only one crm.deal.get request is allowed');
    state.reads += 1;
    return nativeFetch(url, init);
  };
  return { guardedFetch, state };
}

// The one read: the Deal must be 21760 / category 38 / this Case, and its Documents field must be EXACTLY the confirmed file.
// Anything else (another id, an extra file, an empty field) is an unexpected state: nothing may be written.
async function readExpectedDealFiles(realApi, env, guardedFetch) {
  const read = await realApi.getDeal(TARGET.dealId, { env, fetchImpl: guardedFetch });
  if (read.status !== 'ok') throw refuse(`the Deal could not be read (${read.status}${read.reason ? `: ${read.reason}` : ''}). Nothing was written.`);
  const deal = read.deal;
  if (String(deal.ID) !== TARGET.dealId) throw refuse('the answer is for another Deal. Nothing was written.');
  if (String(deal.CATEGORY_ID) !== TARGET.categoryId) throw refuse('the Deal is in another category. Nothing was written.');
  if (deal[TARGET.referenceField] !== TARGET.caseReference) throw refuse('the Deal does not carry this Case reference. Nothing was written.');
  const ids = realApi.fileIdsOf(deal[TARGET.fileField]);
  if (ids === null) throw refuse('the Documents field has an unexpected shape. Nothing was written.');
  if (JSON.stringify(ids) !== JSON.stringify([TARGET.confirmedFileId])) throw refuse(`the Documents field holds [${ids.join(', ')}], expected exactly [${TARGET.confirmedFileId}]. Nothing was written.`);
  // The verified Deal itself is carried along (not enumerable) for the worker's own Deal verification.
  return Object.defineProperty({ status: 'ok', ids }, 'deal', { value: deal });
}

// The only Bitrix surface the worker sees: the already verified read (no second request); every other method refuses.
function makeGuardedApi(realApi, verifiedRead) {
  const state = { refused: [], reads: 0 };
  const api = {
    state,
    BitrixDealCallError: realApi.BitrixDealCallError,
    getDealFiles: async (dealId) => {
      if (String(dealId) !== TARGET.dealId) { state.refused.push('getDealFiles(other deal)'); throw new Error('Only Deal 21760 may be read.'); }
      state.reads += 1;
      return { status: verifiedRead.status, ids: [...verifiedRead.ids] };
    },
  };
  for (const method of ['createDeal', 'findDealsByReference', 'getDeal', 'updateDealFiles']) {
    api[method] = async () => { state.refused.push(method); throw new Error(`Bitrix24 method ${method} is disabled in this script.`); };
  }
  // With a verified Deal in hand the worker's verification is answered from it; without one, getDeal stays disabled.
  if (verifiedRead.deal) {
    api.getDeal = async (dealId) => {
      if (String(dealId) !== TARGET.dealId) { state.refused.push('getDeal(other deal)'); throw new Error('Only Deal 21760 may be read.'); }
      return { status: 'ok', deal: { ...verifiedRead.deal } };
    };
  }
  return api;
}

// The worker's store, with its door narrowed to Case 2206 and event 420. Everything else is the real store.
function makeScopedStore(realStore) {
  const only = [TARGET.eventId];
  return {
    ...realStore,
    findCandidateIds: async (db, status, limit, scope) => {
      const ids = await realStore.findCandidateIds(db, status, limit, scope);
      if (JSON.stringify(ids) !== JSON.stringify([]) && JSON.stringify(ids) !== JSON.stringify(only)) throw new Error(`The worker offered [${ids.join(', ')}], not only event ${TARGET.eventId}. Stopped before any claim.`);
      return ids;
    },
    claim: async (db, args) => {
      if (args.id !== TARGET.eventId) throw new Error(`Refusing to claim event ${args.id}.`);
      return realStore.claim(db, args);
    },
    // A reconciliation makes no Bitrix call, so the "external call started" evidence is never written again.
    markExternalCallStarted: async () => { throw new Error('No external call may be started by this script.'); },
  };
}

const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Pure: the problems with event 420 (an expired lease with the call started; nothing else).
function eventProblems(e, { leaseExpired }) {
  const p = [];
  if (!e || e.event_type !== 'bitrix.deal.document.attach' || e.entity_id !== `${TARGET.shareId}:attach:1`) return [`event ${TARGET.eventId} is not the attach event of share ${TARGET.shareId}`];
  if (e.status !== 'processing') p.push(`event ${TARGET.eventId} is "${e.status}", not "processing"`);
  if (!leaseExpired) p.push('the event lease has not expired (another process may still be working)');
  if (e.external_call_started_at == null) p.push('the event has no external_call_started_at');
  if (Number(e.attempts) !== 1) p.push(`the event has ${e.attempts} attempts, expected 1`);
  return p;
}

// Pure: share 4 (attaching, never recorded a file, the pre-upload list exactly ["65608"]) and share 3 (still pointing at 65608).
function shareProblems(share4, share3) {
  const p = [];
  if (!share4) p.push(`share ${TARGET.shareId} not found`);
  else {
    if (share4.status !== 'attaching') p.push(`share ${TARGET.shareId} is "${share4.status}", not "attaching"`);
    if (share4.bitrixFileId != null) p.push(`share ${TARGET.shareId} already has a Bitrix file id`);
    if (!Array.isArray(share4.fileIdsBefore) || !sameList(share4.fileIdsBefore.map(String), TARGET.recordedFileIdsBefore)) p.push(`share ${TARGET.shareId} file_ids_before is not exactly ["${TARGET.recordedFileIdsBefore.join('", "')}"]`);
    if (share4.requestDocumentId !== TARGET.documentId || share4.generation !== TARGET.generation || share4.shareToken !== TARGET.shareToken) p.push(`share ${TARGET.shareId} is not generation ${TARGET.generation} of document ${TARGET.documentId}`);
    if (share4.tryCount !== 1) p.push(`share ${TARGET.shareId} try_count is ${share4.tryCount}, expected 1`);
  }
  if (!share3 || String(share3.bitrixFileId) !== TARGET.otherFileId || share3.requestDocumentId !== TARGET.otherDocumentId) p.push(`share ${TARGET.otherShareId} no longer references file ${TARGET.otherFileId}`);
  else if (share3.status !== 'attached') p.push(`share ${TARGET.otherShareId} is "${share3.status}", not "attached"`);
  return p;
}

function documentProblems(document, share) {
  const p = [];
  if (!document) return [`document ${TARGET.documentId} not found`];
  if (document.serviceRequestId !== TARGET.requestId || document.originalName !== DOCUMENT_NAME) p.push(`the document is not "${DOCUMENT_NAME}" of request ${TARGET.requestId}`);
  if (document.documentRequestId !== TARGET.documentRequestId || document.caseDocumentId !== TARGET.caseDocumentId) p.push('the document request or Case document link changed');
  if (document.scanStatus !== 'clean') p.push(`the virus scan is "${document.scanStatus}", not clean`);
  if (document.reviewStatus !== 'approved') p.push(`the document is "${document.reviewStatus}", not approved`);
  if (document.supersededAt) p.push('the document was replaced by a newer one');
  if (!document.sha256) p.push('the document has no checksum');
  if (share && document.sha256 !== share.sha256) p.push('the checksum differs from the one recorded on the share');
  return p;
}

async function main() {
  throw refuse('this script is RETIRED. Nothing was run.');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  main, parseArgs, makeFetchGuard, readExpectedDealFiles, makeGuardedApi, makeScopedStore, eventProblems, shareProblems, documentProblems, TARGET, DOCUMENT_NAME, CONFIRMED_FILE_IDS,
};
