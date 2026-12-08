// Preload of the API process of the MANUAL Private Charter run (manual.js). `node --require` this file before apiEntry.js.
//
// It first installs the same loopback-only egress guard and fake-service bridge as the scripted run (preload.js), then four overrides that
// exist only in this process; no application source is changed:
//   1. the API listens on 127.0.0.1 only (an Android emulator reaches that as 10.0.2.2, a USB phone through `adb reverse`);
//   2. the hosted Checkout page is replaced by a "payment disabled" page, so no browser is ever sent to checkout.razorpay.com;
//   3. Firebase ID tokens are checked against the public certificates manual.js downloaded, so this process needs no external host;
//   4. the process ends with its parent.
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const FIREBASE_CERT_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const ENV_CERTS = 'HC_MANUAL_FIREBASE_CERTS';

const DISABLED_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Test mode</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:32px;text-align:center;color:#0b2545}</style></head>
<body><h1>Test mode: payment is disabled</h1>
<p>Razorpay Checkout is not loaded and no money can be taken.</p>
<p>Close this window to return to the app. To simulate a payment, use the <b>pay</b> command of the manual test runner.</p></body></html>`;

const isPort = (value) => typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value));

function bindLoopbackOnly(serverPrototype = net.Server.prototype, servers = new Set()) {
  const listen = serverPrototype.listen;
  serverPrototype.listen = function loopbackListen(...args) {
    if (isPort(args[0])) {
      if (typeof args[1] === 'string') args[1] = '127.0.0.1';
      else args.splice(1, 0, '127.0.0.1');
    } else if (args[0] && typeof args[0] === 'object' && args[0].port !== undefined) {
      args[0] = { ...args[0], host: '127.0.0.1' };
    }
    servers.add(this);
    return listen.apply(this, args);
  };
  return servers;
}

// Everything under /checkout except the return redirect. The path is read with the same parser Express routes with, and compared
// case-insensitively as Express does, so no spelling that reaches the real page gets past.
function isHostedCheckoutRequest(req) {
  const parsed = require('parseurl')(req);
  const pathname = String((parsed && parsed.pathname) || '').toLowerCase();
  return (pathname === '/checkout' || pathname.startsWith('/checkout/')) && !pathname.startsWith('/checkout/return/');
}

function disableHostedCheckout(serverPrototype = http.Server.prototype) {
  const emit = serverPrototype.emit;
  serverPrototype.emit = function emitWithoutCheckout(event, req, res) {
    if (event === 'request' && isHostedCheckoutRequest(req)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      });
      res.end(DISABLED_PAGE);
      return true;
    }
    return emit.apply(this, arguments); // eslint-disable-line prefer-rest-params
  };
}

function useDownloadedFirebaseCerts(certsFile) {
  const { certs } = JSON.parse(fs.readFileSync(certsFile, 'utf8'));
  if (!certs || !Object.keys(certs).length) throw new Error('no Firebase certificates in the file');
  const jwtFile = path.resolve(path.dirname(require.resolve('firebase-admin/auth')), '..', 'utils', 'jwt.js');
  const { UrlKeyFetcher } = require(jwtFile);
  if (!UrlKeyFetcher || typeof UrlKeyFetcher.prototype.fetchPublicKeys !== 'function') throw new Error('firebase-admin key fetcher not found');
  UrlKeyFetcher.prototype.fetchPublicKeys = function fetchDownloadedKeys() {
    if (this.clientCertUrl !== FIREBASE_CERT_URL) return Promise.reject(new Error('only Firebase ID tokens are verified in the manual run'));
    return Promise.resolve(certs);
  };
}

function endWithParent(servers, proc = process) {
  const end = () => {
    for (const server of servers) {
      try { server.close(); server.closeAllConnections?.(); } catch { /* already closed */ }
    }
    setTimeout(() => proc.exit(0), 200);
  };
  proc.on('message', (message) => { if (message && message.type === 'shutdown') end(); });
  proc.on('disconnect', end);
}

if (process.env.HC_MANUAL_API === 'true') {
  require('./preload'); // exits the process if the egress guard cannot be established
  try {
    const servers = bindLoopbackOnly();
    disableHostedCheckout();
    useDownloadedFirebaseCerts(process.env[ENV_CERTS]);
    if (process.send) endWithParent(servers);
  } catch (err) {
    console.error(`[pc-manual-preload] ${err.message}; refusing to start.`);
    process.exit(1);
  }
}

module.exports = {
  FIREBASE_CERT_URL, ENV_CERTS, DISABLED_PAGE,
  bindLoopbackOnly, isHostedCheckoutRequest, disableHostedCheckout, useDownloadedFirebaseCerts, endWithParent,
};
