// The ONLY thing the Cloudflare Tunnel may point at: a loopback server that passes exactly POST /integrations/razorpay/webhook to the isolated API, with the
// raw bytes and the signature header unchanged. Everything else is 404, so the API itself is never exposed. It does not verify signatures (the API does)
// and never logs a body. Received requests are kept in memory so the duplicate-delivery check can replay one to the local API.
const http = require('http');

const WEBHOOK_PATH = '/integrations/razorpay/webhook';
const MAX_BODY = 256 * 1024;
const FORWARDED_HEADERS = ['content-type', 'x-razorpay-signature', 'x-razorpay-event-id', 'user-agent'];
const KEPT = 50;

function forward({ upstreamPort, headers, body }) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: upstreamPort, method: 'POST', path: WEBHOOK_PATH, headers: { ...headers, 'content-length': body.length } }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.setTimeout(15000, () => request.destroy(new Error('upstream timeout')));
    request.on('error', reject);
    request.end(body);
  });
}

function createWebhookForwarder({ port, upstreamPort, log = () => {} }) {
  const received = [];
  const refuse = (response, status) => { response.writeHead(status, { 'Content-Type': 'text/plain', Connection: 'close' }); response.end(); };
  const server = http.createServer((request, response) => {
    // Exact path, no query, POST only.
    if (request.method !== 'POST' || request.url !== WEBHOOK_PATH) { request.resume(); refuse(response, 404); return; }
    const chunks = [];
    let size = 0;
    let tooBig = false;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { tooBig = true; return; }
      chunks.push(chunk);
    });
    request.on('end', async () => {
      if (tooBig) { refuse(response, 413); return; }
      const body = Buffer.concat(chunks);
      const headers = Object.fromEntries(FORWARDED_HEADERS.filter((h) => request.headers[h] !== undefined).map((h) => [h, request.headers[h]]));
      try {
        const status = await forward({ upstreamPort, headers, body });
        received.push({ headers, body, status });
        if (received.length > KEPT) received.shift();
        log(`webhook forwarded: ${status} (${body.length} bytes)`);
        refuse(response, status);
      } catch {
        log('webhook not forwarded: the isolated API did not answer');
        refuse(response, 502);
      }
    });
  });
  return {
    listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen({ port, host: '127.0.0.1' }, () => resolve({ port: server.address().port })); }),
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
    count: () => received.length,
    // The captured deliveries, newest last. Which one may be replayed is decided by replay.js: never simply the last one.
    deliveries: () => received.map((r) => ({ headers: { ...r.headers }, body: Buffer.from(r.body), status: r.status })),
    // Delivers a captured request again, byte for byte, to the local API only. Resolves the API's status.
    replay: (delivery) => forward({ upstreamPort, headers: delivery.headers, body: delivery.body }),
  };
}

module.exports = { createWebhookForwarder, WEBHOOK_PATH, MAX_BODY };
