import { useCallback, useEffect, useRef, useState } from 'react';
import { listAwaitingInvoices, retryInvoice } from './api';
import { retryError, retrySuccess } from './reviewView.mjs';

/**
 * Accepted quotations that still have no invoice, and the Admin's retry. One retry runs at a time (the ref is checked synchronously, before React
 * re-renders the disabled buttons). After an answer the list is loaded again, so the screen shows what the server holds. The retry is safe to repeat: the
 * server returns the existing invoice instead of making a second one.
 */
export function useAwaitingInvoices() {
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState({ rows: null, loading: true, error: null });
  const [busyId, setBusyId] = useState(null);
  const [notice, setNotice] = useState(null);
  const saving = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setState((prev) => ({ ...prev, loading: true, error: null }));
    listAwaitingInvoices({ signal: controller.signal })
      .then((rows) => { if (!controller.signal.aborted) setState({ rows, loading: false, error: null }); })
      .catch((err) => { if (!controller.signal.aborted) setState((prev) => ({ rows: prev.rows, loading: false, error: err.message || 'Could not load the quotations awaiting an invoice.' })); });
    return () => controller.abort();
  }, [reloadKey]);

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  const retry = useCallback(async (row) => {
    if (saving.current) return;
    saving.current = true;
    setBusyId(row.id);
    setNotice(null);
    try {
      const result = await retryInvoice(row.id);
      setNotice({ tone: 'success', text: retrySuccess(result, row) });
    } catch (err) {
      setNotice({ tone: 'error', text: retryError(err, row) });
    } finally {
      saving.current = false;
      setBusyId(null);
      reload();
    }
  }, [reload]);

  return { ...state, busyId, notice, reload, retry };
}
