'use strict';

// Backwards-compatible Stretcher-specific interface.
// The shared implementation owns timestamp validation and cutoff behavior.
const {
  activationCutoffFor,
  requestIsAfterCutoff: sharedRequestIsAfterCutoff,
  cutoffProblem: sharedCutoffProblem,
} = require('./commercial-activation-cutoff');

const SERVICE_KEY = 'commercialair_stretcher';
const ENV_KEY = 'BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM';

function activationCutoff(env = process.env) {
  return activationCutoffFor(SERVICE_KEY, env);
}

function requestIsAfterCutoff(request, env = process.env) {
  if (!request || request.serviceKey !== SERVICE_KEY) return false;
  return sharedRequestIsAfterCutoff(request, env);
}

function cutoffProblem(request, env = process.env) {
  if (!request || request.serviceKey !== SERVICE_KEY) {
    return 'commercial_stretcher_request_before_activation_cutoff';
  }
  return sharedCutoffProblem(request, env);
}

module.exports = { SERVICE_KEY, ENV_KEY, activationCutoff, requestIsAfterCutoff, cutoffProblem };
