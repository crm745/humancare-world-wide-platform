import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { authorizeShare, retryShare, revokeShare } from '../requests/api';
import { listRequestShares } from './api';
import { initialSharesState, performShareAction, shareTexts, sharesReducer, visibleShares } from './mortalShares.mjs';

/**
 * Bitrix Deal sharing of a Human Mortal Remains Case's documents. `requestId` is null for any other Case: nothing is fetched and nothing is offered.
 *  - `shares`:  { [caseDocumentId]: newest share }, `loaded` / `error` for the list itself;
 *  - `notice`:  { tone, text } for the page; `busyId`: the document whose action is in flight; `revoke`: null, or { share, doc, error, busy } while the reason is asked.
 * One consequential action runs at a time (the ref is checked synchronously, before React re-renders). After a success or a stale answer the shares AND the Case are reloaded.
 */
export function useMortalShares(requestId, { onChanged }) {
  const [reloadKey, setReloadKey] = useState(0);
  const [state, dispatch] = useReducer(sharesReducer, initialSharesState);
  const loads = useRef(0); // numbers every load, so only the newest answer is ever applied
  const [notice, setNotice] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [revoke, setRevoke] = useState(null);
  const running = useRef(false);

  useEffect(() => {
    if (requestId == null) return undefined;
    const controller = new AbortController();
    loads.current += 1;
    const seq = loads.current;
    dispatch({ type: 'start', requestId, seq });
    listRequestShares(requestId, { signal: controller.signal })
      .then((list) => { if (!controller.signal.aborted) dispatch({ type: 'loaded', requestId, seq, list }); })
      .catch((err) => { if (!controller.signal.aborted) dispatch({ type: 'failed', requestId, seq, error: err.message || 'The sharing status could not be loaded.' }); });
    return () => controller.abort();
  }, [requestId, reloadKey]);

  const refresh = useCallback(() => {
    // The list is out of date NOW: nothing is offered from it until the new answer arrives, and any answer to a load that started before this moment is rejected
    // (the sequence number moves on synchronously, so it cannot slip in before the next effect runs).
    loads.current += 1;
    dispatch({ type: 'invalidate', requestId, seq: loads.current });
    setReloadKey((k) => k + 1);
    onChanged();
  }, [onChanged, requestId]);

  const run = useCallback(async (doc, action, texts) => {
    if (running.current) return null;
    running.current = true;
    setBusyId(doc.id);
    setNotice(null);
    try {
      const outcome = await performShareAction({ action, texts, refresh });
      setNotice(outcome.notice);
      return outcome;
    } finally {
      running.current = false;
      setBusyId(null);
    }
  }, [refresh]);

  const authorize = useCallback((doc) => run(doc, () => authorizeShare(requestId, doc.id), shareTexts.authorize(doc.name)), [requestId, run]);
  const retry = useCallback((share, doc) => run(doc, () => retryShare(requestId, share.id), shareTexts.retry(doc.name, share)), [requestId, run]);

  const openRevoke = useCallback((share, doc) => {
    if (running.current) return;
    setNotice(null);
    setRevoke({ share, doc, error: null, busy: false });
  }, []);
  const closeRevoke = useCallback(() => { if (!running.current) setRevoke(null); }, []);

  const submitRevoke = useCallback(async (reason) => {
    if (!revoke) return;
    const { share, doc } = revoke;
    setRevoke({ share, doc, error: null, busy: true });
    const outcome = await run(doc, () => revokeShare(requestId, share.id, reason), shareTexts.revoke(doc.name));
    if (!outcome) { setRevoke({ share, doc, error: null, busy: false }); return; }
    // Success or a stale answer closes the dialog; any other failure keeps it open with the server's message, so the Admin can try again.
    if (outcome.ok || outcome.stale) setRevoke(null);
    else setRevoke({ share, doc, error: outcome.message, busy: false });
  }, [revoke, requestId, run]);

  const visible = visibleShares(state, requestId); // never another Case's list
  return {
    shares: visible.shares, loaded: visible.loaded, loading: visible.loading, error: visible.error, notice, busyId, revoke,
    authorize, retry, openRevoke, closeRevoke, submitRevoke, dismissNotice: () => setNotice(null),
  };
}
