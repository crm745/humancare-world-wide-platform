// The detection half of the quotation synchronization: given a Deal that was ALREADY read (by the inbound processor), decide
// whether the Quotation PDF, amount or currency differ from what HumanCare last stored, and if so record ONE durable
// "bitrix.quotation.sync" outbox event. Nothing here calls Bitrix24, reads a file or writes a quotation.
//
// ENTITY TYPE: "bitrix_deal_quotation" (entity id = the Deal id). The Deal worker's claim blocks a Deal event behind any earlier
// unfinished event of the same entity type and id; a separate entity type means quotation work never blocks, and is never blocked by,
// Deal creation or document sharing.
//
// IDEMPOTENCY: one unique key per (Case, head version, head revision, file id, hash of the raw amount and currency). The same observation
// can be queued only once, however many webhooks and reconciliation passes report it. The head version AND revision are part of the key so
// that going back to an earlier value (A, then B, then A, then B) is a new event, not a refused duplicate: an unpublished working version
// is updated IN PLACE (same version number, revision + 1), so the version alone would repeat the key. Revision 0 keeps the original key format.
// STALE EVENTS: an event carries identifiers only; the processor re-reads the live Deal and compares it with the head, so an old event can never
// write older content over newer content.
const crypto = require('crypto');
const { rawText, splitBitrixMoney } = require('./quotation-money');

const QUOTATION_SYNC_EVENT = 'bitrix.quotation.sync';
const QUOTATION_ENTITY_TYPE = 'bitrix_deal_quotation';
// Verified Deal field codes (Quotation PDF - single file; Final Quotation Amount; Final Quotation Currency).
const QUOTATION_FIELD = Object.freeze({ FILE: 'UF_CRM_1794985313', AMOUNT: 'UF_CRM_6A3399F56ECFF', CURRENCY: 'UF_CRM_6A23F4E86AA45' });
// A Deal in these Category 38 stages is finished: no quotation work is queued for it.
const CLOSED_STAGES = new Set(['C38:WON', 'C38:LOSE']);

// The quotation fields of a profile as { FILE, AMOUNT, CURRENCY }, or null when they are missing or not usable. FILE must be a UF_CRM_ file
// field; AMOUNT and CURRENCY are each a UF_CRM_ user field or the standard Deal field (OPPORTUNITY / CURRENCY_ID); the three must differ. Anything
// else gives null, and the callers refuse (fail closed): no other profile's fields are ever substituted.
const UF_CODE = /^UF_CRM_[A-Za-z0-9_]{1,60}$/;
function quotationFieldsOf(fields) {
  if (!fields || typeof fields !== 'object') return null;
  const { FILE, AMOUNT, CURRENCY } = fields;
  if (typeof FILE !== 'string' || !UF_CODE.test(FILE)) return null;
  if (typeof AMOUNT !== 'string' || !(UF_CODE.test(AMOUNT) || AMOUNT === 'OPPORTUNITY' || AMOUNT === 'opportunity')) return null;
  if (typeof CURRENCY !== 'string' || !(UF_CODE.test(CURRENCY) || CURRENCY === 'CURRENCY_ID' || CURRENCY === 'currencyId')) return null;
  if (new Set([FILE, AMOUNT, CURRENCY]).size !== 3) return null;
  return { FILE, AMOUNT, CURRENCY };
}
const NO_FILE = 'none';

const FILE_ID = /^[1-9]\d{0,17}$/;

// The quotation fields a profile may use, or null (fail closed). On top of quotationFieldsOf: the Quotation PDF must be a SINGLE-file field, and a
// profile other than the test pipeline (whose single-file field was verified earlier and is left exactly as it was) must SAY so with
// `quotationFileMultiple: false`. Missing, true or any other value is refused, so multiplicity is never assumed.
function quotationFieldsForProfile(profile) {
  const fields = quotationFieldsOf(profile && profile.quotationFields);
  if (!fields) return null;
  if (profile.name === 'ga' || profile.name === 'mvt' || profile.name === 'marine') return profile.quotationFileMultiple === true ? fields : null;
  if (profile.name !== 'test' && profile.quotationFileMultiple !== false) return null;
  if (profile.name === 'test' && profile.quotationFileMultiple !== undefined && profile.quotationFileMultiple !== false) return null;
  return fields;
}

function fileIdOf(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry) && FILE_ID.test(String(entry.id))) return String(entry.id);
  if ((typeof entry === 'string' || typeof entry === 'number') && FILE_ID.test(String(entry))) return String(entry);
  return 'invalid';
}

/** { fileId: '65834' | 'none' | 'invalid', amountRaw, currencyRaw } from a Deal as crm.deal.get returns it. A single-file field is ONE object
 *  ({ id, ... }) or empty; a list is accepted only when `profile.quotationFileMultiple === true` (e.g. GA Category 18). */
function readQuotationSignature(deal, fields = QUOTATION_FIELD, profile = null) {
  const value = deal ? deal[fields.FILE] : undefined;
  let fileId;
  if (value === undefined || value === null || value === false || value === '' || (Array.isArray(value) && value.length === 0)) fileId = NO_FILE;
  else if (Array.isArray(value)) fileId = profile && profile.quotationFileMultiple === true ? fileIdOf(value[value.length - 1]) : 'invalid';
  else fileId = fileIdOf(value);

  if (profile && profile.name === 'mvt') {
    const { amountRaw, currencyRaw } = splitBitrixMoney(rawText(deal && deal[fields.AMOUNT], 64));
    return { fileId, amountRaw, currencyRaw };
  }

  const rawCurrency = rawText(deal && deal[fields.CURRENCY], 32);
  const currencyMap = profile && profile.quotationCurrencyOptions;
  const currencyRaw = rawCurrency && currencyMap && Object.prototype.hasOwnProperty.call(currencyMap, rawCurrency)
    ? currencyMap[rawCurrency]
    : rawCurrency;
  return { fileId, amountRaw: rawText(deal && deal[fields.AMOUNT], 64), currencyRaw };
}

// Does the head version already record exactly this observation?
function sameAsHead(signature, head) {
  if (!head) return signature.fileId === NO_FILE; // no quotation yet and no file: nothing to do
  return (signature.fileId === NO_FILE ? head.bitrixFileId == null : head.bitrixFileId === signature.fileId)
    && (head.bitrixAmountRaw ?? null) === signature.amountRaw && (head.bitrixCurrencyRaw ?? null) === signature.currencyRaw;
}

const moneyDigest = (s) => crypto.createHash('sha256').update(`${s.amountRaw ?? ''}|${s.currencyRaw ?? ''}`).digest('hex').slice(0, 16);

const quotationSyncKey = (caseId, headVersion, signature, headRevision = 0) => `bitrix.quotation.sync:case:${caseId}:v${headVersion}${headRevision > 0 ? `:r${headRevision}` : ''}:${signature.fileId}:${moneyDigest(signature)}`;

// HHC only: Category 22 may have closing stages of its own besides the standard ids on the profile, so Bitrix24's own CLOSED flag counts too.
const isClosedHomecareDeal = (profile, deal) => Boolean(profile && profile.name === 'hhc' && deal && deal.CLOSED === 'Y');

/**
 * -> { queued: boolean, reason }. `db` is the Prisma client (or a transaction). Safe to call any number of times.
 * reasons: queued | deal_closed | unchanged | file_unreadable | already_queued | quotation_not_configured
 * `profile` (a profile object of bitrix-profiles.js) selects the pipeline's quotation fields and closed stages and is stamped on the event; a profile
 * whose quotation fields are not configured queues nothing (fail closed). With no profile it is the test pipeline, exactly as before.
 */
async function detectAndEnqueueQuotationSync(db, caseRecord, deal, profile = null) {
  const fields = profile ? quotationFieldsForProfile(profile) : QUOTATION_FIELD;
  if (!fields) return { queued: false, reason: 'quotation_not_configured' };
  const closed = profile ? new Set(profile.closedStageIds) : CLOSED_STAGES;
  if (closed.has(deal && deal.STAGE_ID) || isClosedHomecareDeal(profile, deal)) return { queued: false, reason: 'deal_closed' };
  const signature = readQuotationSignature(deal, fields, profile);
  if (signature.fileId === 'invalid') return { queued: false, reason: 'file_unreadable' };
  const head = await db.caseQuotation.findFirst({
    where: { caseId: caseRecord.id }, orderBy: { versionNumber: 'desc' },
    select: { id: true, versionNumber: true, revision: true, bitrixFileId: true, bitrixAmountRaw: true, bitrixCurrencyRaw: true },
  });
  if (sameAsHead(signature, head)) return { queued: false, reason: 'unchanged' };
  try {
    await db.integrationOutbox.create({
      data: {
        eventType: QUOTATION_SYNC_EVENT, entityType: QUOTATION_ENTITY_TYPE, entityId: String(deal.ID), caseId: caseRecord.id,
        idempotencyKey: quotationSyncKey(caseRecord.id, head ? head.versionNumber : 0, signature, head && Number.isInteger(head.revision) ? head.revision : 0),
        payload: { caseId: caseRecord.id, dealId: String(deal.ID), fileId: signature.fileId, ...(profile ? { profile: profile.name } : {}) }, // identifiers only
        status: 'pending', nextAttemptAt: new Date(),
      },
    });
    return { queued: true, reason: 'queued' };
  } catch (err) {
    if (err && err.code === 'P2002') return { queued: false, reason: 'already_queued' };
    throw err;
  }
}

/**
 * Private Charter: the file under the SAME Bitrix24 file id was downloaded and holds other bytes than `version`. Detection above cannot see that (the
 * file id, amount and currency are unchanged), so this queues a synchronization that downloads and compares whatever they say. It writes no quotation:
 * every check of the synchronization, the scan and the publication still applies. One event per version revision and observed content.
 */
async function enqueueQuotationContentCheck(db, version, profile, observedSha256) {
  const signature = { fileId: version.bitrixFileId, amountRaw: version.bitrixAmountRaw ?? null, currencyRaw: version.bitrixCurrencyRaw ?? null };
  const key = quotationSyncKey(version.caseId, version.versionNumber, signature, version.revision);
  try {
    await db.integrationOutbox.create({
      data: {
        eventType: QUOTATION_SYNC_EVENT, entityType: QUOTATION_ENTITY_TYPE, entityId: String(version.bitrixDealId), caseId: version.caseId,
        idempotencyKey: `${key}:content:${String(observedSha256).slice(0, 16)}`,
        payload: { caseId: version.caseId, dealId: String(version.bitrixDealId), fileId: signature.fileId, profile: profile.name, verifyContent: true },
        status: 'pending', nextAttemptAt: new Date(),
      },
    });
    return { queued: true, reason: 'queued' };
  } catch (err) {
    if (err && err.code === 'P2002') return { queued: false, reason: 'already_queued' };
    throw err;
  }
}

module.exports = {
  QUOTATION_SYNC_EVENT, QUOTATION_ENTITY_TYPE, QUOTATION_FIELD, CLOSED_STAGES, NO_FILE, quotationFieldsOf, quotationFieldsForProfile,
  readQuotationSignature, sameAsHead, quotationSyncKey, detectAndEnqueueQuotationSync, enqueueQuotationContentCheck,
  isClosedHomecareDeal,
};
