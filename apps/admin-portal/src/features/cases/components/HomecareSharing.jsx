import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';

// One Home Healthcare report's automatic sharing status (cases/homecareShares.mjs). Retry and Revoke only: there is deliberately no Authorize.
export function HomecareSharing({ doc, view, share, actions }) {
  const disabled = actions.busyId != null || actions.revoke != null;
  return (
    <div className="w-full border-t border-slate-100 pt-3" aria-label={`Bitrix sharing of ${doc.name}`} data-share-state={view.state}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Automatic Bitrix Deal sharing</p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Badge tone={view.tone}>{view.label}</Badge>
            {view.tryText && <span className="text-xs text-slate-500">{view.tryText}</span>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {view.canRetry && (
            <Button variant="secondary" size="sm" aria-label={`Retry sharing of ${doc.name}`} loading={actions.busyId === doc.id} disabled={disabled} onClick={() => (view.confirmRetry ? actions.askRetry(share, doc) : actions.retry(share, doc))}>
              Retry
            </Button>
          )}
          {view.canRevoke && (
            <Button variant="secondary" size="sm" aria-label={`Revoke sharing of ${doc.name}`} disabled={disabled} onClick={() => actions.openRevoke(share, doc)}>
              Revoke
            </Button>
          )}
        </div>
      </div>
      <p className={`mt-2 text-sm ${view.attention ? 'font-medium text-red-800' : 'text-slate-600'}`}>{view.instruction}</p>
      {view.reasonCode && <p className="mt-1 break-words text-xs text-slate-500">Reason code: <span className="font-mono">{view.reasonCode}</span></p>}
      {view.detail && <p className="mt-1 break-words text-xs text-slate-500">{view.detail}</p>}
    </div>
  );
}
