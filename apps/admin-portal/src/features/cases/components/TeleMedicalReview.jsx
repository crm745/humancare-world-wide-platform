import { useRef, useState } from 'react';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { formatDateTime } from '../../requests/format';
import { DetailSection } from '../../requests/components/DetailSection';
import { clearTeleMedicalReview } from '../api';
import { teleMedicalReviewError, teleMedicalReviewState } from '../caseActions.mjs';

export default function TeleMedicalReview({ caseRecord, serviceKey, onChanged }) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const saving = useRef(false);

  const state = teleMedicalReviewState(caseRecord, serviceKey);
  if (!state) return null;

  const open = () => {
    if (saving.current) return;
    setError(null);
    setNotice(null);
    setConfirmOpen(true);
  };

  const close = () => {
    if (saving.current) return;
    setConfirmOpen(false);
    setError(null);
  };

  const submit = async () => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await clearTeleMedicalReview(caseRecord.id);
      setConfirmOpen(false);
      setNotice({
        tone: 'success',
        text: res?.alreadyCleared
          ? 'Medical review was already cleared for this Case.'
          : 'Medical review cleared. The patient tracking timeline has been updated.',
      });
      onChanged();
    } catch (err) {
      setError(teleMedicalReviewError(err));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  return (
    <DetailSection title="Medical review">
      {notice && <Alert tone={notice.tone} className="mb-3">{notice.text}</Alert>}
      {state.cleared ? (
        <div className="space-y-1.5">
          <Badge tone="success">Medical review cleared</Badge>
          {state.clearedAt && (
            <p className="text-xs text-slate-500">Cleared {formatDateTime(state.clearedAt)}</p>
          )}
          {state.clearedByAdminId && (
            <p className="text-xs text-slate-500">By Admin #{state.clearedByAdminId}</p>
          )}
        </div>
      ) : state.canClear ? (
        <div className="space-y-3">
          <Badge tone="warning">Pending medical review</Badge>
          <div>
            <Button size="sm" onClick={open} disabled={busy}>
              {busy ? 'Clearing…' : 'Clear Medical Review'}
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-sm text-slate-500">Medical review was not cleared before this Case closed.</p>
      )}
      {confirmOpen && (
        <ConfirmDialog
          open
          title={`Clear medical review for ${caseRecord.referenceNumber}?`}
          confirmLabel="Clear Medical Review"
          tone="primary"
          busy={busy}
          error={error}
          onConfirm={submit}
          onCancel={close}
        >
          <Alert tone="info">
            This records an auditable medical-review clearance and updates the patient&apos;s tracking timeline to Medical review cleared.
          </Alert>
        </ConfirmDialog>
      )}
    </DetailSection>
  );
}
