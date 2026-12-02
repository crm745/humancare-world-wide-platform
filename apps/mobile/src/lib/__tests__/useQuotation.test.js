/* global describe, test, expect, jest, beforeEach */
// The patient's quotation hook with the REAL lib/quotations.js, lib/quotationView.js and lib/documentsView.js (the duplicate-tap guard). React is replaced by a
// tiny hook runtime (no renderer is installed in this project, the same approach as usePayment.test.js). Only the network and the PDF download are faked.
// This is what "Confirm acceptance" runs: it is the ONLY thing that can send an acceptance, and Cancel never reaches it.
const mockApiGet = jest.fn();
const mockApiPost = jest.fn();
jest.mock('../api', () => ({ apiGet: (...a) => mockApiGet(...a), apiPost: (...a) => mockApiPost(...a) }));
jest.mock('../download', () => ({ downloadDocument: jest.fn(), downloadErrorInfo: () => ({ key: 'docs_err_generic' }) }));

const mockRt = { slots: [], i: 0, queue: [] };
jest.mock('react', () => {
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, n) => Object.is(x, b[n]));
  const slot = (make) => { const k = mockRt.i++; if (!mockRt.slots[k]) mockRt.slots[k] = make(); return mockRt.slots[k]; };
  return {
    useState: (init) => { const s = slot(() => ({ v: typeof init === 'function' ? init() : init })); return [s.v, (n) => { s.v = typeof n === 'function' ? n(s.v) : n; }]; },
    useRef: (init) => slot(() => ({ ref: { current: init } })).ref,
    useCallback: (fn, deps) => { const s = slot(() => ({ fn, deps })); if (!same(s.deps, deps)) { s.fn = fn; s.deps = deps; } return s.fn; },
    useEffect: (fn, deps) => {
      const s = slot(() => ({ deps: null, first: true }));
      if (s.first || deps === undefined || !same(s.deps, deps)) { s.first = false; s.deps = deps; s.run = fn; mockRt.queue.push(s); }
    },
  };
});

const { useQuotation: quotationHook } = require('../useQuotation'); // renamed: this helper is a test harness, not a component (react-hooks/rules-of-hooks)

const apiError = (status, code) => Object.assign(new Error('the server sentence is never shown'), { status, code });
const published = (over = {}) => ({ id: 762, versionNumber: 1, status: 'published', amount: '1000.000', currency: 'INR', expired: false, canDecide: true, ...over });
const payload = (quotation) => ({ quotation, lastDecision: null });
const flush = () => new Promise((resolve) => setImmediate(resolve));

let current;
function render(requestId = 7) {
  mockRt.i = 0;
  current = quotationHook(requestId);
  const queued = mockRt.queue.splice(0);
  for (const s of queued) { if (typeof s.cleanup === 'function') s.cleanup(); s.cleanup = s.run(); }
  return current;
}
const unmount = () => { for (const s of mockRt.slots) if (s && typeof s.cleanup === 'function') s.cleanup(); mockRt.slots = []; mockRt.queue = []; };

async function openPublished() {
  mockApiGet.mockResolvedValue(payload(published()));
  render();
  await flush();
  return render();
}

beforeEach(() => { unmount(); mockApiGet.mockReset(); mockApiPost.mockReset(); });

describe('loading the quotation, and Cancel', () => {
  test('a published quotation loads as "available" (Accept is offered) and nothing is sent just by showing it', async () => {
    const hook = await openPublished();
    expect(hook.status).toBe('ready');
    expect(hook.state.kind).toBe('available');
    expect(hook.state.quotation.id).toBe(762);
    expect(mockApiGet).toHaveBeenCalledTimes(1);
    expect(mockApiGet).toHaveBeenCalledWith('/requests/me/7/quotation');
    expect(mockApiPost).not.toHaveBeenCalled(); // opening the screen, opening the dialog and pressing Cancel never call accept: only hook.accept does
    expect(hook.busy).toBe(false);
  });

  test('a rejected, expired or unavailable quotation is never "available": the UI offers no Accept for it', async () => {
    for (const [quotation, kind] of [
      [published({ status: 'accepted', canDecide: false }), 'accepted'],
      [published({ expired: true }), 'expired'],
      [published({ canDecide: false }), 'unavailable'],
    ]) {
      unmount();
      mockApiGet.mockResolvedValue(payload(quotation));
      render(); await flush();
      expect(render().state.kind).toBe(kind);
    }
    unmount();
    mockApiGet.mockResolvedValue({ quotation: null, lastDecision: { status: 'rejected', versionNumber: 1 } });
    render(); await flush();
    expect(render().state.kind).toBe('rejected');
    expect(mockApiPost).not.toHaveBeenCalled();
  });
});

describe('Confirm acceptance', () => {
  test('sends the acceptance ONCE for the exact version shown, shows a loading state while it runs, then shows what the server now holds', async () => {
    const hook = await openPublished();
    let release;
    mockApiPost.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ alreadyAccepted: false, quotation: published({ status: 'accepted', canDecide: false }) }); }));
    mockApiGet.mockResolvedValue(payload(published({ status: 'accepted', canDecide: false }))); // the reload after the decision
    const run = hook.accept(hook.state.quotation);
    await flush();
    expect(render().busy).toBe(true); // the loading state
    expect(mockApiPost).toHaveBeenCalledTimes(1);
    expect(mockApiPost).toHaveBeenCalledWith('/quotations/762/accept', {}); // the exact version id, an empty body: no amount, no patient id
    release();
    expect(await run).toEqual({ ok: true, kind: 'accept', already: false });
    await flush();
    const after = render();
    expect(after.busy).toBe(false);
    expect(mockApiGet).toHaveBeenCalledTimes(2); // refreshed from the server
    expect(after.state.kind).toBe('accepted');
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  test('repeated taps cannot send a second request: a second Confirm while the first runs is refused locally', async () => {
    const hook = await openPublished();
    let release;
    mockApiPost.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ alreadyAccepted: false }); }));
    mockApiGet.mockResolvedValue(payload(published({ status: 'accepted', canDecide: false })));
    const first = hook.accept(hook.state.quotation);
    const second = hook.accept(hook.state.quotation); // the same tick, before anything re-rendered
    const third = hook.reject(hook.state.quotation, 'Too high for us'); // Accept and Reject together are also one decision at a time
    expect(await second).toEqual({ ok: false, busy: true });
    expect(await third).toEqual({ ok: false, busy: true });
    expect(mockApiPost).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toMatchObject({ ok: true });
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  test('"already accepted" (a repeat of the same decision) is reported as such and the card still reloads', async () => {
    const hook = await openPublished();
    mockApiPost.mockResolvedValue({ alreadyAccepted: true });
    mockApiGet.mockResolvedValue(payload(published({ status: 'accepted', canDecide: false })));
    expect(await hook.accept(hook.state.quotation)).toEqual({ ok: true, kind: 'accept', already: true });
    expect(mockApiGet).toHaveBeenCalledTimes(2);
  });
});

describe('failures: the quotation stays consistent with the server and the patient can retry', () => {
  test('a network failure: our message, nothing reloaded or assumed, not busy, and the retry sends again', async () => {
    const hook = await openPublished();
    mockApiPost.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'network' }));
    const failed = await hook.accept(hook.state.quotation);
    expect(failed).toEqual({ ok: false, key: 'quotation_err_network', stale: false });
    expect(mockApiGet).toHaveBeenCalledTimes(1); // no reload: the server was never reached, the card still shows the published quotation
    const after = render();
    expect(after.busy).toBe(false);
    expect(after.state.kind).toBe('available'); // still decidable: the patient can retry
    mockApiPost.mockResolvedValueOnce({ alreadyAccepted: false });
    mockApiGet.mockResolvedValue(payload(published({ status: 'accepted', canDecide: false })));
    expect(await after.accept(after.state.quotation)).toMatchObject({ ok: true });
    expect(mockApiPost).toHaveBeenCalledTimes(2);
  });

  test('a replaced (superseded), expired or already-decided quotation: our message, and the card reloads to what the server holds', async () => {
    for (const [code, key] of [['quotation_superseded', 'quotation_err_superseded'], ['quotation_expired', 'quotation_err_expired'], ['quotation_already_decided', 'quotation_err_decided']]) {
      unmount(); mockApiPost.mockReset(); mockApiGet.mockReset();
      const hook = await openPublished();
      mockApiPost.mockRejectedValueOnce(apiError(409, code));
      mockApiGet.mockResolvedValue(payload(published({ id: 900, versionNumber: 2 }))); // the newer version
      expect(await hook.accept(hook.state.quotation)).toEqual({ ok: false, key, stale: true });
      await flush();
      expect(mockApiGet).toHaveBeenCalledTimes(2);
      expect(render().state.quotation.id).toBe(900); // the next Confirm would name the NEW version, never the old id
    }
  });

  test('a session that expired and a rate limit: our message, not stale, retry allowed', async () => {
    const hook = await openPublished();
    mockApiPost.mockRejectedValueOnce(apiError(401, 'session_expired'));
    expect(await hook.accept(hook.state.quotation)).toEqual({ ok: false, key: 'quotation_err_session', stale: false });
    mockApiPost.mockRejectedValueOnce(apiError(429));
    expect(await hook.accept(hook.state.quotation)).toEqual({ ok: false, key: 'quotation_err_busy', stale: false });
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(mockApiGet).toHaveBeenCalledTimes(1);
  });

  test('the server\'s own English sentence is never what the hook hands to the screen', async () => {
    const hook = await openPublished();
    mockApiPost.mockRejectedValueOnce(apiError(500, 'something_odd'));
    const outcome = await hook.accept(hook.state.quotation);
    expect(outcome).toEqual({ ok: false, key: 'quotation_err_generic', stale: false });
    expect(JSON.stringify(outcome)).not.toContain('server sentence');
  });
});
