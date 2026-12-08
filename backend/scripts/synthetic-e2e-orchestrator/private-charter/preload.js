// Preload script for isolated Private Charter fake E2E processes (API and step workers).
// Installs egressGuard FIRST (strict loopback allow-list blocking real Bitrix and real Razorpay at socket/TLS/DNS level),
// then installs fakeServiceBridge so only the specific fake Bitrix download & fake Razorpay v1 endpoints route to local fakes.
const { policyFromEnv } = require('../egressPolicy');
const { install } = require('../egressGuard');
const { ENV_EVIDENCE } = require('../egressEvidence');
const { installFakeServiceBridge } = require('../fakes/fakeServiceBridge');

const role = process.env.HC_EGRESS_ROLE;
try {
  if (!['api', 'worker', 'step'].includes(role)) {
    throw new Error('HC_EGRESS_ROLE must be "api", "worker" or "step"');
  }
  const policy = policyFromEnv(process.env);
  if (!policy.allowOnlyHosts()) {
    throw new Error('an allow-list egress policy is required for fake E2E isolation');
  }
  const guard = install({
    role,
    policy,
    evidenceFile: process.env[ENV_EVIDENCE] || null,
    // The isolated API runs in-process; step runners do not spawn children.
    allowChildProcess: false,
    allowWorkerThreads: false,
  });
  installFakeServiceBridge({ env: process.env });
  guard.selfTestPromise.then((result) => {
    if (result && !result.ok) {
      console.error('[private-charter-preload] egress self-test failed; terminating.');
      process.exit(1);
    }
  });
} catch (err) {
  console.error(`[private-charter-preload] failed to establish isolation (${err.message}); refusing to start.`);
  process.exit(1);
}
