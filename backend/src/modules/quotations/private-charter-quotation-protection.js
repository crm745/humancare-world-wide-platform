// A PRIVATE CHARTER Case whose quotation the patient accepted, or that has an invoice or a payment, takes no further PUBLICATION and no Admin-created
// replacement version: the accepted version, the invoice and every payment credit stay as they are, and no second full-value invoice can arise.
// Bitrix24 quotation DRAFT SYNCHRONIZATION (quotation-sync.service.js) remains allowed: incoming Bitrix changes still synchronize as unpublished
// `draft` versions (workingSlot: 1) without replacing the accepted quotation, without being publishable, and without touching existing invoices or
// payments. A change of price requires an explicit amendment workflow that accounts for them; there is none. Read only. (Commercial: commercial-quotation-protection.js.)
const PROTECTIONS = Object.freeze({
  case_has_payment: 'A payment is pending or has been received for this Case, so its accepted quotation cannot be replaced and no new version can be published. Incoming Bitrix drafts stay unpublished, and the invoice and payments are unchanged. Amendments are not available in the Admin Portal: contact Finance about any change of price.',
  case_has_invoice: 'This Case already has an invoice, so its accepted quotation cannot be replaced and no new version can be published. Incoming Bitrix drafts stay unpublished, and the invoice is unchanged. Amendments are not available in the Admin Portal: contact Finance about any change of price.',
  accepted_quotation_immutable: 'The patient has accepted a quotation of this Case, so it cannot be replaced and no new version can be published. Incoming Bitrix drafts stay unpublished. Amendments are not available in the Admin Portal: contact Operations about any change.',
});
// A failed or cancelled attempt moved no money; its invoice still protects the Case.
const MONEY_STATUSES = ['pending', 'completed'];

const protection = (code) => ({ code, message: PROTECTIONS[code] });

// -> null, or { code, message }. The most consequential reason is named.
async function privateCharterProtection(db, caseId) {
  if (await db.payment.findFirst({ where: { caseId, status: { in: MONEY_STATUSES } }, select: { id: true } })) return protection('case_has_payment');
  if (await db.invoice.findFirst({ where: { caseId }, select: { id: true } })) return protection('case_has_invoice');
  if (await db.caseQuotation.findFirst({ where: { caseId, liveSlot: 1, status: 'accepted' }, select: { id: true } })) return protection('accepted_quotation_immutable');
  return null;
}

module.exports = { privateCharterProtection, PROTECTIONS };
