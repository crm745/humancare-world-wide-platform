import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, ShieldAlert } from 'lucide-react';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { DataTable } from '@/components/ui/DataTable';
import { PageHeader } from '@/components/ui/PageHeader';
import { Tabs } from '@/components/ui/Tabs';
import { useAuth } from '@/hooks/useAuth';
import { usePageTitle } from '@/hooks/usePageTitle';
import { formatDateTime } from '../../requests/format';
import { dismissQuarantinedEvent, getDealReviews, resolveDealReview } from '../api';
import AwaitingInvoices from '../components/AwaitingInvoices';
import { useAwaitingInvoices } from '../useAwaitingInvoices';
import { actionError, isStale, reasonValid, REASONS, resolveCopy, reviewActions, reviewTypeLabel, settlementLabel } from '../reviewView.mjs';

const linkClass = 'font-semibold text-brand-700 hover:underline focus:outline-none focus-visible:ring-4 focus-visible:ring-brand-100';
const when = (value) => (value ? formatDateTime(value) : '—');

// A reason code is mandatory for every resolve and dismiss (it is what the audit log records). Rendered only while open.
function ReasonDialog({ dialog, busy, error, onConfirm, onCancel }) {
  const [reason, setReason] = useState('');
  const copy = dialog.type === 'dismiss'
    ? { title: `Dismiss event ${dialog.event.inboxEventId}?`, confirmLabel: 'Dismiss event', warning: 'The event leaves this list. It is not processed, and it stays in the audit log. The Case is not changed.' }
    : resolveCopy(dialog.type, dialog.review);
  return (
    <ConfirmDialog open title={copy.title} confirmLabel={copy.confirmLabel} busy={busy} error={error} confirmDisabled={!reasonValid(reason)} onConfirm={() => onConfirm(reason)} onCancel={onCancel}>
      <Alert tone="info">{copy.warning}</Alert>
      <div>
        <label htmlFor="review-reason" className="mb-1.5 block text-sm font-medium text-slate-700">Reason</label>
        <select id="review-reason" value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:outline-none focus-visible:ring-4 focus-visible:ring-brand-100">
          <option value="">Choose a reason…</option>
          {REASONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
      </div>
    </ConfirmDialog>
  );
}

// What needs a person: Deal, refund and completion reviews, quarantined Bitrix24 events and payments received during a review. Any Admin may look;
// resolving and dismissing are Superadmin only (the server enforces it).
export default function ReviewsPage() {
  usePageTitle('Reviews');
  const { isSuperadmin } = useAuth();
  const [tab, setTab] = useState('reviews');
  const [state, setState] = useState({ data: null, loading: true, error: null });
  const [reloadKey, setReloadKey] = useState(0);
  const [dialog, setDialog] = useState(null); // { type: 'resume' | 'complete' | 'dismiss', review?, event? }
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState(null);
  const [notice, setNotice] = useState(null);
  const saving = useRef(false);
  const invoices = useAwaitingInvoices();

  useEffect(() => {
    const controller = new AbortController();
    setState((prev) => ({ ...prev, loading: true }));
    getDealReviews({ signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setState({ data, loading: false, error: null }); })
      .catch((err) => { if (!controller.signal.aborted) setState((prev) => ({ data: prev.data, loading: false, error: err.message || 'Could not load the reviews.' })); });
    return () => controller.abort();
  }, [reloadKey]);

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);
  const open = (next) => { setNotice(null); setDialogError(null); setDialog(next); };
  const close = () => { if (saving.current) return; setDialog(null); setDialogError(null); };

  const submit = async (reasonCode) => {
    if (saving.current || !dialog) return;
    saving.current = true;
    setBusy(true);
    setDialogError(null);
    try {
      if (dialog.type === 'dismiss') await dismissQuarantinedEvent(dialog.event.inboxEventId, { reasonCode });
      else await resolveDealReview(dialog.review.caseId, { action: dialog.type, reasonCode });
      setDialog(null);
      setNotice({ tone: 'success', text: dialog.type === 'dismiss' ? 'The event was dismissed.' : dialog.type === 'complete' ? 'The Case was completed.' : 'The review ended and the Case was resumed.' });
      reload();
    } catch (err) {
      if (isStale(err)) {
        setDialog(null);
        setNotice({ tone: 'warning', text: actionError(err) });
        reload();
      } else {
        setDialogError(actionError(err));
      }
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const reviews = state.data?.reviews ?? [];
  const quarantined = state.data?.quarantinedEvents ?? [];
  const payments = state.data?.paymentsDuringReview ?? [];
  const waiting = state.data?.waitingEvents;

  const reviewColumns = [
    { key: 'caseReference', header: 'Case', render: (r) => <Link to={`/cases/${r.caseId}`} className={linkClass}>{r.caseReference}</Link> },
    { key: 'type', header: 'Review', render: (r) => <Badge tone={r.settlement === 'refunded' ? 'danger' : 'warning'}>{reviewTypeLabel(r.type)}</Badge> },
    { key: 'settlement', header: 'Payment', render: (r) => settlementLabel(r.settlement) },
    { key: 'since', header: 'Since', render: (r) => when(r.since) },
    {
      key: 'actions', header: 'Actions', render: (r) => {
        const actions = reviewActions(r, { isSuperadmin });
        return (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              {actions.resolve.map((action) => (
                <Button key={action} size="sm" variant="secondary" aria-label={`${action === 'complete' ? 'Complete' : 'Resume'} ${r.caseReference}`} onClick={() => open({ type: action, review: r })}>
                  {action === 'complete' ? 'Complete' : 'Resume'}
                </Button>
              ))}
              {actions.canCancelOnCase && <Link to={`/cases/${r.caseId}`} className={`text-sm ${linkClass}`}>Open Case to cancel</Link>}
            </div>
            {actions.note && <p className="max-w-xs text-xs text-slate-500">{actions.note}</p>}
          </div>
        );
      },
    },
  ];
  const eventColumns = [
    { key: 'inboxEventId', header: 'Event' },
    { key: 'caseId', header: 'Case', render: (e) => <Link to={`/cases/${e.caseId}`} className={linkClass}>Case {e.caseId}</Link> },
    { key: 'code', header: 'Why', render: (e) => String(e.code ?? '').replace(/^quarantine:/, '').replace(/_/g, ' ') },
    { key: 'bitrixStageId', header: 'Bitrix stage', render: (e) => e.bitrixStageId ?? '—' },
    { key: 'occurredAt', header: 'When', render: (e) => when(e.occurredAt) },
    ...(isSuperadmin ? [{ key: 'actions', header: 'Actions', render: (e) => <Button size="sm" variant="secondary" aria-label={`Dismiss event ${e.inboxEventId}`} onClick={() => open({ type: 'dismiss', event: e })}>Dismiss</Button> }] : []),
  ];
  const paymentColumns = [
    { key: 'caseId', header: 'Case', render: (p) => <Link to={`/cases/${p.caseId}`} className={linkClass}>Case {p.caseId}</Link> },
    { key: 'review', header: 'Review at the time', render: (p) => reviewTypeLabel(p.review) },
    { key: 'invoiceId', header: 'Invoice' },
    { key: 'paymentId', header: 'Payment' },
    { key: 'occurredAt', header: 'Received', render: (p) => when(p.occurredAt) },
  ];
  const views = {
    reviews: { columns: reviewColumns, rows: reviews, rowKey: (r) => r.caseId, caption: 'Cases that need a decision', empty: { icon: ShieldAlert, title: 'No Case needs a decision' } },
    events: { columns: eventColumns, rows: quarantined, rowKey: (e) => e.inboxEventId, caption: 'Quarantined Bitrix24 events', empty: { title: 'No quarantined events' } },
    payments: { columns: paymentColumns, rows: payments, rowKey: (p) => `${p.paymentId}-${p.occurredAt}`, caption: 'Payments received during a review', empty: { title: 'No payment arrived during a review' } },
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Reviews"
        subtitle="Cases, Bitrix24 events and invoices that need a person. Only a Superadmin can resolve or dismiss."
        actions={<Button variant="secondary" onClick={() => { reload(); invoices.reload(); }} disabled={state.loading || invoices.loading}><RefreshCw className={state.loading || invoices.loading ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />Refresh</Button>}
      />
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
      {waiting?.events > 0 && <Alert tone="info">{waiting.events} Bitrix24 event(s) for {waiting.deals} Deal(s) are waiting for a Case to be linked.</Alert>}
      <Tabs label="Review lists" value={tab} onChange={setTab} tabs={[
        { value: 'reviews', label: 'Case reviews', count: state.data ? reviews.length : undefined },
        { value: 'events', label: 'Quarantined events', count: state.data ? quarantined.length : undefined },
        { value: 'payments', label: 'Payments during review', count: state.data ? payments.length : undefined },
        { value: 'invoices', label: 'Awaiting invoices', count: invoices.rows ? invoices.rows.length : undefined },
      ]} />
      <div id="tabs-panel" role="tabpanel" aria-labelledby={`tabs-tab-${tab}`}>
        {tab === 'invoices' ? <AwaitingInvoices invoices={invoices} /> : <DataTable {...views[tab]} loading={state.loading} error={state.error} />}
      </div>
      {dialog && <ReasonDialog key={`${dialog.type}-${dialog.review?.caseId ?? dialog.event?.inboxEventId}`} dialog={dialog} busy={busy} error={dialogError} onConfirm={submit} onCancel={close} />}
    </div>
  );
}
