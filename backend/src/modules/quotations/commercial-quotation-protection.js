// A COMMERCIAL Case whose quotation the patient accepted, or that has an invoice, takes no further publication and no new version, from anyone. The accepted
// version is never replaced, superseded or edited, and there is no amendment workflow. Private Charter has its own module: private-charter-quotation-protection.js.
// Read only.
const PROTECTIONS = Object.freeze({
  accepted_quotation_immutable: 'The patient has accepted a quotation of this Case. It cannot be replaced, and no other version can be published or created.',
  case_has_invoice: 'This Case already has an invoice, so no quotation version can be published or created.',
});

const protection = (code) => ({ code, message: PROTECTIONS[code] });

// -> null, or { code, message }.
async function commercialProtection(db, caseId) {
  if (await db.caseQuotation.findFirst({ where: { caseId, liveSlot: 1, status: 'accepted' }, select: { id: true } })) return protection('accepted_quotation_immutable');
  if (await db.invoice.findFirst({ where: { caseId }, select: { id: true } })) return protection('case_has_invoice');
  return null;
}

module.exports = { commercialProtection, PROTECTIONS };
