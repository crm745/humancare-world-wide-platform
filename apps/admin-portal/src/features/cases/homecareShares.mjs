// Home Healthcare (HHC): what the Case page says about AUTOMATIC Bitrix Deal sharing of each report. Pure and DOM-free so `node --test` can run it.
// There is no Authorize and no re-share: HHC sharing is automatic only. The only actions are Retry (a share that failed) and Revoke, and the server
// enforces both again. An uncertain ("ambiguous") upload is never retried from here.
import { latestSharesByCaseDocument } from './mortalShares.mjs';

const REPORT_TYPE = 'Medical Report';
const MANUAL_REVIEW = 'manual_review_required';
const REVOCABLE = ['authorized', 'attaching', 'attached', 'ambiguous', 'failed']; // as the server
// A retry of these can only fail again.
const NO_RETRY = ['duplicate_content_on_deal', 'document_before_activation_cutoff'];
// A recorded integrity failure is never retried (the server refuses it too). "file:storage_unavailable" is an outage, not a finding about the file.
const isIntegrityFailure = (code) => code === 'checksum_changed' || (typeof code === 'string' && code.startsWith('file:') && code !== 'file:storage_unavailable');
// An upload may have reached Bitrix24 although the share ended as failed: the Admin confirms having checked the Deal before a retry.
const CHECK_FIRST = ['file_not_visible_after_update', 'not_landed_after_waiting_period'];

const OFF_REASON = {
  switch_off: 'Automatic sharing is switched off. Nothing is sent until it is switched on.',
  documents_share_switched_off: 'Automatic sharing is switched off. Nothing is sent until it is switched on.',
  documents_field_not_configured: 'Automatic sharing is not set up yet: the Bitrix24 Documents field is not configured. Ask the technical team.',
  activation_cutoff_missing_or_invalid: 'The activation date for automatic sharing is missing or invalid. Ask the technical team to fix it.',
};
const offReason = (code) => OFF_REASON[code] ?? 'The Admin account configured for automatic sharing cannot be used. Ask a Superadmin to check it.';

// The page has no way to add a report to an existing request, so no instruction may suggest one.
const REPLACEMENT = 'A replacement report must be collected through an approved channel and submitted through a supported upload workflow.';
const REFUSED = {
  unsupported_type: `The file is not a real PDF, JPEG, PNG or WEBP, so it is never sent and cannot be shared from here. ${REPLACEMENT} It must be a PDF, JPEG, PNG or WEBP.`,
  ownership_unverified: `It could not be confirmed that the patient uploaded this file, so it is never sent and cannot be shared from here. ${REPLACEMENT}`,
};

// Removal has its own switches: it can still run while automatic sharing is off, but not without the Documents field.
function removal(sharing) {
  if (sharing?.active !== false) {
    return view('removing', 'Removing from the Deal', 'info', 'The report may still be on the Deal until this shows Revoked. The removal runs automatically; no action is needed unless it fails or stays in this state.');
  }
  if (sharing.reason === 'documents_field_not_configured') {
    return view('removing', 'Removal requested: not running', 'warning', 'The Bitrix24 Documents field is not configured, so the system cannot remove the report. Ask Operations to check the Deal and remove it there if present, and tell the technical team.');
  }
  return view('removing', 'Removal requested: not yet confirmed', 'warning', 'Automatic sharing is not running. Removal has its own switches and may still run. If this does not change to Revoked, ask Operations to check the Deal in Bitrix24.');
}

const view = (state, label, tone, instruction, extra = {}) => ({
  state, label, tone, instruction, attention: false, reasonCode: null, detail: null, tryText: null, canRetry: false, confirmRetry: false, canRevoke: false, ...extra,
});

function shareState(share, sharing) {
  const error = typeof share.lastError === 'string' ? share.lastError : '';
  const off = sharing?.active === false;
  switch (share.status) {
    case 'authorized':
      if (error === 'deal_not_verified') return view('waiting', 'Waiting: Deal not verified', 'warning', 'Ask Operations to check the synchronization status of the linked Bitrix24 Deal. The upload continues by itself once the Deal is verified; if it waits too long it fails and can be retried.');
      if (error.startsWith('automation_admin:')) return view('waiting', 'Waiting: automation Admin unavailable', 'warning', 'Ask a Superadmin to check the Admin account configured for automatic sharing. The upload then continues by itself.');
      if (error === 'activation_cutoff_missing_or_invalid') return view('waiting', 'Waiting: configuration problem', 'warning', offReason(error));
      if (off) return view('waiting', 'Waiting: sharing is off', 'warning', offReason(sharing.reason));
      if (error) return view('waiting', 'Waiting to try again', 'info', 'The last attempt did not succeed and is repeated automatically. No action needed.');
      return view('waiting', 'Waiting to attach', 'info', 'The report is queued for the Deal. No action needed.');
    case 'attaching':
      return view('waiting', 'Attaching to the Deal', 'info', off ? offReason(sharing.reason) : 'No action needed.');
    case 'attached':
      return view('shared', 'Shared with the Deal', 'success', 'No action needed.');
    case 'ambiguous':
      if (error.startsWith(MANUAL_REVIEW)) {
        return share.revokeReason
          ? view('ambiguous', 'Needs a person: removal not confirmed', 'warning', 'Open the Deal in Bitrix24 and remove this report there if it is present.')
          : view('ambiguous', 'Needs a person: upload not confirmed', 'warning', 'Open the Deal in Bitrix24 and check whether the report is there. It cannot be retried. Revoke only if it must not be on the Deal.');
      }
      if (error === 'reconciling:deal_not_verified') return view('ambiguous', 'Upload not confirmed: Deal not verified', 'warning', 'Ask Operations to check the synchronization status of the linked Bitrix24 Deal. Once it is verified, the system reads the Deal to find out what happened. Do not upload the report by hand.');
      return view('ambiguous', 'Upload not confirmed: checking the Deal', 'warning', off ? offReason(sharing.reason) : 'The system is reading the Deal to find out what happened. No action needed now.');
    case 'failed':
      if (error === 'duplicate_content_on_deal') return view('failed', 'Not attached: already on the Deal', 'neutral', 'A report with the same content is already on the Deal. No action needed.');
      if (error === 'document_before_activation_cutoff') return view('failed', 'Not attached: uploaded too early', 'neutral', 'It was uploaded before automatic sharing was activated, so it is not shared.');
      if (isIntegrityFailure(error)) return view('failed', 'Attach failed: file integrity', 'danger', `The original stored report is missing or could not be verified, so it cannot be retried. Ask the technical team. ${REPLACEMENT}`);
      if (error === 'file:storage_unavailable') return view('failed', 'Attach failed: storage unavailable', 'danger', 'Retry once document storage is available. The original report is verified before it is queued again.');
      if (CHECK_FIRST.includes(error)) return view('failed', 'Attach failed: check the Deal first', 'danger', 'Open the Deal in Bitrix24. Retry only if the report is not there.');
      return view('failed', 'Attach failed', 'danger', 'Fix the cause shown by the reason code (ask the technical team if it is unclear), then Retry.');
    case 'revoking':
      return removal(sharing);
    case 'revoke_failed':
      return view('failed', 'Removal failed', 'danger', 'Retry the removal, or remove the report from the Deal in Bitrix24.');
    case 'revoked':
      return view('revoked', 'Revoked', 'neutral', 'It will not be shared again.');
    default:
      return view('unknown', String(share.status ?? 'unknown'), 'neutral', 'Ask the technical team.');
  }
}

function noShareState(document, note, sharing, service = 'homecare') {
  if (note?.state === 'refused') return view('refused', 'Refused: will not be shared', 'danger', REFUSED[note.reasonCode] ?? 'This report is refused for good and cannot be shared from here.', { attention: true, reasonCode: note.reasonCode });
  if (note?.state === 'duplicate') {
    return view('duplicate', 'Not sent: same content as another report', 'neutral', note.reasonCode === 'duplicate_of_revoked'
      ? 'A report with this content was revoked, so this copy is not shared either.'
      : "The other report's sharing status covers this content.");
  }
  if (note?.state === 'failing') return view('waiting', 'Waiting: sharing keeps failing', 'warning', 'The system keeps trying. If it does not clear, give the reason code to the technical team.', { attention: true, reasonCode: note.reasonCode });
  if (sharing?.activationFrom && document.uploadedAt && new Date(document.uploadedAt) < new Date(sharing.activationFrom)) {
    return view('not_shared', 'Not shared', 'neutral', 'It was uploaded before automatic sharing was activated, so it is not shared.');
  }
  if (sharing?.active === false) return view('not_shared', 'Not shared', 'neutral', offReason(sharing.reason));
  const waitingText = service === 'ground'
    ? 'A report with a clean virus scan is shared automatically once its Bitrix24 Deal is verified.'
    : 'A report with a clean virus scan is shared automatically once the request is approved and its Bitrix24 Deal is verified.';
  return view('not_shared', 'Not shared yet', 'neutral', waitingText);
}

/**
 * One document's sharing block. `share` is its newest share or undefined, `note` its `notShared` entry or undefined, `sharing` the server's { active, reason }.
 * Until the status is `loaded` nothing is offered and nothing is claimed (null). Documents that are not reports and have no history show no block.
 */
export function homecareDocumentSharing(document, share, { note, sharing, loaded = false, service = 'homecare' } = {}) {
  if (!share && !note && (!loaded || document?.type !== REPORT_TYPE)) return null;
  if (!share) return noShareState(document, note, sharing, service);
  const shown = shareState(share, sharing);
  const error = typeof share.lastError === 'string' && share.lastError ? share.lastError : null;
  const tries = Number.isInteger(share.tryCount) ? share.tryCount : 1;
  const attempts = Number.isInteger(share.attempts) ? share.attempts : 0;
  const canRetry = loaded && (share.status === 'revoke_failed' || (share.status === 'failed' && !NO_RETRY.includes(error) && !isIntegrityFailure(error)));
  return {
    ...shown,
    attention: Boolean(share.needsAttention),
    reasonCode: error,
    detail: share.revokeReason ? `Revocation reason: ${share.revokeReason}` : null,
    tryText: tries > 1 || attempts > 0 ? `Try ${tries} · ${attempts} attempt${attempts === 1 ? '' : 's'} so far` : null,
    canRetry,
    confirmRetry: canRetry && share.status === 'failed' && CHECK_FIRST.includes(error),
    canRevoke: loaded && REVOCABLE.includes(share.status),
  };
}

/** The server's answer as the page holds it: the newest share and the `notShared` entry of each Case document. */
export function autoShareStatusByDocument(answer = {}, key = 'homecare') {
  const meta = answer?.[key];
  const notes = {};
  for (const note of Array.isArray(meta?.notShared) ? meta.notShared : []) {
    if (note && Number.isInteger(note.sourceCaseDocumentId)) notes[note.sourceCaseDocumentId] = note;
  }
  return { shares: latestSharesByCaseDocument(answer?.shares), notes, sharing: meta?.sharing ?? null };
}

export function homecareStatusByDocument({ shares, homecare } = {}) {
  return autoShareStatusByDocument({ shares, homecare }, 'homecare');
}
