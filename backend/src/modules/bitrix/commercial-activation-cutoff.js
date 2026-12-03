'use strict';

const { isProductionDataEnvironment } = require('../../common/safety/test-data-marker');

const ISO_UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const SERVICE_CUTOFFS = Object.freeze({
  commercialair_stretcher: Object.freeze({
    envKey: 'BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM',
    errorPrefix: 'commercial_stretcher',
  }),
  commercialair_wheelchair: Object.freeze({
    envKey: 'BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM',
    errorPrefix: 'commercial_wheelchair',
  }),
});

function cutoffConfig(serviceKey) {
  return Object.prototype.hasOwnProperty.call(SERVICE_CUTOFFS, serviceKey)
    ? SERVICE_CUTOFFS[serviceKey]
    : null;
}

function activationCutoffFor(serviceKey, env = process.env) {
  const config = cutoffConfig(serviceKey);
  if (!config) return null;

  const value = env && env[config.envKey];
  if (typeof value !== 'string' || !ISO_UTC_MILLIS.test(value)) return null;

  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) return null;

  return value;
}

function requestIsAfterCutoff(request, env = process.env) {
  if (!request || typeof request.serviceKey !== 'string') return false;

  const cutoff = activationCutoffFor(request.serviceKey, env);
  if (!cutoff) return false;

  const createdAt = request.createdAt instanceof Date
    ? request.createdAt
    : new Date(request.createdAt);

  return Number.isFinite(createdAt.getTime())
    && createdAt.getTime() >= Date.parse(cutoff);
}

function cutoffProblem(request, env = process.env) {
  const serviceKey = request && request.serviceKey;
  const config = cutoffConfig(serviceKey);

  if (!config) return null;

  if (!activationCutoffFor(serviceKey, env)) {
    return `${config.errorPrefix}_activation_cutoff_missing_or_invalid`;
  }

  if (!requestIsAfterCutoff(request, env)) {
    return `${config.errorPrefix}_request_before_activation_cutoff`;
  }

  return null;
}

function cutoffEnforced(serviceKey, env = process.env) {
  return isProductionDataEnvironment(env) && cutoffConfig(serviceKey) !== null;
}

module.exports = {
  SERVICE_CUTOFFS,
  cutoffConfig,
  activationCutoffFor,
  requestIsAfterCutoff,
  cutoffProblem,
  cutoffEnforced,
};
