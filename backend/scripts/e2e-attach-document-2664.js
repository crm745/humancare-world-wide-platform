// *** RETIRED (2026-11-26). main() refuses at once: no environment is loaded, no database is opened and Bitrix24 is not contacted. ***
// The former live attachment of one JPEG to one test-pipeline Deal.
// It was a one-off run against fixed records of an earlier test database. Those record ids mean nothing in humancare_dev (the same numbers may be other
// records there), so they are not carried over. TARGET is kept only as the fixture of the guard functions' safe tests; it is never looked up anywhere.
// For development work use src/deal-document-attach-worker.js (humancare_dev only, readiness check by default, --once --case-id for one Case).
const crypto = require('crypto');

const TARGET = Object.freeze({
  caseId: 2206, caseReference: 'CASE-3206', requestId: 3845,
  documentId: 2664, documentName: 'WhatsApp Image 2026-10-29 at 12.03.51 AM.jpeg', documentRequestId: 2, caseDocumentId: 708, detectedType: 'jpeg',
  shareId: 6, generation: 1, shareToken: 'HC-D2664G1-6beaf795', eventId: 423,
  dealId: '21760', entityTypeId: 2, fileKey: 'ufCrm_1794832401', portalHost: 'b24-4orefh.bitrix24.in',
  preservedFileIds: Object.freeze(['65616', '65618']),
  otherShares: Object.freeze([{ id: 4, documentId: 2662, fileId: '65616' }, { id: 5, documentId: 2663, fileId: '65618' }]),
  staleShareId: 3, staleFileId: '65608',
  maxReads: 3, maxUpdates: 1,
});
const PHASES = ['attach', 'verify'];

class RunError extends Error {
  constructor(message) { super(`Attach document 2664: ${message}`); this.name = 'RunError'; }
}
const refuse = (message) => new RunError(message);
const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function parseArgs(argv) {
  const out = { phase: null, execute: false, confirmed: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--phase') { out.phase = argv[i + 1]; i += 1; } else if (arg === '--execute') out.execute = true;
    else if (arg === '--confirm') {
      if (argv[i + 1] !== TARGET.caseReference) throw refuse(`--confirm must be followed by ${TARGET.caseReference}.`);
      out.confirmed = true;
      i += 1;
    } else throw refuse(`unknown argument "${String(arg).slice(0, 30)}". Use: --phase <${PHASES.join('|')}> [--execute --confirm ${TARGET.caseReference}].`);
  }
  if (!PHASES.includes(out.phase)) throw refuse(`--phase must be one of ${PHASES.join(', ')}.`);
  if (out.execute && !out.confirmed) throw refuse(`--execute needs --confirm ${TARGET.caseReference}.`);
  if (out.confirmed && !out.execute) throw refuse('--confirm only applies together with --execute.');
  if (out.execute && out.phase !== 'attach') throw refuse(`phase ${out.phase} is read-only; --execute is not accepted.`);
  return out;
}

// ---- the HTTP layer ------------------------------------------------------------------------------------------------------------------
// crm.item.update only when allowed, ONCE, for Deal 21760, only the Documents field, and only the exact list: numeric 65616, numeric 65618, ONE pair.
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
      const keeps = Array.isArray(list) && list.length === TARGET.preservedFileIds.length + 1
        && TARGET.preservedFileIds.every((id, i) => list[i] && typeof list[i] === 'object' && !Array.isArray(list[i]) && Object.keys(list[i]).join() === 'id' && list[i].id === Number(id));
      const pair = Array.isArray(list) && Array.isArray(list[list.length - 1]) && list[list.length - 1].length === 2 && list[list.length - 1].every((p) => typeof p === 'string' && p !== '');
      if (!keeps || !pair) return deny(`the list must keep ${TARGET.preservedFileIds.map((id) => `{ id: ${id} }`).join(' and ')} (numeric, in this order) and add exactly one [name, base64] pair`);
      state.updates += 1;
    } else return deny('only crm.item.get and crm.item.update are allowed');
    return nativeFetch(url, init);
  };
  return { guardedFetch, state };
}

// ---- the Bitrix surface the worker sees ----------------------------------------------------------------------------------------------------
// The FIRST read must be exactly [65616, 65618] (checked before any update); later reads (the worker's verification) are returned for the worker to judge.
function makeGuardedApi(realApi, env, fetchGuard, { allowUpdate, expectedName, expectedSha256 }) {
  const { guardedFetch, state } = fetchGuard;
  const api = { state, BitrixDealCallError: realApi.BitrixDealCallError, reads: 0 };
  api.getDealFiles = async (dealId) => {
    if (String(dealId) !== TARGET.dealId) { state.refused.push('getDealFiles(other deal)'); throw new Error('Only Deal 21760 may be read.'); }
    api.reads += 1;
    const read = await realApi.getDealFiles(TARGET.dealId, { env, fetchImpl: guardedFetch });
    if (api.reads === 1 && (read.status !== 'ok' || !sameList(read.ids, TARGET.preservedFileIds))) {
      state.refused.push('unexpected first read');
      throw new Error(`The Deal's files are not exactly [${TARGET.preservedFileIds.join(', ')}] before the update. Stopped before any change.`);
    }
    return read;
  };
  api.updateDealFiles = async (dealId, entries, options = {}) => {
    if (!allowUpdate) { state.refused.push('updateDealFiles'); throw new Error('No Bitrix update is allowed in this phase.'); }
    if (String(dealId) !== TARGET.dealId || options.allowEmpty) { state.refused.push('updateDealFiles(args)'); throw new Error('Only a non-empty list for Deal 21760 may be sent.'); }
    const keep = Array.isArray(entries) ? entries.slice(0, -1) : [];
    const add = Array.isArray(entries) ? entries[entries.length - 1] : null;
    const ok = Array.isArray(entries) && entries.length === TARGET.preservedFileIds.length + 1
      && TARGET.preservedFileIds.every((id, i) => keep[i] && String(keep[i].id) === id && keep[i].fileData === undefined)
      && add && Array.isArray(add.fileData) && add.id === undefined;
    if (!ok) { state.refused.push('updateDealFiles(shape)'); throw new Error(`The update must keep files ${TARGET.preservedFileIds.join(' and ')} (in order) and add exactly one new file.`); }
    const [name, base64] = add.fileData;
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

// The worker's store with its door narrowed to ONE event of Case 2206.
function makeScopedStore(realStore, eventId) {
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
  };
}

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

// What the attach phase needs: the exact share, event and document, the two earlier PDFs attached as recorded, nothing else open.
function attachProblems(st) {
  const p = [];
  const { c } = st;
  if (!c) return ['case 2206 not found'];
  if (c.reference_number !== TARGET.caseReference || Number(c.service_request_id) !== TARGET.requestId) p.push('the Case or request is not CASE-3206 / request 3845');
  if (c.service_key !== 'privatecharter' || c.review_status !== 'approved') p.push('the request is not an approved Private Charter request');
  if (String(c.bitrix_deal_id) !== TARGET.dealId) p.push(`the Case's Deal id is not ${TARGET.dealId}`);
  if (c.file_locked_until != null && new Date(c.file_locked_until).getTime() > Date.now()) p.push('the Deal file lease is held by another process');
  const share = st.shares.find((s) => s.id === TARGET.shareId);
  p.push(...documentProblems(st.doc, share && share.sha256));
  if (!share) p.push(`share ${TARGET.shareId} not found`);
  else {
    if (share.requestDocumentId !== TARGET.documentId || share.generation !== TARGET.generation || share.shareToken !== TARGET.shareToken || Number(share.dealLinkId) !== Number(c.link_id)) p.push(`share ${TARGET.shareId} is not generation ${TARGET.generation} of document ${TARGET.documentId} on this Deal link`);
    if (share.detectedType !== TARGET.detectedType) p.push(`share ${TARGET.shareId} is not a ${TARGET.detectedType}`);
    if (share.status !== 'authorized' || share.tryCount !== 1 || share.attempts !== 0 || share.bitrixFileId != null || share.fileIdsBefore != null) p.push(`share ${TARGET.shareId} is not a fresh, never-sent "authorized" share`);
  }
  if (st.shares.filter((s) => s.requestDocumentId === TARGET.documentId && s.id !== TARGET.shareId && s.status !== 'revoked').length) p.push('another active share exists for this document');
  for (const o of TARGET.otherShares) {
    const s = st.shares.find((x) => x.id === o.id);
    if (!s || s.status !== 'attached' || String(s.bitrixFileId) !== o.fileId || s.requestDocumentId !== o.documentId) p.push(`share ${o.id} is not attached as file ${o.fileId}`);
  }
  const stale = st.shares.find((s) => s.id === TARGET.staleShareId);
  if (!stale || stale.status !== 'revoked') p.push(`share ${TARGET.staleShareId} is not revoked`);
  const open = st.events.filter((e) => ['pending', 'ambiguous', 'processing'].includes(e.status));
  const ev = st.events.find((e) => Number(e.id) === TARGET.eventId);
  if (!ev || ev.event_type !== 'bitrix.deal.document.attach' || ev.entity_id !== `${TARGET.shareId}:attach:1`) p.push(`event ${TARGET.eventId} is not the attach event of share ${TARGET.shareId}`);
  else if (ev.status !== 'pending' || Number(ev.attempts) !== 0 || ev.external_call_started_at != null || ev.locked_until != null || ev.last_error != null) p.push(`event ${TARGET.eventId} is not a clean pending event (status ${ev.status}, attempts ${ev.attempts})`);
  if (!sameList(open.map((e) => Number(e.id)), [TARGET.eventId])) p.push(`open events of the Case are [${open.map((e) => e.id).join(', ')}], expected exactly [${TARGET.eventId}]`);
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

module.exports = { main, parseArgs, makeFetchGuard, makeGuardedApi, makeScopedStore, documentProblems, attachProblems, TARGET, PHASES };
