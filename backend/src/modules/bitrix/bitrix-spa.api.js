// Bitrix24 SPA API client (crm.item.add, crm.item.get, crm.item.list, crm.item.update) for Medical Value Travel (entityTypeId 1042, categoryId 14).
// Separate from bitrix-deal.api.js (entityTypeId 2) so Deal behavior is untouched. Uses the shared gateway (queue/dispatcher.js),
// 15s timeout, host allowlist (bitrixHostProblem), and definitive vs ambiguous error classification.
const { bitrixHostProblem } = require('./bitrix-config');
const { gatewayFor, BLOCKING_BITRIX_CODES } = require('./queue/dispatcher');
const { serviceCapabilityStatus } = require('./deal-services');

const MVT_ENTITY_TYPE_ID = 1042;
const MVT_CATEGORY_ID = 14;
const REQUEST_TIMEOUT_MS = 15000;
const DOWNLOAD_TIMEOUT_MS = 30000;
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
const MAX_DETAIL = 200;

const NOT_SENT_CODES = new Set(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN']);
const UF_FIELD_NAME = /^UF_CRM_[A-Za-z0-9_]{1,60}$/;
const KNOWN_GATE_REASONS = new Set(['circuit_open', 'rate_limited']);

function normalizeGateReason(reason) {
  return typeof reason === 'string' && KNOWN_GATE_REASONS.has(reason) ? reason : 'unknown';
}

class BitrixSpaCallError extends Error {
  constructor(outcome, code, detail, gateReason) {
    super(detail ? `Bitrix24 SPA call: ${code} (${detail})` : `Bitrix24 SPA call: ${code}`);
    this.name = 'BitrixSpaCallError';
    this.outcome = outcome; // 'definitive' | 'ambiguous'
    this.code = code;
    if (gateReason !== undefined) this.gateReason = gateReason;
  }
}

function safeDetail(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/https?:\/\/\S+/gi, '[url]').replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL);
}

const gateRefusal = (reason) => {
  const gateReason = normalizeGateReason(reason);
  return new BitrixSpaCallError('ambiguous', 'gate_closed', gateReason, gateReason);
};

function uncertainResultFromError(err) {
  const reason = (err && err.code) || 'lookup_failed';
  if (reason === 'gate_closed') {
    return {
      status: 'uncertain',
      reason,
      gateReason: normalizeGateReason(err && (err.gateReason ?? err.reason)),
    };
  }
  return { status: 'uncertain', reason };
}

function exactItemId(result) {
  if (typeof result === 'number') return Number.isSafeInteger(result) && result > 0 ? String(result) : null;
  if (typeof result === 'string') return /^[1-9]\d*$/.test(result) ? result : null;
  return null;
}

// Converts an original Bitrix UF_CRM_* field name to its crm.item.* camelCase key (useOriginalUfNames: 'N').
function toCamelUfKey(name) {
  if (name === 'UF_CRM_PHONE_MOBILE') return 'ufCrmPhoneMobile';
  const spaMatch = /^UF_CRM_(\d+)_([A-Za-z0-9_]+)$/.exec(name);
  if (spaMatch) return `ufCrm${spaMatch[1]}_${spaMatch[2]}`;
  const dealMatch = /^UF_CRM_([A-Za-z0-9]+)$/.exec(name);
  if (dealMatch) return `ufCrm_${dealMatch[1]}`;
  return name;
}

const API_CAPABILITIES = new Set(['deal', 'documents_share', 'documents_revoke', 'stage_sync', 'quotation']);
const switchedOn = (env, serviceKey = 'medvalue', capability = 'deal') =>
  API_CAPABILITIES.has(capability) && serviceCapabilityStatus(serviceKey, capability, env).allowed;

async function post(method, payload, options = {}) {
  const gate = gatewayFor(options);
  if (!gate) return exchange(method, payload, options);
  return gate.run(() => exchange(method, payload, options), { refuse: gateRefusal });
}

async function exchange(method, payload, { env = process.env, fetchImpl = (...args) => fetch(...args), serviceKey = 'medvalue', capability = 'deal' } = {}) {
  if (!switchedOn(env, serviceKey, capability)) {
    throw new BitrixSpaCallError('definitive', 'switch_off', 'a Bitrix switch is off');
  }
  const base = env.BITRIX24_WEBHOOK_URL;
  if (!base) throw new BitrixSpaCallError('definitive', 'webhook_not_configured');
  const hostProblem = bitrixHostProblem(env, base);
  if (hostProblem) throw new BitrixSpaCallError('definitive', 'host_not_allowed', hostProblem);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res;
  let text;
  try {
    res = await fetchImpl(`${base}${method}.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new BitrixSpaCallError('ambiguous', 'timeout', `${method} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`);
    }
    const code = err && (err.code || (err.cause && err.cause.code));
    if (NOT_SENT_CODES.has(code)) throw new BitrixSpaCallError('definitive', 'not_sent', code);
    throw new BitrixSpaCallError('ambiguous', 'network_error', typeof code === 'string' ? code : '');
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  const status = res.status;

  const refusedToRun = data && typeof data === 'object' && typeof data.error === 'string' && BLOCKING_BITRIX_CODES.has(data.error.toUpperCase());
  if (!refusedToRun && (status >= 500 || status === 408)) {
    throw new BitrixSpaCallError('ambiguous', 'server_error', `HTTP ${status}`);
  }
  if (data && typeof data === 'object' && data.error) {
    throw Object.assign(
      new BitrixSpaCallError('definitive', 'bitrix_error', `HTTP ${status} ${safeDetail(String(data.error))}: ${safeDetail(data.error_description)}`),
      { httpStatus: status, bitrixCode: safeDetail(String(data.error)).slice(0, 64) },
    );
  }
  if (method === 'crm.item.get' && status === 400 && (
    (data === null && typeof text === 'string' && text.trim().toLowerCase() === 'not found')
    || (data && typeof data === 'object' && !Array.isArray(data) && data.error === '' && typeof data.error_description === 'string' && data.error_description.trim().toLowerCase() === 'not found')
  )) {
    throw Object.assign(new BitrixSpaCallError('definitive', 'bitrix_error', `HTTP ${status} NOT_FOUND: Not found`), { httpStatus: status, bitrixCode: 'NOT_FOUND' });
  }
  if (!res.ok) throw Object.assign(new BitrixSpaCallError('definitive', 'http_error', `HTTP ${status}`), { httpStatus: status });
  if (data === null || typeof data !== 'object') throw new BitrixSpaCallError('ambiguous', 'unreadable_response');
  if (data.result === undefined || data.result === null) throw new BitrixSpaCallError('ambiguous', 'no_result');
  return data;
}

// Creates ONE SPA item (defaults to MVT entityTypeId 1042, categoryId 14) via crm.item.add.
async function createSpaItem(fields, options = {}) {
  const entityTypeId = options.entityTypeId ?? MVT_ENTITY_TYPE_ID;
  const categoryId = options.categoryId ?? MVT_CATEGORY_ID;
  const payload = {
    entityTypeId,
    useOriginalUfNames: 'Y',
    fields: { ...fields, categoryId },
  };
  const data = await post('crm.item.add', payload, options);
  const item = data.result && typeof data.result === 'object' && !Array.isArray(data.result) ? data.result.item : null;
  const itemId = exactItemId(item ? item.id : data.result);
  if (itemId === null) throw new BitrixSpaCallError('ambiguous', 'invalid_item_id');
  return { itemId, item: item || { id: Number(itemId) } };
}

// Reads ONE SPA item (defaults to MVT entityTypeId 1042, categoryId 14) via crm.item.get.
async function getSpaItem(itemId, options = {}) {
  if (!/^[1-9]\d*$/.test(String(itemId))) return { status: 'uncertain', reason: 'item_id_invalid' };
  const entityTypeId = options.entityTypeId ?? MVT_ENTITY_TYPE_ID;
  const categoryId = options.categoryId ?? MVT_CATEGORY_ID;
  try {
    const data = await post('crm.item.get', { entityTypeId, id: Number(itemId), useOriginalUfNames: 'Y' }, options);
    const item = data.result && typeof data.result === 'object' && !Array.isArray(data.result) ? data.result.item : null;
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { status: 'uncertain', reason: 'unexpected_shape' };
    if (String(item.id) !== String(itemId)) return { status: 'uncertain', reason: 'wrong_item' };
    if (item.categoryId != null && String(item.categoryId) !== String(categoryId)) return { status: 'uncertain', reason: 'category_mismatch' };
    return { status: 'ok', item };
  } catch (err) {
    if (err instanceof BitrixSpaCallError && err.outcome === 'definitive' && /NOT_FOUND/i.test(err.message)) return { status: 'not_found' };
    return uncertainResultFromError(err);
  }
}

// Lists SPA items (defaults to MVT entityTypeId 1042, categoryId 14) via crm.item.list.
async function listSpaItems({ filter = {}, select, order = { id: 'ASC' }, start = 0 } = {}, options = {}) {
  const entityTypeId = options.entityTypeId ?? MVT_ENTITY_TYPE_ID;
  const categoryId = options.categoryId ?? MVT_CATEGORY_ID;
  try {
    const payload = {
      entityTypeId,
      useOriginalUfNames: 'Y',
      filter: { ...filter, categoryId },
      ...(Array.isArray(select) && select.length ? { select } : {}),
      order,
      start,
    };
    const data = await post('crm.item.list', payload, options);
    const items = data.result && typeof data.result === 'object' && !Array.isArray(data.result) ? data.result.items : null;
    if (!Array.isArray(items)) return { status: 'uncertain', reason: 'unexpected_shape' };
    return { status: 'ok', items, total: data.total, next: data.next };
  } catch (err) {
    return uncertainResultFromError(err);
  }
}

// Updates ONE SPA item (defaults to MVT entityTypeId 1042) via crm.item.update.
async function updateSpaItem(itemId, fields, options = {}) {
  if (!/^[1-9]\d*$/.test(String(itemId))) throw new BitrixSpaCallError('definitive', 'item_id_invalid');
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new BitrixSpaCallError('definitive', 'fields_invalid');
  const entityTypeId = options.entityTypeId ?? MVT_ENTITY_TYPE_ID;
  const { useOriginalUfNames = 'Y', ...callOptions } = options;
  const data = await post('crm.item.update', {
    entityTypeId,
    id: Number(itemId),
    useOriginalUfNames,
    fields,
  }, callOptions);
  const item = data.result && typeof data.result === 'object' && !Array.isArray(data.result) ? data.result.item : null;
  if (!item || typeof item !== 'object' || String(item.id) !== String(itemId)) {
    throw new BitrixSpaCallError('ambiguous', 'unexpected_result');
  }
  return { ok: true, item };
}

// Finds SPA items in the configured category (defaults to MVT category 14) matching an exact internal title (e.g. REQ-1042).
async function findSpaItemsByTitle(title, options = {}) {
  if (typeof title !== 'string' || title === '' || title !== title.trim()) {
    return { status: 'uncertain', itemIds: [], reason: 'title_invalid' };
  }
  const categoryId = options.categoryId ?? MVT_CATEGORY_ID;
  const res = await listSpaItems({ filter: { '=title': title }, select: ['id', 'categoryId', 'stageId', 'title'], order: { id: 'ASC' }, start: 0 }, options);
  if (res.status !== 'ok') return { status: 'uncertain', itemIds: [], reason: res.reason };
  if (res.next !== undefined && res.next !== null) return { status: 'uncertain', itemIds: [], reason: 'truncated' };
  const verified = new Map();
  for (const item of res.items) {
    const id = item && exactItemId(item.id);
    if (id !== null && String(item.categoryId) === String(categoryId) && item.title === title) {
      verified.set(id, typeof item.stageId === 'string' ? item.stageId : null);
    }
  }
  if (res.items.length > 0 && verified.size === 0) return { status: 'uncertain', itemIds: [], reason: 'filter_not_honoured' };
  const itemIds = [...verified.keys()];
  if (itemIds.length === 0) return { status: 'none', itemIds };
  return { status: itemIds.length === 1 ? 'single' : 'multiple', itemIds, stageId: itemIds.length === 1 ? verified.get(itemIds[0]) : null };
}

function fileIdsOf(value) {
  if (value === undefined || value === null || value === false || value === '') return [];
  if (!Array.isArray(value)) return null;
  const ids = [];
  for (const entry of value) {
    const id = exactItemId(entry && typeof entry === 'object' ? entry.id : entry);
    if (id === null) return null;
    ids.push(id);
  }
  return ids;
}

function singleFileIdsOf(value) {
  if (value === undefined || value === null || value === false || value === '') return [];
  if (Array.isArray(value) || typeof value !== 'object') return null;
  const id = exactItemId(value.id);
  return id === null ? null : [id];
}

function spaDocumentsFieldOf(options) {
  const name = options && options.documentsField;
  if (typeof name !== 'string' || !UF_FIELD_NAME.test(name)) return null;
  if (typeof options.documentsMultiple !== 'boolean') return null;
  return { field: name, key: toCamelUfKey(name), multiple: options.documentsMultiple };
}

async function getSpaFiles(itemId, options = {}) {
  if (!/^[1-9]\d*$/.test(String(itemId))) return { status: 'uncertain', reason: 'item_id_invalid' };
  const documents = spaDocumentsFieldOf(options);
  if (!documents) return { status: 'uncertain', reason: 'documents_field_invalid' };
  const res = await getSpaItem(itemId, options);
  if (res.status !== 'ok') return res;
  const { item } = res;
  if (!Object.prototype.hasOwnProperty.call(item, documents.field)) return { status: 'uncertain', reason: 'field_not_in_answer' };
  if (documents.multiple && item[documents.field] === null) return { status: 'uncertain', reason: 'field_null' };
  const ids = documents.multiple ? fileIdsOf(item[documents.field]) : singleFileIdsOf(item[documents.field]);
  if (ids === null) return { status: 'uncertain', reason: 'unexpected_files_shape' };
  return { status: 'ok', ids };
}

async function updateSpaFiles(itemId, entries, options = {}) {
  if (!/^[1-9]\d*$/.test(String(itemId))) throw new BitrixSpaCallError('definitive', 'item_id_invalid');
  if (!Array.isArray(entries) || (entries.length === 0 && !options.allowEmpty)) throw new BitrixSpaCallError('definitive', 'file_list_invalid');
  const documents = spaDocumentsFieldOf(options);
  if (!documents) throw new BitrixSpaCallError('definitive', 'documents_field_invalid');

  const { allowEmpty: _a, documentsField: _d, documentsMultiple: _m, ...callOptions } = options; // eslint-disable-line no-unused-vars
  if (!documents.multiple) {
    const adds = entries.filter((entry) => entry && typeof entry === 'object' && Array.isArray(entry.fileData));
    if (entries.length !== 1 || adds.length !== 1) {
      throw new BitrixSpaCallError('definitive', entries.length > 1 ? 'single_file_field_occupied' : 'single_file_change_unsupported');
    }
    const [name, base64] = adds[0].fileData;
    if (typeof name !== 'string' || name === '' || typeof base64 !== 'string' || base64 === '') {
      throw new BitrixSpaCallError('definitive', 'file_entry_invalid');
    }
    return updateSpaItem(itemId, { [documents.key]: [name, base64] }, { ...callOptions, useOriginalUfNames: 'N' });
  }

  const kept = new Set();
  const list = entries.map((entry) => {
    const keepId = entry && typeof entry === 'object' && entry.fileData === undefined ? exactItemId(entry.id) : null;
    if (keepId !== null) {
      if (kept.has(keepId)) throw new BitrixSpaCallError('definitive', 'file_entry_duplicate');
      kept.add(keepId);
      return { id: Number(keepId) };
    }
    const add = entry && typeof entry === 'object' && entry.id === undefined && Array.isArray(entry.fileData) && entry.fileData.length === 2
      && typeof entry.fileData[0] === 'string' && entry.fileData[0] !== '' && typeof entry.fileData[1] === 'string' && entry.fileData[1] !== '';
    if (!add) throw new BitrixSpaCallError('definitive', 'file_entry_invalid');
    return [entry.fileData[0], entry.fileData[1]];
  });

  return updateSpaItem(itemId, { [documents.key]: list }, { ...callOptions, useOriginalUfNames: 'N' });
}

async function getSpaFileField(itemId, fieldName, options = {}) {
  if (!/^[1-9]\d*$/.test(String(itemId))) return { status: 'uncertain', reason: 'item_id_invalid' };
  if (typeof fieldName !== 'string' || !UF_FIELD_NAME.test(fieldName)) return { status: 'uncertain', reason: 'field_name_invalid' };
  const res = await getSpaItem(itemId, options);
  if (res.status !== 'ok') return res;
  const { item } = res;
  if (!Object.prototype.hasOwnProperty.call(item, fieldName)) return { status: 'uncertain', reason: 'field_not_in_answer' };
  const rawValue = item[fieldName];
  if (rawValue === null || rawValue === false || rawValue === '' || (Array.isArray(rawValue) && rawValue.length === 0)) {
    return { status: 'ok', file: null };
  }
  let value = rawValue;
  if (Array.isArray(rawValue)) {
    if (!(options && options.allowMultiple === true)) return { status: 'uncertain', reason: 'unexpected_file_shape' };
    if (options.fileId != null) {
      value = rawValue.find((entry) => entry && exactItemId(entry.id) === String(options.fileId)) || null;
      if (!value) return { status: 'ok', file: null };
    } else {
      value = rawValue[rawValue.length - 1];
    }
  }
  const id = value && typeof value === 'object' && !Array.isArray(value) ? exactItemId(value.id) : null;
  const urlMachine = value && typeof value === 'object' ? value.urlMachine : null;
  if (id === null || typeof urlMachine !== 'string' || !urlMachine) return { status: 'uncertain', reason: 'unexpected_file_shape' };
  const file = { id };
  Object.defineProperty(file, 'urlMachine', { value: urlMachine, enumerable: false });
  return { status: 'ok', file };
}

module.exports = {
  MVT_ENTITY_TYPE_ID,
  MVT_CATEGORY_ID,
  DOWNLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_BYTES,
  BitrixSpaCallError,
  toCamelUfKey,
  createSpaItem,
  getSpaItem,
  listSpaItems,
  updateSpaItem,
  findSpaItemsByTitle,
  getSpaFiles,
  updateSpaFiles,
  getSpaFileField,
};
