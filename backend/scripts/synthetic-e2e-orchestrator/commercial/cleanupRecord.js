// The manual cleanup of a finished Commercial run, as a RECORD. Nothing here calls Bitrix24, S3, Razorpay or the database: the operator acts and confirms.
// Order is enforced: the Case reference on the Deal may be cleared only after the test file was removed, with the Deal ID and this record retained.
// (Without its reference the Deal can no longer be verified, so a file could not be withdrawn through the application afterwards.)
const fs = require('fs');
const path = require('path');

const CONFIRMATIONS = Object.freeze({ 'deal-ownership-checked': 'dealOwnershipCheckedAt', 'file-removed': 'fileRemovedAt', 'deal-junked': 'dealMovedToJunkAt', 'reference-cleared': 'referenceClearedAt', 'webhook-removed': 'razorpayWebhookRemovedAt' });
const recordPath = (runDir) => path.join(runDir, 'cleanup-record.json');

function newRecord(manifest) {
  const target = manifest.target || {};
  return {
    runId: manifest.runId, travelType: manifest.travelType, requestId: target.requestId || null, caseId: target.caseId || null, caseReference: target.caseReference || null,
    dealId: target.dealId || null, dealVerification: (manifest.deal && manifest.deal.verification) || 'pending', dealOwnershipCheckedAt: null, storedObjects: [...new Set(manifest.storageKeys || [])], bucket: manifest.bucket || null,
    retained: 'All database rows and audit records, and the S3 objects, are kept. Nothing is deleted by the harness.',
    fileRemovedAt: null, dealMovedToJunkAt: null, referenceClearedAt: null, razorpayWebhookRemovedAt: null,
  };
}

function confirm(record, what, now = new Date()) {
  const field = CONFIRMATIONS[what];
  if (!field) throw Object.assign(new Error(`unknown confirmation ${what}`), { code: 'unknown_confirmation' });
  if (what !== 'webhook-removed' && !record.dealId) throw Object.assign(new Error('the Deal ID is not recorded'), { code: 'deal_id_not_recorded' });
  // An ID alone is not proof of whose Deal it is. Unless the application verified it, the operator first checks the reference and patient name on the Deal.
  if (!['webhook-removed', 'deal-ownership-checked'].includes(what) && record.dealVerification !== 'verified' && !record.dealOwnershipCheckedAt) {
    throw Object.assign(new Error('the Deal is not verified: check its reference and patient name, then confirm deal-ownership-checked'), { code: 'deal_ownership_not_checked' });
  }
  if (what === 'reference-cleared' && !record.fileRemovedAt) throw Object.assign(new Error('remove the test file first'), { code: 'file_not_removed_yet' });
  return { ...record, [field]: record[field] || now.toISOString() };
}

function loadOrCreate(runDir, manifest) {
  const fresh = newRecord(manifest);
  if (!fs.existsSync(recordPath(runDir))) return fresh;
  const kept = JSON.parse(fs.readFileSync(recordPath(runDir), 'utf8'));
  // A Deal recorded or verified after the record was first written (a resume) is taken from the manifest; confirmations are kept.
  return { ...kept, dealId: kept.dealId || fresh.dealId, dealVerification: fresh.dealId ? fresh.dealVerification : kept.dealVerification };
}
const save = (runDir, record) => fs.writeFileSync(recordPath(runDir), JSON.stringify(record, null, 2));

module.exports = { CONFIRMATIONS, newRecord, confirm, loadOrCreate, save, recordPath };
