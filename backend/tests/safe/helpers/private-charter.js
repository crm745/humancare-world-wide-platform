// Environments for Private Charter safe tests (private-charter-identity.js). Outside a configured production-data environment a Deal is approved and created
// only for a request with a verified Run ID binding: a test about ordinary patients uses PRODUCTION_DATA, a test that must stay non-production binds one.
const { buildRunBinding, SECRET_VARIABLE } = require('../../../src/modules/bitrix/private-charter-identity');

const PRODUCTION_DATA = Object.freeze({ NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare' });
const BINDING_ENV = Object.freeze({ [SECRET_VARIABLE]: 's'.repeat(40), DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev' });

// The stored request_events rows of a request bound under `env`.
const bindingEvents = (request, env = BINDING_ENV) => [{ id: 1, detail: buildRunBinding({ env, request, runId: 'RUN-SAFE-001' }) }];

// Runs a test file's process.env as production data and puts it back.
function useProductionData({ beforeAll, afterAll }) {
  let saved;
  beforeAll(() => { saved = { ...process.env }; Object.assign(process.env, PRODUCTION_DATA); });
  afterAll(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
}

module.exports = { PRODUCTION_DATA, BINDING_ENV, bindingEvents, useProductionData };
