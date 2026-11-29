// The review state of a Case, as quotation and payment code needs to know it. The values are stored in BitrixDealLink.syncStatus; the review itself is
// opened and settled in modules/bitrix/deal-review.js. Pure: no database, no network, and no dependency on the CRM modules.
const LOST_REVIEW = 'lost_review';
const WON_REVIEW = 'won_review';
const REFUND_REVIEW = 'refund_review'; // opened when a refund event is recorded (payments/razorpay-payment.store.js)
const REVIEW_STATUSES = Object.freeze([LOST_REVIEW, WON_REVIEW, REFUND_REVIEW]);
const ACTION_PAYMENT_DURING_REVIEW = 'payment.received_during_review';

const isReviewStatus = (status) => REVIEW_STATUSES.includes(status);
// `caseRecord` loaded with bitrixDealLink { syncStatus }. A Case without a loaded link is not under review.
const isUnderDealReview = (caseRecord) => Boolean(caseRecord && caseRecord.bitrixDealLink && isReviewStatus(caseRecord.bitrixDealLink.syncStatus));

module.exports = { LOST_REVIEW, WON_REVIEW, REFUND_REVIEW, REVIEW_STATUSES, ACTION_PAYMENT_DURING_REVIEW, isReviewStatus, isUnderDealReview };
