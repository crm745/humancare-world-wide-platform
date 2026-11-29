// WHO MAY ALLOW A PART PAYMENT.
//
// PRIVATE CHARTER: the invoice's own authorization (`allowPartialPayment`, set by an Admin) counts, as before.
//
// EVERY OTHER SERVICE (Commercial Airlines): approved policy is full settlement by default, with a part payment only when OPERATIONS explicitly authorizes it.
// There is no Operations authority in this system yet: Admin accounts are "admin" or "superadmin", and an invoice's authorization record holds an Admin id and
// a time, nothing that says that Admin acted for Operations. So no existing record counts, and none can be created: this fails CLOSED, also when the invoice
// was loaded without its service. Existing invoices, authorization fields, payments and audit rows are not changed. Once an Operations authority is decided,
// it is checked HERE (and only here).
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');

const operationsAuthorizationAvailable = () => false;

const serviceKeyOf = (invoice) => invoice && invoice.case && invoice.case.serviceRequest && invoice.case.serviceRequest.serviceKey;
const isPrivateCharterInvoice = (invoice) => serviceKeyOf(invoice) === PRIVATE_CHARTER_KEY;

// May a part payment be taken on this invoice? `invoice` as payment-orders.store.js loadInvoice returns it (with its Case's service).
const partialPaymentAllowed = (invoice) => Boolean(invoice && invoice.allowPartialPayment) && (isPrivateCharterInvoice(invoice) || operationsAuthorizationAvailable());

module.exports = { operationsAuthorizationAvailable, partialPaymentAllowed, isPrivateCharterInvoice };
