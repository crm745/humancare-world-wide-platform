// Admin endpoints for Deal reviews (behind the Admin login; see admin.routes.js). See deal-review.js.
//   GET  /admin/deal-reviews                                 any Admin: open reviews, quarantined events, payments received during review, waiting events
//   POST /admin/cases/:id/deal-review/resolve                Superadmin: { action: "resume" | "complete", reasonCode }
//   POST /admin/deal-reviews/quarantined/:id/dismiss         Superadmin: { reasonCode }
const { listDealReviews, resolveDealReview, dismissQuarantinedEvent } = require('./deal-review');

const actorOf = (req) => ({ id: req.user && req.user.id, role: req.user && req.user.adminRole });
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

async function getDealReviews(req, res, next) {
  try {
    res.json(await listDealReviews());
  } catch (err) {
    next(err);
  }
}

async function postResolveDealReview(req, res, next) {
  try {
    const { action, reasonCode } = bodyOf(req);
    res.json(await resolveDealReview({ caseId: req.params.id, actor: actorOf(req), action, reasonCode }));
  } catch (err) {
    next(err);
  }
}

async function postDismissQuarantined(req, res, next) {
  try {
    res.json(await dismissQuarantinedEvent({ inboxEventId: req.params.id, actor: actorOf(req), reasonCode: bodyOf(req).reasonCode }));
  } catch (err) {
    next(err);
  }
}

module.exports = { getDealReviews, postResolveDealReview, postDismissQuarantined };
