// Human Mortal Remains: Bitrix Deal sharing of a Case's documents, as the Case Details page shows and runs it. Pure and DOM-free so `node --test` can run it.
// HMR documents are Case documents: a share names its original by `sourceCaseDocumentId` (never `requestDocumentId`, which Request documents use), and the document
// is authorized by its Case document id. Nothing is ever shared automatically: every share starts with an Admin clicking Authorize on one document.
import { shareView } from '../requests/shares.mjs';

/** The newest share of each Case document: { [sourceCaseDocumentId]: share }. Older generations (revoked, then authorized again) are not shown. */
export function latestSharesByCaseDocument(shares) {
  const latest = {};
  for (const share of Array.isArray(shares) ? shares : []) {
    if (!share || !Number.isInteger(share.sourceCaseDocumentId)) continue;
    const held = latest[share.sourceCaseDocumentId];
    const generation = share.generation ?? 0;
    const heldGeneration = held?.generation ?? 0;
    if (!held || generation > heldGeneration || (generation === heldGeneration && share.id > held.id)) latest[share.sourceCaseDocumentId] = share;
  }
  return latest;
}

/**
 * What one document's sharing block shows and offers:
 *  - visible:      a block is shown only for a document the server says is shareable, or that already has a share;
 *  - canAuthorize: the server marked it shareable AND it has no share that is still active (a revoked one may be authorized again). Never before the shares loaded;
 *  - view:         the share as the card shows it (shareView), or null when there is none.
 */
export function mortalDocumentSharing(document, share, { sharesLoaded = true } = {}) {
  const shown = share ? shareView(share) : null;
  // While the list is (re)loading nothing can be changed: the status may be out of date, so Revoke and Retry are withdrawn like Authorize.
  const view = shown && { ...shown, canRevoke: sharesLoaded && shown.canRevoke, canRetry: sharesLoaded && shown.canRetry };
  const canAuthorize = sharesLoaded && document?.shareable === true && (!share || share.status === 'revoked');
  return { visible: Boolean(share) || document?.shareable === true, canAuthorize, view };
}

// ---- the share list's own state --------------------------------------------------------------------------------------------------------------
// One reducer, so the rules are testable: the list belongs to ONE request, a response is applied only if it answers the LATEST load (`seq`) of that request, and
// while a load is running (a new Case, or a refresh after an action) the list is not "loaded", so nothing can be authorized, revoked or retried from old data.
export const initialSharesState = Object.freeze({ requestId: null, seq: 0, shares: {}, loaded: false, loading: false, error: null });

export function sharesReducer(state, action) {
  switch (action.type) {
    case 'start': // a load begins: a different request drops everything it had; the same request (a refresh) keeps the old list for display only
      return state.requestId === action.requestId
        ? { ...state, seq: action.seq, loaded: false, loading: true, error: null }
        : { requestId: action.requestId, seq: action.seq, shares: {}, loaded: false, loading: true, error: null };
    case 'invalidate': // an action finished: the list is out of date from this moment, before the new load has even started. The new `seq` makes every answer to a load that began earlier stale, even one that resolves before the next load starts.
      return state.requestId === action.requestId ? { ...state, seq: action.seq, loaded: false, loading: true } : state;
    case 'loaded':
      return action.seq === state.seq && action.requestId === state.requestId ? { ...state, shares: latestSharesByCaseDocument(action.list), loaded: true, loading: false, error: null } : state;
    case 'failed':
      return action.seq === state.seq && action.requestId === state.requestId ? { ...state, loaded: false, loading: false, error: action.error } : state;
    default:
      return state;
  }
}

/** What the page may see for `requestId`: never the shares, loaded flag or error of another request, whatever the state still holds. */
export function visibleShares(state, requestId) {
  if (requestId == null) return { shares: {}, loaded: false, loading: false, error: null };
  if (state.requestId !== requestId) return { shares: {}, loaded: false, loading: true, error: null };
  return { shares: state.shares, loaded: state.loaded, loading: state.loading, error: state.error };
}

// 404 and 409 mean the Case, document or share is no longer what the page showed: not retried, the page is refreshed.
export const isStale = (err) => err?.status === 404 || err?.status === 409;

/** The share's texts. `name` is the document's name. */
export const shareTexts = {
  authorize: (name) => ({
    success: (r) => (r?.alreadyAuthorized ? `"${name}" was already authorized for sharing.` : `"${name}" is authorized. It will be attached to the Deal shortly.`),
    failure: `"${name}" could not be authorized.`,
  }),
  retry: (name, share) => ({
    success: () => (share?.status === 'revoke_failed' ? `Removal of "${name}" from the Deal will be tried again.` : `Sharing of "${name}" will be tried again.`),
    failure: `"${name}" could not be retried.`,
  }),
  revoke: (name) => ({
    success: (r) => (r?.alreadyRevoked ? `Sharing of "${name}" was already revoked.` : `Sharing of "${name}" is revoked. The attachment will be removed from the Deal shortly; the original stays in HumanCare.`),
    failure: `Sharing of "${name}" could not be revoked.`,
  }),
};

/**
 * Runs ONE share action and says what happened: { ok, stale, message, notice }. `refresh` reloads the Case and the shares; it runs after a success and after a stale
 * (404/409) answer, never after another failure. The server decides everything (a worker does the Bitrix call later), so a success says only that the request was recorded.
 */
export async function performShareAction({ action, texts, refresh }) {
  try {
    const result = await action();
    refresh();
    return { ok: true, stale: false, message: null, notice: { tone: 'success', text: texts.success(result) } };
  } catch (err) {
    const message = err?.message || 'Please try again.';
    if (isStale(err)) {
      refresh();
      return { ok: false, stale: true, message, notice: { tone: 'warning', text: `${texts.failure} ${message} The page has been refreshed with the current state.` } };
    }
    return { ok: false, stale: false, message, notice: { tone: 'error', text: `${texts.failure} ${message}` } };
  }
}
