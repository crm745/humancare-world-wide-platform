// Which interface the HTTP server binds to. Pure.
// null = no host argument, so Node listens on all interfaces: normal operation and the Private Charter E2E run, unchanged.
// The isolated Commercial E2E API (scripts/synthetic-e2e-orchestrator/commercial) is bound to IPv4 loopback only, never anything wider.
const COMMERCIAL_E2E_HOST = '127.0.0.1';

const resolveListenHost = (env = process.env) => (env.HC_E2E_PROFILE === 'commercial' ? COMMERCIAL_E2E_HOST : null);

module.exports = { resolveListenHost, COMMERCIAL_E2E_HOST };
