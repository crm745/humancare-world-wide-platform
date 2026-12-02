// Logic of scripts/send-test-razorpay-webhook.js: builds a SIGNED, SYNTHETIC Razorpay webhook event and (only with --send) posts it to a LOCAL receiver or a
// Cloudflare quick-tunnel in front of it, so the whole receive -> inbox -> worker -> payment path can be exercised without a real payment. Testable: nothing
// here reads a file or the environment at import, and `post` is injectable.
//
// SAFETY (all enforced here, before any network call):
//   - TEST MODE only: RAZORPAY_KEY_ID must be an rzp_test_ key, PAYMENTS_ENABLED=true, NODE_ENV not production. It uses RAZORPAY_WEBHOOK_SECRET, which it reads from
//     the environment, signs with, and NEVER prints, logs or puts in an error.
//   - the target must be http://localhost[:port] / 127.0.0.1 or an https://<name>.trycloudflare.com address. The production host, any other host and any URL with
//     credentials, a query or a fragment are refused. The path is always /integrations/razorpay/webhook.
//   - DRY RUN by default: it prints the plan (event, ids, amounts, target host) and sends nothing. --send is required to post.
//   - it only ever talks to the receiver you name. It never calls Razorpay and never touches a database. What the receiver stores is what the receiver stores.
// Output is fixed words and HTTP status numbers only: never a signature, a secret or the body.
const crypto = require('crypto');

const PATH = '/integrations/razorpay/webhook';
const PAYMENT_ID = /^pay_[A-Za-z0-9]{1,60}$/;
const ORDER_ID = /^order_[A-Za-z0-9]{1,58}$/;
const EVENT_ID = /^[A-Za-z0-9_.:-]{8,128}$/;
const EVENTS = Object.freeze(['payment.captured', 'payment.failed', 'order.paid']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const TUNNEL_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.trycloudflare\.com$/;

class Refusal extends Error {
  constructor(code) { super(code); this.name = 'Refusal'; this.code = code; }
}
const refuse = (code) => { throw new Refusal(code); };

// --url <base> --event <name> --order-id order_x --payment-id pay_x --amount-minor N [--currency INR] [--event-id id] [--bad-signature] [--twice] [--send]
function parseArgs(argv) {
  const out = { send: false, badSignature: false, twice: false, currency: 'INR' };
  const flags = { '--send': 'send', '--bad-signature': 'badSignature', '--twice': 'twice' };
  const values = { '--url': 'url', '--event': 'event', '--order-id': 'orderId', '--payment-id': 'paymentId', '--amount-minor': 'amountMinor', '--currency': 'currency', '--event-id': 'eventId' };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (seen.has(arg)) refuse('argument_repeated');
    seen.add(arg);
    if (flags[arg]) { out[flags[arg]] = true; continue; }
    if (!values[arg]) refuse('unknown_argument');
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) refuse('argument_value_missing');
    out[values[arg]] = value;
    i += 1;
  }
  if (!EVENTS.includes(out.event)) refuse('event_invalid');
  if (!ORDER_ID.test(out.orderId || '')) refuse('order_id_invalid');
  if (out.event !== 'order.paid' && !PAYMENT_ID.test(out.paymentId || '')) refuse('payment_id_invalid');
  if (!/^[1-9]\d{0,11}$/.test(out.amountMinor || '')) refuse('amount_invalid');
  out.amountMinor = Number(out.amountMinor);
  if (!Number.isSafeInteger(out.amountMinor)) refuse('amount_invalid');
  if (!/^[A-Z]{3}$/.test(out.currency)) refuse('currency_invalid');
  if (out.eventId !== undefined && !EVENT_ID.test(out.eventId)) refuse('event_id_invalid');
  if (!out.url) refuse('url_missing');
  return out;
}

// The receiver address, or a refusal. Only a local server or a Cloudflare quick tunnel; never the production host or anything else.
function targetOf(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { return refuse('url_invalid'); }
  if (url.username || url.password || url.search || url.hash) refuse('url_not_plain');
  if (url.pathname !== '/' && url.pathname !== '') refuse('url_must_be_a_base_address');
  const local = LOCAL_HOSTS.has(url.hostname) && url.protocol === 'http:';
  const tunnel = TUNNEL_HOST.test(url.hostname) && url.protocol === 'https:' && !url.port;
  if (!local && !tunnel) refuse('target_not_local_or_tunnel');
  return { href: `${url.origin}${PATH}`, host: url.host, kind: local ? 'local' : 'tunnel' };
}

function environmentProblem(env) {
  if (env.NODE_ENV === 'production') return 'node_env_production';
  if (env.PAYMENTS_ENABLED !== 'true') return 'payments_disabled';
  if (typeof env.RAZORPAY_KEY_ID !== 'string' || !/^rzp_test_[A-Za-z0-9]{6,40}$/.test(env.RAZORPAY_KEY_ID)) return 'not_test_mode_key';
  const secret = env.RAZORPAY_WEBHOOK_SECRET;
  if (typeof secret !== 'string' || secret.length < 16 || secret !== secret.trim()) return 'webhook_secret_unusable';
  return null;
}

// The exact bytes that are signed and sent.
function buildBody({ event, orderId, paymentId, amountMinor, currency }, nowSeconds) {
  const envelope = { entity: 'event', event, created_at: nowSeconds, payload: {} };
  if (event === 'order.paid') {
    envelope.payload.order = { entity: { id: orderId, entity: 'order', amount: amountMinor, amount_paid: amountMinor, currency, status: 'paid' } };
  } else {
    const captured = event === 'payment.captured';
    envelope.payload.payment = { entity: { id: paymentId, entity: 'payment', order_id: orderId, amount: amountMinor, currency, status: captured ? 'captured' : 'failed', captured } };
  }
  return Buffer.from(JSON.stringify(envelope), 'utf8');
}

const sign = (body, secret) => crypto.createHmac('sha256', secret).update(body).digest('hex');

async function defaultPost(href, { headers, body }) {
  const res = await fetch(href, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(15000) });
  return res.status;
}

/**
 * @param args parsed arguments, @param ctx { env, now?, post?, eventIdSuffix? }
 * Resolves { status: 'dry_run' | 'sent' | 'refused', ... }. A refusal is a short code. Sent resolves the HTTP statuses (numbers only).
 */
async function run(args, { env, now = () => new Date(), post = defaultPost } = {}) {
  try {
    const problem = environmentProblem(env);
    if (problem) refuse(problem);
    const target = targetOf(args.url);
    const nowSeconds = Math.floor(now().getTime() / 1000);
    const body = buildBody(args, nowSeconds);
    const eventId = args.eventId || `evt_test_${crypto.randomBytes(8).toString('hex')}`;
    const signature = args.badSignature ? crypto.randomBytes(32).toString('hex') : sign(body, env.RAZORPAY_WEBHOOK_SECRET);
    const plan = { event: args.event, orderId: args.orderId, ...(args.paymentId && { paymentId: args.paymentId }), amountMinor: args.amountMinor, currency: args.currency, eventId, target: target.host, targetKind: target.kind, badSignature: args.badSignature, deliveries: args.twice ? 2 : 1 };
    if (!args.send) return { status: 'dry_run', plan };
    const headers = { 'Content-Type': 'application/json', 'X-Razorpay-Signature': signature, 'X-Razorpay-Event-Id': eventId };
    const statuses = [];
    for (let i = 0; i < plan.deliveries; i += 1) statuses.push(await post(target.href, { headers, body }));
    return { status: 'sent', plan, httpStatuses: statuses };
  } catch (err) {
    if (err instanceof Refusal) return { status: 'refused', code: err.code };
    return { status: 'refused', code: 'send_failed' }; // never the message: it could quote the URL
  }
}

module.exports = { parseArgs, targetOf, environmentProblem, buildBody, sign, run, Refusal, EVENTS, PATH };
