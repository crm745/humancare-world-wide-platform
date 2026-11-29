import { Link } from 'react-router-dom';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { DataTable } from '@/components/ui/DataTable';
import { formatDateTime } from '../../requests/format';
import { awaitingCaseName } from '../reviewView.mjs';

const linkClass = 'font-semibold text-brand-700 hover:underline focus:outline-none focus-visible:ring-4 focus-visible:ring-brand-100';

// The "Awaiting invoices" tab. `invoices` is useAwaitingInvoices(), held by the page so the tab can show its count.
export default function AwaitingInvoices({ invoices }) {
  const { rows, loading, error, busyId, notice, retry } = invoices;
  const columns = [
    { key: 'case', header: 'Case', render: (r) => <Link to={`/cases/${r.caseId}`} className={linkClass}>{awaitingCaseName(r)}</Link> },
    { key: 'versionNumber', header: 'Quotation', render: (r) => `Version ${r.versionNumber}` },
    { key: 'acceptedAt', header: 'Accepted', render: (r) => (r.acceptedAt ? formatDateTime(r.acceptedAt) : '—') },
    { key: 'invoice', header: 'Invoice', render: () => 'Not created yet' },
    {
      key: 'actions', header: 'Actions', render: (r) => (
        <Button size="sm" variant="secondary" loading={busyId === r.id} disabled={busyId != null} aria-label={`Retry invoice for ${awaitingCaseName(r)} version ${r.versionNumber}`} onClick={() => retry(r)}>
          Retry
        </Button>
      ),
    },
  ];
  return (
    <div className="space-y-3">
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
      <p className="text-sm text-slate-500">Patients accepted these quotations, but no invoice exists yet. The system also retries by itself. A closed or ineligible Case stays listed and cannot be invoiced.</p>
      <DataTable columns={columns} rows={rows ?? []} rowKey={(r) => r.id} loading={loading} error={error} caption="Accepted quotations without an invoice" empty={{ title: 'No quotation is waiting for an invoice' }} />
    </div>
  );
}
