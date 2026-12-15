import { useCallback, useEffect, useRef, useState } from 'react';
import { retryShare, revokeShare } from '../requests/api';
import { getHomecareShareStatus } from './api';
import { autoShareStatusByDocument } from './homecareShares.mjs';
import { performShareAction, shareTexts } from './mortalShares.mjs';

const EMPTY = { shares: {}, notes: {}, sharing: null };

/**
 * Automatic Bitrix Deal sharing of a Home Healthcare or Ground Ambulance Case's reports: read, Retry and Revoke only. `requestId` is null for any other Case: nothing is fetched.
 * While a load is running, or after it failed, `loaded` is false and nothing is offered. One action runs at a time.
 */
export function useHomecareShares(requestId, { onChanged, fetcher = getHomecareShareStatus, statusKey = 'homecare' }) {
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState({ requestId: null, key: -1, data: EMPTY, error: null });
  const [notice, setNotice] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [revoke, setRevoke] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const running = useRef(false);

  useEffect(() => {
    if (requestId == null) return undefined;
    const controller = new AbortController();
    fetcher(requestId, { signal: controller.signal })
      .then((answer) => { if (!controller.signal.aborted) setState({ requestId, key: reloadKey, data: autoShareStatusByDocument(answer, statusKey), error: null }); })
      .catch((err) => {
        if (!controller.signal.aborted) setState((s) => ({ requestId, key: reloadKey, data: s.requestId === requestId ? s.data : EMPTY, error: err.message || 'The sharing status could not be loaded.' }));
      });
    return () => controller.abort();
  }, [requestId, reloadKey, fetcher, statusKey]);

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);
  const refresh = useCallback(() => { reload(); onChanged(); }, [reload, onChanged]);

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

  const retry = useCallback((share, doc) => run(doc, () => retryShare(requestId, share.id), shareTexts.retry(doc.name, share)), [requestId, run]);
  // A retry after an upload that may have arrived: asked for again, with what to check.
  const askRetry = useCallback((share, doc) => { if (!running.current) setConfirm({ share, doc }); }, []);
  const closeRetry = useCallback(() => setConfirm(null), []);
  const confirmRetry = useCallback(async () => {
    if (!confirm) return;
    setConfirm(null);
    await retry(confirm.share, confirm.doc);
  }, [confirm, retry]);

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
    if (!outcome) setRevoke({ share, doc, error: null, busy: false });
    else if (outcome.ok || outcome.stale) setRevoke(null);
    else setRevoke({ share, doc, error: outcome.message, busy: false });
  }, [revoke, requestId, run]);

  const mine = requestId != null && state.requestId === requestId; // never another Case's status
  return {
    ...(mine ? state.data : EMPTY),
    loaded: mine && state.key === reloadKey && !state.error,
    loading: requestId != null && (!mine || state.key !== reloadKey),
    error: mine ? state.error : null,
    notice, busyId, revoke, confirm,
    reload, retry, askRetry, closeRetry, confirmRetry, openRevoke, closeRevoke, submitRevoke,
  };
}
