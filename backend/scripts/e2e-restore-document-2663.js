// *** RETIRED (2026-11-26). main() refuses at once: no environment is loaded, no database is opened and Bitrix24 is not contacted. ***
// The former phased restoration of one document on one test-pipeline Deal.
// It was a one-off run against fixed records of an earlier test database. Those record ids mean nothing in humancare_dev (the same numbers may be other
// records there), so they are not carried over. TARGET is kept only as the fixture of the guard functions' safe tests; it is never looked up anywhere.
// For development work use src/deal-document-attach-worker.js (humancare_dev only, readiness check by default, --once --case-id for one Case).
const crypto = require('crypto');

const TARGET = Object.freeze({
  caseId: 2206, caseReference: 'CASE-3206', requestId: 3845, documentId: 2663, documentName: '_Test (1).pdf', documentRequestId: 1, caseDocumentId: 707,
  staleShareId: 3, staleFileId: '65608', preservedFileId: '65616', preservedShareId: 4, preservedDocumentId: 2662,
  dealId: '21760', entityTypeId: 2, fileKey: 'ufCrm_1794832401', portalHost: 'b24-4orefh.bitrix24.in',
  adminId: 820, newGeneration: 3, newToken: 'HC-D2663G3-ac925426',
  revokeReason: 'Stale share: file 65608 is no longer on Bitrix Deal 21760. Closed so a new generation can be authorized.',
  maxReads: 3, maxUpdates: 1,
});
const PHASES = ['revalidate', 'revoke', 'authorize', 'attach', 'verify'];
const WRITE_PHASES = ['revoke', 'authorize', 'attach'];

class RunError extends Error {
  constructor(message) { super(`Restore document 2663: ${message}`); this.name = 'RunError'; }
}
const refuse = (message) => new RunError(message);
const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function parseArgs(argv) {
  const out = { phase: null, execute: false, confirmed: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--phase') {
      out.phase = argv[i + 1];
      i += 1;
    } else if (arg === '--execute') out.execute = true;
    else if (arg === '--confirm') {
      if (argv[i + 1] !== TARGET.caseReference) throw refuse(`--confirm must be followed by ${TARGET.caseReference}.`);
      out.confirmed = true;
      i += 1;
    } else throw refuse(`unknown argument "${String(arg).slice(0, 30)}". Use: --phase <${PHASES.join('|')}> [--execute --confirm ${TARGET.caseReference}].`);
  }
  if (!PHASES.includes(out.phase)) throw refuse(`--phase must be one of ${PHASES.join(', ')}.`);
  if (out.execute && !out.confirmed) throw refuse(`--execute needs --confirm ${TARGET.caseReference}.`);
  if (out.confirmed && !out.execute) throw refuse('--confirm only applies together with --execute.');
  if (out.execute && !WRITE_PHASES.includes(out.phase)) throw refuse(`phase ${out.phase} is read-only; --execute is not accepted.`);
  return out;
}

// ---- the HTTP layer: the last check before a request leaves the machine ------------------------------------------------------------
// crm.item.get always; crm.item.update only when allowed, only ONCE, only for Deal 21760, only the Documents field, and only the exact list
// "keep numeric 65616, then ONE new [name, base64] pair".
function makeFetchGuard(nativeFetch, { allowUpdate, maxReads = TARGET.maxReads, maxUpdates = TARGET.maxUpdates }) {
  const state = { reads: 0, updates: 0, dealReads: 0, refused: [] };
  const deny = (why) => { state.refused.push(why); throw new Error(`Guarded fetch: ${why}.`); };
  const guardedFetch = async (url, init) => {
    let parsed;
    try { parsed = new URL(String(url)); } catch { return deny('unusable URL'); }
    if (parsed.hostname.toLowerCase() !== TARGET.portalHost) return deny('host is not the allowed portal');
    if (!init || init.method !== 'POST') return deny('POST only');
    let body;
    try { body = JSON.parse(init.body); } catch { return deny('unreadable body'); }
    // The worker's Deal verification: crm.deal.get of this Deal only, ONCE, nothing else in the body.
    if (parsed.pathname.endsWith('/crm.deal.get.json')) {
      if (!body || Object.keys(body).join() !== 'id' || body.id !== TARGET.dealId) return deny('crm.deal.get may only read Deal 21760');
      if (state.dealReads + 1 > 1) return deny('only one crm.deal.get is allowed');
      state.dealReads += 1;
      return nativeFetch(url, init);
    }
    if (!body || body.entityTypeId !== TARGET.entityTypeId) return deny('only entityTypeId 2 (Deal) is allowed');
    if (body.id !== Number(TARGET.dealId)) return deny('not Deal 21760 (a numeric id is required)');
    if (parsed.pathname.endsWith('/crm.item.get.json')) {
      if (state.reads + 1 > maxReads) return deny('too many crm.item.get requests');
      state.reads += 1;
    } else if (parsed.pathname.endsWith('/crm.item.update.json')) {
      if (!allowUpdate) return deny('crm.item.update is not allowed in this phase');
      if (state.updates + 1 > maxUpdates) return deny('only one crm.item.update is allowed');
      const keys = body.fields && typeof body.fields === 'object' ? Object.keys(body.fields) : [];
      if (keys.length !== 1 || keys[0] !== TARGET.fileKey) return deny('an update may only set the Documents field');
      const list = body.fields[TARGET.fileKey];
      const keeps = Array.isArray(list) && list.length === 2 && list[0] && typeof list[0] === 'object' && !Array.isArray(list[0])
        && Object.keys(list[0]).join() === 'id' && list[0].id === Number(TARGET.preservedFileId);
      const pair = Array.isArray(list) && Array.isArray(list[1]) && list[1].length === 2 && list[1].every((p) => typeof p === 'string' && p !== '');
      if (!keeps || !pair) return deny(`the list must keep { id: ${TARGET.preservedFileId} } (numeric) and add exactly one [name, base64] pair`);
      state.updates += 1;
    } else return deny('only crm.item.get and crm.item.update are allowed');
    return nativeFetch(url, init);
  };
  return { guardedFetch, state };
}

// ---- the Bitrix surface the worker sees ----------------------------------------------------------------------------------------------
// Reads go through the REAL adapter (crm.item.get). `firstReadMustBe` is checked on the FIRST read of the pass only (before any update); later
// reads (the worker's verification) are returned as they are, for the worker to judge: that is what lets a changed list reach manual review
// instead of being thrown away.
function makeGuardedApi(realApi, env, fetchGuard, { firstReadMustBe, allowUpdate, expectedName, expectedSha256 }) {
  const { guardedFetch, state } = fetchGuard;
  const api = { state, BitrixDealCallError: realApi.BitrixDealCallError, reads: 0 };
  api.getDealFiles = async (dealId) => {
    if (String(dealId) !== TARGET.dealId) { state.refused.push('getDealFiles(other deal)'); throw new Error('Only Deal 21760 may be read.'); }
    api.reads += 1;
    const read = await realApi.getDealFiles(TARGET.dealId, { env, fetchImpl: guardedFetch });
    if (api.reads === 1 && firstReadMustBe && (read.status !== 'ok' || !sameList(read.ids, firstReadMustBe))) {
      state.refused.push('unexpected first read');
      throw new Error(`The Deal's files are not exactly [${firstReadMustBe.join(', ')}] before the update. Stopped before any change.`);
    }
    return read;
  };
  api.updateDealFiles = async (dealId, entries, options = {}) => {
    if (!allowUpdate) { state.refused.push('updateDealFiles'); throw new Error('No Bitrix update is allowed in this phase.'); }
    if (String(dealId) !== TARGET.dealId || options.allowEmpty) { state.refused.push('updateDealFiles(args)'); throw new Error('Only a non-empty list for Deal 21760 may be sent.'); }
    const ok = Array.isArray(entries) && entries.length === 2 && String(entries[0].id) === TARGET.preservedFileId && entries[0].fileData === undefined
      && Array.isArray(entries[1].fileData) && entries[1].id === undefined;
    if (!ok) { state.refused.push('updateDealFiles(shape)'); throw new Error(`The update must keep file ${TARGET.preservedFileId} and add exactly one new file.`); }
    const [name, base64] = entries[1].fileData;
    if (name !== expectedName) { state.refused.push('updateDealFiles(name)'); throw new Error('The new file name is not this share\'s.'); }
    if (typeof base64 !== 'string' || crypto.createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex') !== expectedSha256) { state.refused.push('updateDealFiles(checksum)'); throw new Error('The new file does not match the document checksum.'); }
    return realApi.updateDealFiles(dealId, entries, { ...options, fetchImpl: guardedFetch });
  };
  api.getDeal = async (dealId) => {
    if (String(dealId) !== TARGET.dealId) { state.refused.push('getDeal(other deal)'); throw new Error('Only Deal 21760 may be read.'); }
    return realApi.getDeal(TARGET.dealId, { env, fetchImpl: guardedFetch });
  };
  for (const method of ['createDeal', 'findDealsByReference']) {
    api[method] = async () => { state.refused.push(method); throw new Error(`Bitrix24 method ${method} is disabled in this script.`); };
  }
  return api;
}

// The worker's store with its door narrowed to ONE event of Case 2206. `allowCallEvidence` is false for the revoke pass (no Bitrix call is expected).
function makeScopedStore(realStore, eventId, { allowCallEvidence }) {
  return {
    ...realStore,
    findCandidateIds: async (db, status, limit, scope) => {
      const ids = await realStore.findCandidateIds(db, status, limit, scope);
      if (ids.some((id) => id !== eventId)) throw new Error(`The worker offered [${ids.join(', ')}], not only event ${eventId}. Stopped before any claim.`);
      return ids;
    },
    claim: async (db, args) => {
      if (args.id !== eventId) throw new Error(`Refusing to claim event ${args.id}.`);
      return realStore.claim(db, args);
    },
    markExternalCallStarted: async (...args) => {
      if (!allowCallEvidence) throw new Error('No external call may be started in this phase.');
      return realStore.markExternalCallStarted(...args);
    },
  };
}

const ACTIVE = ['authorized', 'attaching', 'attached', 'ambiguous', 'failed'];

function documentProblems(doc, sha256) {
  if (!doc) return [`document ${TARGET.documentId} not found`];
  const p = [];
  if (doc.serviceRequestId !== TARGET.requestId || doc.originalName !== TARGET.documentName) p.push(`the document is not "${TARGET.documentName}" of request ${TARGET.requestId}`);
  if (doc.documentRequestId !== TARGET.documentRequestId || doc.caseDocumentId !== TARGET.caseDocumentId) p.push('the document request or Case document link changed');
  if (doc.scanStatus !== 'clean') p.push(`the virus scan is "${doc.scanStatus}", not clean`);
  if (doc.reviewStatus !== 'approved') p.push(`the document is "${doc.reviewStatus}", not approved`);
  if (doc.supersededAt) p.push('the document was replaced by a newer one');
  if (!doc.sha256) p.push('the document has no checksum');
  if (sha256 !== undefined && doc.sha256 !== sha256) p.push('the checksum differs from the one on the share');
  return p;
}

// Problems common to every phase: the Case, the preserved share 4, the document, no open event (except where a phase expects one).
function commonProblems(st, { openEventIds = [] } = {}) {
  const p = [];
  const { c } = st;
  if (!c) return ['case 2206 not found'];
  if (c.reference_number !== TARGET.caseReference || Number(c.service_request_id) !== TARGET.requestId) p.push('the Case or request is not CASE-3206 / request 3845');
  if (c.service_key !== 'privatecharter' || c.review_status !== 'approved') p.push('the request is not an approved Private Charter request');
  if (String(c.bitrix_deal_id) !== TARGET.dealId) p.push(`the Case's Deal id is not ${TARGET.dealId}`);
  if (c.file_locked_until != null && new Date(c.file_locked_until).getTime() > Date.now()) p.push('the Deal file lease is held by another process');
  if (st.admin.length !== 1) p.push(`Admin ${TARGET.adminId} not found or not active`);
  const s4 = st.shares.find((s) => s.id === TARGET.preservedShareId);
  if (!s4 || s4.status !== 'attached' || String(s4.bitrixFileId) !== TARGET.preservedFileId || s4.requestDocumentId !== TARGET.preservedDocumentId) p.push(`share ${TARGET.preservedShareId} is not attached as file ${TARGET.preservedFileId}`);
  const open = st.events.filter((e) => ['pending', 'ambiguous', 'processing'].includes(e.status)).map((e) => Number(e.id));
  if (!sameList(open, openEventIds)) p.push(`open events of the Case are [${open.join(', ')}], expected [${openEventIds.join(', ')}]`);
  return p;
}

// What each phase requires of the state it starts from.
function phaseProblems(phase, st) {
  const p = [];
  const docShares = st.shares.filter((s) => s.requestDocumentId === TARGET.documentId);
  const stale = st.shares.find((s) => s.id === TARGET.staleShareId);
  const fresh = docShares.find((s) => s.generation >= TARGET.newGeneration);
  if (phase === 'revalidate' || phase === 'revoke') {
    p.push(...commonProblems(st));
    p.push(...documentProblems(st.doc));
    if (!stale || stale.status !== 'attached' || String(stale.bitrixFileId) !== TARGET.staleFileId) p.push(`share ${TARGET.staleShareId} is not "attached" as the stale file ${TARGET.staleFileId}`);
    if (fresh) p.push('a newer generation already exists');
  } else if (phase === 'authorize') {
    p.push(...commonProblems(st));
    p.push(...documentProblems(st.doc));
    if (!stale || stale.status !== 'revoked') p.push(`share ${TARGET.staleShareId} is not revoked yet`);
    if (docShares.some((s) => ACTIVE.includes(s.status) || s.status === 'revoking')) p.push('document 2663 still has an active or revoking share');
    if (fresh) p.push('a newer generation already exists');
  } else if (phase === 'attach') {
    const open = st.events.filter((e) => ['pending', 'ambiguous', 'processing'].includes(e.status));
    const ev = open.length === 1 ? open[0] : null;
    p.push(...commonProblems(st, { openEventIds: ev ? [Number(ev.id)] : [] }));
    p.push(...documentProblems(st.doc, fresh && fresh.sha256));
    if (!fresh || fresh.generation !== TARGET.newGeneration || fresh.shareToken !== TARGET.newToken) p.push(`there is no generation ${TARGET.newGeneration} share with token ${TARGET.newToken}`);
    else {
      if (fresh.status !== 'authorized' || fresh.tryCount !== 1 || fresh.attempts !== 0 || fresh.bitrixFileId != null || fresh.fileIdsBefore != null) p.push('the new share is not a fresh, never-sent "authorized" share');
      if (!ev || ev.event_type !== 'bitrix.deal.document.attach' || ev.entity_id !== `${fresh.id}:attach:1` || ev.status !== 'pending' || Number(ev.attempts) !== 0 || ev.external_call_started_at != null || ev.locked_until != null) p.push('the only open event is not the clean pending attach event of the new share');
    }
    if (!stale || stale.status !== 'revoked') p.push(`share ${TARGET.staleShareId} is not revoked`);
  } else if (phase === 'verify') {
    p.push(...commonProblems(st));
  }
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

module.exports = { main, parseArgs, makeFetchGuard, makeGuardedApi, makeScopedStore, documentProblems, commonProblems, phaseProblems, TARGET, PHASES };
