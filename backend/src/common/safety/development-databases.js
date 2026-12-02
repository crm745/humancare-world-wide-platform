// Exact-name allow-list of local development databases for safeguarded Commercial E2E and quotation auto-publish guards.
// Production (`humancare_production`) and the test database (`humancare_test`) must never be included here.
const DEVELOPMENT_DATABASES = Object.freeze(['humancare_dev', 'humancare_worldwide_dev']);
const DEVELOPMENT_DATABASE_SET = new Set(DEVELOPMENT_DATABASES);

// True only for an exact, case-sensitive development database name (no trimming or case folding).
function isDevelopmentDatabase(name) {
  return typeof name === 'string' && DEVELOPMENT_DATABASE_SET.has(name);
}

module.exports = { DEVELOPMENT_DATABASES, isDevelopmentDatabase };
