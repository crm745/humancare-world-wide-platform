// Hosted Checkout HTTP layer. All rules live in checkout-session.service.js; the HTML and headers in checkout-page.js.
//
//   POST /invoices/:invoiceId/checkout-sessions   authenticated patient       -> { checkoutPath, expiresAt }   (mounted with the invoices router)
//   GET  /checkout/:token                         public, the token is the key -> the hosted Checkout page, once
//   GET|POST /checkout/return/:ret                public                      -> 303 to humancare://payment-return?invoice=..&result=..
//
// The page and the session routes read no Payment, call no Razorpay and log no token, body or header. Only a POSTed Razorpay callback is verified on the
// server (checkout-return-verify.js) and, when it PROVES a capture, applied through the existing guarded webhook path; nothing the browser says is trusted.
const { prisma } = require('../../db/prisma');
const service = require('./checkout-session.service');
const page = require('./checkout-page');
const returnVerify = require('./checkout-return-verify');

async function postCheckoutSession(req, res) {
  res.set('Cache-Control', 'no-store');
  const session = await service.createCheckoutSession({ userId: Number(req.user.id), invoiceId: req.params.invoiceId });
  return res.status(201).json(session);
}

// What the person is told for each way a session can fail. Fixed texts; never a reason that would help someone probe.
const MESSAGES = Object.freeze({
  invalid: [400, 'This payment link is not valid', 'Please return to the app and start the payment again.'],
  expired: [410, 'This payment link has expired', 'Please return to the app and start the payment again.'],
  used: [410, 'This payment link was already used', 'Please return to the app and start the payment again.'],
  unavailable: [409, 'Payment is not available right now', 'Please return to the app to check your invoice.'],
});

// The session token is single-use, and redeeming it is what uses it up. So ONLY a real browser document navigation may redeem it: a HEAD request
// (Express answers it with the GET handler), a prefetch / prerender (Purpose / Sec-Purpose) or any fetch whose Sec-Fetch-Dest is present and is not
// "document" (an image, a script, a fetch(), an iframe ...) must never reach openCheckout. A browser that sends none of these headers is treated as a
// plain navigation, exactly as before.
function isDocumentNavigation(req) {
  if (req.method !== 'GET') return false;
  const purpose = `${req.get('Sec-Purpose') || ''};${req.get('Purpose') || ''}`.toLowerCase();
  if (/prefetch|prerender/.test(purpose)) return false;
  const dest = req.get('Sec-Fetch-Dest');
  if (dest !== undefined && String(dest).trim().toLowerCase() !== 'document') return false;
  return true;
}

async function getCheckoutPage(req, res) {
  const accepted = isDocumentNavigation(req);
  if (!accepted) {
    // Harmless and never cached: nothing is read, nothing is consumed, and no token or payment detail is echoed.
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    return res.status(204).end();
  }
  const result = await service.openCheckout({ token: req.params.token });
  const scriptNonce = page.nonce();
  if (result.outcome === 'ready') {
    res.set(page.securityHeaders(scriptNonce));
    return res.status(200).send(page.renderCheckoutPage(result.config, scriptNonce));
  }
  const [status, title, message] = MESSAGES[result.outcome] || MESSAGES.unavailable;
  res.set(page.securityHeaders(scriptNonce));
  return res.status(status).send(page.renderMessagePage({ title, message, appLink: service.appLink(result.invoiceId, result.outcome === 'expired' ? 'expired' : 'unavailable') }));
}

// Razorpay posts here after a redirect-mode payment (application/x-www-form-urlencoded), and the hosted page itself navigates here (GET) when the
// patient cancels. Only the allow-listed word is derived; the body is never stored, logged or echoed.
async function handleReturn(req, res) {
  let result = service.classifyReturn(req.method, { body: req.body, query: req.query });
  // A callback POST is also VERIFIED on the server (signature + Razorpay's own answer) and, when it proves a capture, applied through the same guarded path
  // as the webhook, so the app sees "paid" at once. It never throws; whatever it answers, the webhook remains the fallback. A bad signature is "failed".
  if (req.method === 'POST') {
    const claims = service.returnClaims(req.params.ret);
    if (claims) {
      const verdict = await returnVerify.verifyCheckoutReturn({ claims, body: req.body }, { db: prisma });
      const gatewayFailed = verdict.status === 'not_captured' && verdict.code === 'gateway_status_failed'; // Razorpay itself says the payment failed
      if (verdict.status === 'bad_signature' || verdict.status === 'mismatch' || gatewayFailed) result = 'failed';
    }
  }
  const location = service.returnLocation({ ret: req.params.ret, result });
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Location: location });
  res.status(303).type('html').send(page.renderMessagePage({
    title: 'Returning to HumanCare', message: 'If the app does not open automatically, tap the button below.', appLink: location,
  }));
}

module.exports = { postCheckoutSession, getCheckoutPage, handleReturn, isDocumentNavigation };
