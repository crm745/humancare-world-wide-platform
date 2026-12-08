// Persistent fake Bitrix24 service shared across API, worker and E2E driver processes via disk state.
// Implements the exact Bitrix24 REST + file download + inbound webhook contract used by:
//   - bitrix-deal.api.js (crm.deal.add, crm.deal.get, crm.deal.list, crm.item.get, crm.item.update, downloadBitrixFile)
//   - deal-worker.service.js / deal-document-worker.service.js / deal-inbox.service.js / quotation-sync.service.js / quotation-deal-check.js
// No production Bitrix behavior is altered to accommodate this fake.
const http = require('http');
const crypto = require('crypto');
const { createPersistentStore } = require('./persistentStore');
const { ACTUAL_FIELD, ACTUAL_QUOTATION_FIELD, PROFILE_ACTUAL, PROFILE_TEST } = require('../../../src/modules/bitrix/bitrix-profiles');
const { DOCUMENTS_FIELD } = require('../../../src/modules/bitrix/bitrix-deal');
const { QUOTATION_FIELD } = require('../../../src/modules/bitrix/quotation-outbox');

const DEFAULT_FIRST_DEAL_ID = 9000000001;
const DEFAULT_FIRST_FILE_ID = 7000000001;

function profileFieldsForDeal(deal, explicitProfile = null) {
  const isActual = explicitProfile === PROFILE_ACTUAL || (explicitProfile !== PROFILE_TEST && String(deal.CATEGORY_ID) === '0');
  if (isActual) {
    return {
      profile: PROFILE_ACTUAL,
      documentsField: ACTUAL_FIELD.MEDICAL_REPORTS,
      documentsCamelKey: `ufCrm_${ACTUAL_FIELD.MEDICAL_REPORTS.slice('UF_CRM_'.length)}`,
      quotation: ACTUAL_QUOTATION_FIELD,
    };
  }
  return {
    profile: PROFILE_TEST,
    documentsField: DOCUMENTS_FIELD,
    documentsCamelKey: `ufCrm_${DOCUMENTS_FIELD.slice('UF_CRM_'.length)}`,
    quotation: QUOTATION_FIELD,
  };
}

function deterministicPdfBytes(label = 'fake-bitrix-quotation') {
  const safe = String(label).replace(/[^A-Za-z0-9._ -]/g, '_');
  const stream = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`;
  const parts = [
    '%PDF-1.4\n',
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let offset = 0;
  const offsets = [];
  const bodyChunks = parts.map((chunk, idx) => {
    if (idx > 0) offsets.push(offset);
    offset += Buffer.byteLength(chunk, 'latin1');
    return chunk;
  });
  const xrefOffset = offset;
  const xrefLines = [
    'xref\n',
    `0 ${offsets.length + 1}\n`,
    '0000000000 65535 f \n',
    ...offsets.map((off) => `${String(off).padStart(10, '0')} 00000 n \n`),
    'trailer\n',
    `<< /Size ${offsets.length + 1} /Root 1 0 R >>\n`,
    'startxref\n',
    `${xrefOffset}\n`,
    '%%EOF\n',
  ];
  return Buffer.from(bodyChunks.join('') + xrefLines.join(''), 'latin1');
}

function createFakeBitrixStore({
  stateFile,
  portalHost = '127.0.0.1',
  firstDealId = DEFAULT_FIRST_DEAL_ID,
  firstFileId = DEFAULT_FIRST_FILE_ID,
  now = () => new Date(),
} = {}) {
  const store = createPersistentStore({
    stateFile,
    createInitial: () => ({
      version: 1,
      nextDealId: firstDealId,
      nextFileId: firstFileId,
      deals: {},
      dealDocumentFiles: {},
      files: {},
      calls: [],
      webhooks: [],
    }),
  });
  store.init();

  const stampNow = (explicitIso) => {
    if (explicitIso) return explicitIso;
    // Bitrix DATE_MODIFY has 1-second resolution; keep ISO UTC format
    return new Date(now()).toISOString();
  };

  function allocateFile(state, { name, bytes, contentType = 'application/pdf' }) {
    const fileId = String(state.nextFileId);
    state.nextFileId += 1;
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes || ''), 'base64');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const token = crypto.createHash('sha256').update(`fake-bitrix-file:${fileId}:${sha256}`).digest('hex').slice(0, 24);
    state.files[fileId] = {
      id: fileId,
      name: String(name || `file-${fileId}.pdf`),
      contentType,
      sizeBytes: buf.length,
      sha256,
      token,
      base64: buf.toString('base64'),
    };
    return state.files[fileId];
  }

  function fileMachineUrl(fileRecord) {
    // Must pass bitrix-deal.api.js downloadUrlProblem(): https, exact portalHost, default port (no :port).
    return `https://${portalHost}/fake-bitrix/files/${fileRecord.id}?token=${fileRecord.token}`;
  }

  function recordCall(state, method, summary = {}) {
    state.calls.push({ method, at: new Date(now()).toISOString(), pid: process.pid, ...summary });
  }

  function crmDealAdd(payload = {}) {
    const fields = (payload && payload.fields && typeof payload.fields === 'object') ? payload.fields : {};
    return store.update((state) => {
      const dealId = String(state.nextDealId);
      state.nextDealId += 1;
      const modified = stampNow();
      const deal = { ...fields, ID: dealId, DATE_CREATE: modified, DATE_MODIFY: modified };
      state.deals[dealId] = deal;
      state.dealDocumentFiles[dealId] = [];
      recordCall(state, 'crm.deal.add', { dealId, reference: deal.TITLE || null });
      return { status: 200, body: { result: dealId } };
    });
  }

  function crmDealGet(payload = {}) {
    const dealId = String(payload && payload.id != null ? payload.id : '');
    return store.update((state) => {
      recordCall(state, 'crm.deal.get', { dealId });
      const deal = state.deals[dealId];
      if (!deal) return { status: 400, body: { error: 'NOT_FOUND', error_description: 'Deal was not found' } };
      return { status: 200, body: { result: { ...deal } } };
    });
  }

  function crmDealList(payload = {}) {
    const filter = (payload && payload.filter && typeof payload.filter === 'object') ? payload.filter : {};
    const order = (payload && payload.order && typeof payload.order === 'object') ? payload.order : {};
    const start = Number.isInteger(payload && payload.start) && payload.start >= 0 ? payload.start : 0;
    const pageSize = 50;
    return store.update((state) => {
      const all = Object.values(state.deals);
      const matched = all.filter((deal) => {
        for (const [rawKey, expected] of Object.entries(filter)) {
          const key = rawKey.startsWith('=') ? rawKey.slice(1) : rawKey;
          if (key === 'CATEGORY_ID') {
            if (String(deal.CATEGORY_ID) !== String(expected)) return false;
          } else if (deal[key] !== expected) {
            return false;
          }
        }
        return true;
      });
      matched.sort((a, b) => (String(order.ID).toUpperCase() === 'DESC' ? Number(b.ID) - Number(a.ID) : Number(a.ID) - Number(b.ID)));
      const page = matched.slice(start, start + pageSize).map((d) => ({ ...d }));
      const next = start + pageSize < matched.length ? start + pageSize : undefined;
      recordCall(state, 'crm.deal.list', { count: page.length });
      return { status: 200, body: { result: page, total: matched.length, ...(next !== undefined && { next }) } };
    });
  }

  function crmItemGet(payload = {}) {
    const dealId = String(payload && payload.id != null ? payload.id : '');
    return store.update((state) => {
      recordCall(state, 'crm.item.get', { dealId });
      const deal = state.deals[dealId];
      if (!deal) return { status: 400, body: { error: 'NOT_FOUND', error_description: 'Item was not found' } };
      const cfg = profileFieldsForDeal(deal);
      const docIds = state.dealDocumentFiles[dealId] || [];
      const docValue = docIds.map((id) => ({ id: Number(id) }));

      const rawQuote = deal[cfg.quotation.FILE];
      let quoteValue = null;
      if (rawQuote && typeof rawQuote === 'object' && !Array.isArray(rawQuote) && rawQuote.id != null) {
        const rec = state.files[String(rawQuote.id)];
        if (rec) {
          quoteValue = { id: Number(rec.id), url: fileMachineUrl(rec), urlMachine: fileMachineUrl(rec) };
        }
      }

      const item = {
        ...deal,
        id: Number(dealId),
        [cfg.documentsField]: docValue,
        [cfg.quotation.FILE]: quoteValue,
      };
      return { status: 200, body: { result: { item } } };
    });
  }

  function crmItemUpdate(payload = {}) {
    const dealId = String(payload && payload.id != null ? payload.id : '');
    const fields = (payload && payload.fields && typeof payload.fields === 'object') ? payload.fields : {};
    return store.update((state) => {
      recordCall(state, 'crm.item.update', { dealId });
      const deal = state.deals[dealId];
      if (!deal) return { status: 400, body: { error: 'NOT_FOUND', error_description: 'Item was not found' } };
      const cfg = profileFieldsForDeal(deal);

      const docIncoming = fields[cfg.documentsCamelKey] !== undefined ? fields[cfg.documentsCamelKey] : fields[cfg.documentsField];
      if (docIncoming !== undefined) {
        if (!Array.isArray(docIncoming)) {
          return { status: 400, body: { error: 'INVALID_REQUEST', error_description: 'Documents list must be an array' } };
        }
        const nextIds = [];
        for (const entry of docIncoming) {
          if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.id != null) {
            nextIds.push(String(entry.id));
          } else if (Array.isArray(entry) && entry.length === 2) {
            const rec = allocateFile(state, { name: entry[0], bytes: entry[1] });
            nextIds.push(rec.id);
          } else {
            return { status: 400, body: { error: 'INVALID_REQUEST', error_description: 'Unsupported file entry' } };
          }
        }
        state.dealDocumentFiles[dealId] = nextIds;
        deal[cfg.documentsField] = nextIds.map((id) => ({ id: Number(id) }));
      }
      deal.DATE_MODIFY = stampNow();
      return { status: 200, body: { result: { item: { id: Number(dealId) } } } };
    });
  }

  function readFileById(fileId, token = null) {
    const state = store.read();
    const rec = state.files[String(fileId)];
    if (!rec) return null;
    if (token && rec.token && token !== rec.token) return null;
    return {
      ...rec,
      bytes: Buffer.from(rec.base64, 'base64'),
    };
  }

  // ---- Driver / Test simulation helpers ------------------------------------------------------------------
  function updateDealStage(dealId, stageId, extraFields = {}, { modifiedAt } = {}) {
    return store.update((state) => {
      const deal = state.deals[String(dealId)];
      if (!deal) throw new Error(`FakeBitrix: deal ${dealId} not found`);
      deal.STAGE_ID = stageId;
      Object.assign(deal, extraFields);
      deal.DATE_MODIFY = stampNow(modifiedAt);
      return { ...deal };
    });
  }

  function setQuotation(dealId, { profile = null, pdfBytes, fileName = 'quotation.pdf', amount, currency, stageId, modifiedAt } = {}) {
    return store.update((state) => {
      const deal = state.deals[String(dealId)];
      if (!deal) throw new Error(`FakeBitrix: deal ${dealId} not found`);
      const cfg = profileFieldsForDeal(deal, profile);
      const bytes = pdfBytes || deterministicPdfBytes(`quotation-${dealId}-${Date.now()}`);
      const rec = allocateFile(state, { name: fileName, bytes, contentType: 'application/pdf' });
      deal[cfg.quotation.FILE] = { id: Number(rec.id), url: fileMachineUrl(rec), urlMachine: fileMachineUrl(rec) };
      if (amount !== undefined) deal[cfg.quotation.AMOUNT] = amount === null ? '' : String(amount);
      if (currency !== undefined) deal[cfg.quotation.CURRENCY] = currency === null ? '' : String(currency);
      if (stageId !== undefined) deal.STAGE_ID = stageId;
      deal.DATE_MODIFY = stampNow(modifiedAt);
      return { deal: { ...deal }, fileId: rec.id, sha256: rec.sha256, sizeBytes: rec.sizeBytes };
    });
  }

  function clearQuotationFile(dealId, { profile = null, modifiedAt } = {}) {
    return store.update((state) => {
      const deal = state.deals[String(dealId)];
      if (!deal) throw new Error(`FakeBitrix: deal ${dealId} not found`);
      const cfg = profileFieldsForDeal(deal, profile);
      deal[cfg.quotation.FILE] = null;
      deal.DATE_MODIFY = stampNow(modifiedAt);
      return { ...deal };
    });
  }

  function readBackDeal(dealId) {
    const state = store.read();
    const deal = state.deals[String(dealId)];
    if (!deal) return null;
    return {
      deal: { ...deal },
      documentFileIds: [...(state.dealDocumentFiles[String(dealId)] || [])],
    };
  }

  function getCalls() {
    return store.read().calls;
  }

  function getState() {
    return store.read();
  }

  function buildWebhookPayload({ dealId, event = 'ONCRMDEALUPDATE', applicationToken, ts }) {
    const timestamp = ts || Math.floor(now().getTime() / 1000);
    const params = new URLSearchParams();
    params.set('event', event);
    params.set('data[FIELDS][ID]', String(dealId));
    params.set('ts', String(timestamp));
    params.set('auth[application_token]', String(applicationToken));
    return {
      event,
      dealId: String(dealId),
      ts: timestamp,
      body: params.toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    };
  }

  async function deliverWebhook({ targetUrl, dealId, event = 'ONCRMDEALUPDATE', applicationToken, ts, fetchImpl = (...args) => fetch(...args) }) {
    const built = buildWebhookPayload({ dealId, event, applicationToken, ts });
    const res = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: built.headers,
      body: built.body,
      redirect: 'error',
    });
    const text = await res.text().catch(() => '');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    store.update((state) => {
      state.webhooks.push({
        at: new Date(now()).toISOString(),
        event,
        dealId: String(dealId),
        ts: built.ts,
        status: res.status,
      });
    });
    return { status: res.status, body: parsed, ts: built.ts };
  }

  return {
    stateFile: store.stateFile,
    portalHost,
    crmDealAdd,
    crmDealGet,
    crmDealList,
    crmItemGet,
    crmItemUpdate,
    readFileById,
    updateDealStage,
    setQuotation,
    clearQuotationFile,
    readBackDeal,
    getCalls,
    getState,
    buildWebhookPayload,
    deliverWebhook,
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { return resolve(JSON.parse(text)); } catch (err) { return reject(err); }
    });
    req.on('error', reject);
  });
}

function createFakeBitrixServer({
  stateFile,
  host = '127.0.0.1',
  port = 0,
  portalHost = '127.0.0.1',
  firstDealId = DEFAULT_FIRST_DEAL_ID,
  firstFileId = DEFAULT_FIRST_FILE_ID,
  now = () => new Date(),
} = {}) {
  const store = createFakeBitrixStore({ stateFile, portalHost, firstDealId, firstFileId, now });
  let unavailable = false;

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, `http://${host}`);
    if (parsed.pathname === '/__fake/health' && req.method === 'GET') {
      if (unavailable) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, service: 'fake-bitrix', unavailable: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'fake-bitrix', pid: process.pid, stateFile: store.stateFile }));
      return;
    }
    if (unavailable) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'SERVICE_UNAVAILABLE', error_description: 'Fake Bitrix is marked unavailable' }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname.startsWith('/fake-bitrix/files/')) {
      const fileId = parsed.pathname.slice('/fake-bitrix/files/'.length);
      const token = parsed.searchParams.get('token');
      const file = store.readFileById(fileId, token);
      if (!file) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'FILE_NOT_FOUND' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': file.contentType || 'application/pdf',
        'Content-Length': String(file.bytes.length),
      });
      res.end(file.bytes);
      return;
    }

    if (req.method === 'POST' && parsed.pathname.startsWith('/rest/')) {
      const method = parsed.pathname.slice('/rest/'.length).replace(/\.json$/, '');
      let payload;
      try {
        payload = await readJsonBody(req);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'INVALID_JSON', error_description: 'Malformed JSON body' }));
        return;
      }
      let out;
      if (method === 'crm.deal.add') out = store.crmDealAdd(payload);
      else if (method === 'crm.deal.get') out = store.crmDealGet(payload);
      else if (method === 'crm.deal.list') out = store.crmDealList(payload);
      else if (method === 'crm.item.get') out = store.crmItemGet(payload);
      else if (method === 'crm.item.update') out = store.crmItemUpdate(payload);
      else out = { status: 404, body: { error: 'ERROR_METHOD_NOT_FOUND', error_description: `Method ${method} not found` } };

      res.writeHead(out.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.body));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });

  return {
    store,
    server,
    setUnavailable: (flag) => { unavailable = Boolean(flag); },
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        resolve({
          host: addr.address,
          port: addr.port,
          webhookUrl: `http://${addr.address}:${addr.port}/rest/`,
          healthUrl: `http://${addr.address}:${addr.port}/__fake/health`,
          portalHost,
        });
      });
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

module.exports = {
  DEFAULT_FIRST_DEAL_ID,
  DEFAULT_FIRST_FILE_ID,
  deterministicPdfBytes,
  createFakeBitrixStore,
  createFakeBitrixServer,
};
