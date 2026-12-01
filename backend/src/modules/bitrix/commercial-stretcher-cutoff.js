'use strict';

// Production-only activation boundary for new Commercial Stretcher Deal creation.
// The cutoff is deliberately required and fail-closed. Ambiguous events are
// reconciliation-only and must not be blocked by this helper.
const SERVICE_KEY = 'commercialair_stretcher';
const ENV_KEY = 'BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM';
const ISO_UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function activationCutoff(env = process.env) {
  const value = env && env[ENV_KEY];
  if (typeof value !== 'string' || !ISO_UTC_MILLIS.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) return null;
  return value;
}

function requestIsAfterCutoff(request, env = process.env) {
  const cutoff = activationCutoff(env);
  if (!cutoff || !request || request.serviceKey !== SERVICE_KEY) return false;
  const createdAt = request.createdAt instanceof Date ? request.createdAt : new Date(request.createdAt);
  return Number.isFinite(createdAt.getTime()) && createdAt.getTime() >= Date.parse(cutoff);
}

function cutoffProblem(request, env = process.env) {
  if (!activationCutoff(env)) return 'commercial_stretcher_activation_cutoff_missing_or_invalid';
  if (!requestIsAfterCutoff(request, env)) return 'commercial_stretcher_request_before_activation_cutoff';
  return null;
}

module.exports = { SERVICE_KEY, ENV_KEY, activationCutoff, requestIsAfterCutoff, cutoffProblem };
