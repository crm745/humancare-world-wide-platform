import { useRef, useState } from 'react';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { DetailSection } from '../../requests/components/DetailSection';
import { changeCaseStage, getCase } from '../api';
import { caseActionCopy, caseActionError, caseActionsOffered } from '../caseActions.mjs';
import { caseStatusLabel } from '../caseView.mjs';

// Cancel / Complete for a Commercial Airlines Case, through the existing stage change. The Case is read again just before the change: if its
// status moved since the page was loaded, nothing is sent. No note is sent (stage notes are shown to the patient). Renders nothing when not offered.
export default function CaseActions({ caseRecord, serviceKey, onChanged }) {
  const [stage, setStage] = useState(null); // the stage being confirmed
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const saving = useRef(false);
  const actions = caseActionsOffered({ status: caseRecord.status, serviceKey });
  if (!actions.length && !notice) return null;

  const open = (next) => { setError(null); setNotice(null); setStage(next); };
  const close = () => { if (saving.current) return; setStage(null); setError(null); };

  const submit = async () => {
    if (saving.current || !stage) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      const current = await getCase(caseRecord.id);
      if (current.status !== caseRecord.status) {
        setStage(null);
        setNotice({ tone: 'warning', text: `Nothing was changed: the Case is now ${caseStatusLabel(current.status)}.` });
      } else {
        await changeCaseStage(caseRecord.id, stage);
        setStage(null);
        setNotice({ tone: 'success', text: stage === 'completed' ? 'The Case was marked completed.' : 'The Case was cancelled.' });
      }
      onChanged();
    } catch (err) {
      setError(caseActionError(err));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const copy = stage ? caseActionCopy(stage, caseRecord.referenceNumber, serviceKey) : null;
  return (
    <DetailSection title="Case actions">
      {notice && <Alert tone={notice.tone} className="mb-3">{notice.text}</Alert>}
      <div className="flex flex-wrap gap-2">
        {actions.map((a) => (
          <Button key={a.stage} size="sm" variant={a.stage === 'cancelled' ? 'danger' : 'secondary'} onClick={() => open(a.stage)}>{a.label}</Button>
        ))}
      </div>
      {copy && (
        <ConfirmDialog open title={copy.title} confirmLabel={copy.confirmLabel} tone={copy.tone} busy={busy} error={error} onConfirm={submit} onCancel={close}>
          <Alert tone={stage === 'cancelled' ? 'warning' : 'info'}>{copy.warning}</Alert>
        </ConfirmDialog>
      )}
    </DetailSection>
  );
}
