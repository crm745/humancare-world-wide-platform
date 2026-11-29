// Loads the real src/server.js with its dependencies stubbed (a bare Express app: no database, Firebase, route or .env), as the Commercial API would start it.
// Prints the address bound and reports the effective configuration into the evidence file, then stays alive until the test ends it.
// With LISTEN_PROBE=stub, `listen` itself is a recorder: NOTHING is opened; it prints the arguments server.js passed and exits.
const Module = require('module');
const path = require('path');

const BACKEND = path.resolve(__dirname, '..', '..', '..');
const express = require('express');

const stubOnly = process.env.LISTEN_PROBE === 'stub';
const listenCalls = [];
const fakeServer = { on: () => {}, close: () => {}, closeIdleConnections: () => {}, closeAllConnections: () => {} };
const recorder = { listen: (...args) => { listenCalls.push(args.map((a) => (typeof a === 'function' ? 'callback' : a))); return fakeServer; } };

const stubs = {
  dotenv: { config: () => ({}) },
  './app': { app: stubOnly ? recorder : express() },
  './db/prisma': { prisma: { $disconnect: async () => {} } },
  './integrations/firebase/firebase': { isFirebasePhoneEnabled: () => false, assertFirebaseConfigured: () => {} },
  './modules/bitrix/bitrix-config': { assertBitrixConfiguration: () => {} },
  './modules/bitrix/deal-services': { reportCommercialDealConfiguration: () => {} },
  './modules/auth/session.service': { assertSessionsReady: () => {} },
  './modules/geo/geo.service': { checkDatasetAge: async () => {} },
};
const load = Module._load;
const SERVER = path.join(BACKEND, 'src', 'server.js');
Module._load = function stubbed(request, parent, isMain) {
  if (parent && parent.filename === SERVER && Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  return load.call(this, request, parent, isMain);
};

const { server } = require(SERVER);
if (stubOnly) {
  process.stdout.write(`LISTEN ${JSON.stringify({ calls: listenCalls, exportsReturnedServer: server === fakeServer })}\n`);
} else {
  const evidence = require(path.join(BACKEND, 'scripts', 'synthetic-e2e-orchestrator', 'egressEvidence'));
  const { reportEffectiveConfig } = require(path.join(BACKEND, 'src', 'synthetic-e2e-api'));
  reportEffectiveConfig(server, {
    write: (event) => {
      evidence.record(process.env.HC_EGRESS_EVIDENCE, { role: 'api', ...event });
      process.stdout.write(`READY ${JSON.stringify(server.address())}\n`);
    },
  });
}
