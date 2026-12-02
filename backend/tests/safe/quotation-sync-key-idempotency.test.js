/* global describe, test, expect */
// F9: the quotation sync key must tell every genuinely new content revision apart (A -> B -> A -> B), while the same observation stays one event.
// In-memory fake of the Case's head version and of the outbox unique key. No database, no Bitrix.
const { detectAndEnqueueQuotationSync, quotationSyncKey } = require('../../src/modules/bitrix/quotation-outbox');

const deal = (amount, file = '65834') => ({ ID: '9', STAGE_ID: 'C38:NEW', UF_CRM_1794985313: { id: file }, UF_CRM_6A3399F56ECFF: amount, UF_CRM_6A23F4E86AA45: 'INR' });

function world(head) {
  const state = { head, events: [] };
  const db = {
    caseQuotation: { findFirst: async () => (state.head ? { ...state.head } : null) },
    integrationOutbox: {
      create: async ({ data }) => {
        if (state.events.some((e) => e.idempotencyKey === data.idempotencyKey)) { const err = new Error('unique'); err.code = 'P2002'; throw err; }
        state.events.push({ ...data });
        return data;
      },
    },
  };
  // What the processor does with an event: the unpublished working version is updated IN PLACE (same version, revision + 1) to the live Deal's content.
  const process = (liveDeal) => {
    state.head = { ...state.head, bitrixAmountRaw: liveDeal.UF_CRM_6A3399F56ECFF, revision: state.head.revision + 1 };
  };
  return { state, db, process };
}
const head0 = { id: 1, versionNumber: 1, revision: 0, bitrixFileId: '65834', bitrixAmountRaw: '100', bitrixCurrencyRaw: 'INR' };
const detect = (w, d) => detectAndEnqueueQuotationSync(w.db, { id: 7 }, d);

describe('quotation sync key', () => {
  test('A -> B -> A -> B on an unpublished working version: every real change is queued, none refused as a duplicate', async () => {
    const w = world({ ...head0 });
    for (const amount of ['200', '100', '200', '100', '200']) {
      expect(await detect(w, deal(amount))).toEqual({ queued: true, reason: 'queued' });
      w.process(deal(amount));
    }
    expect(w.state.events).toHaveLength(5);
    expect(new Set(w.state.events.map((e) => e.idempotencyKey)).size).toBe(5);
  });

  test('duplicate Bitrix events for the same observation stay ONE event', async () => {
    const w = world({ ...head0 });
    expect(await detect(w, deal('200'))).toEqual({ queued: true, reason: 'queued' });
    expect(await detect(w, deal('200'))).toEqual({ queued: false, reason: 'already_queued' });
    expect(await detect(w, deal('200'))).toEqual({ queued: false, reason: 'already_queued' });
    expect(w.state.events).toHaveLength(1);
  });

  test('content equal to the head is never queued', async () => {
    const w = world({ ...head0 });
    expect(await detect(w, deal('100'))).toEqual({ queued: false, reason: 'unchanged' });
  });

  test('out of order: a pending event for B carries identifiers only, so it can never write B over newer content; a Deal back at A queues nothing', async () => {
    const w = world({ ...head0 });
    await detect(w, deal('200'));
    const [stale] = w.state.events;
    expect(Object.keys(stale.payload).sort()).toEqual(['caseId', 'dealId', 'fileId']);
    expect(JSON.stringify(stale.payload)).not.toMatch(/200|amount/i);
    expect(await detect(w, deal('100'))).toEqual({ queued: false, reason: 'unchanged' });
  });

  test('key format: the revision is part of the key; revision 0 keeps the original format; the key fits the unique column', () => {
    const sig = { fileId: '65834', amountRaw: '100', currencyRaw: 'INR' };
    expect(quotationSyncKey(3037, 0, sig)).toMatch(/^bitrix\.quotation\.sync:case:3037:v0:65834:[0-9a-f]{16}$/);
    expect(quotationSyncKey(3037, 2, sig, 0)).toBe(quotationSyncKey(3037, 2, sig));
    expect(quotationSyncKey(3037, 2, sig, 3)).toMatch(/:v2:r3:65834:/);
    expect(quotationSyncKey(3037, 2, sig, 1)).not.toBe(quotationSyncKey(3037, 2, sig, 2));
    expect(quotationSyncKey(3037, 123456, sig, 123456).length).toBeLessThanOrEqual(191);
  });
});
