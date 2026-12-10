import { useEffect, useState } from 'react';
import { getFeedback, onFeedbackChanged } from '../../lib/feedback';

// The saved feedback of one request (lib/feedback.js): { loaded, feedback }. `feedback` is null when there is none. It updates when feedback
// for this request is sent (so My Requests switches to "Feedback submitted" without a reload) and when saved feedback is cleared on sign-out.
export function useFeedback(requestId) {
  const [state, setState] = useState({ id: requestId, loaded: false, feedback: null });
  useEffect(() => {
    let alive = true;
    getFeedback(requestId).then((feedback) => { if (alive) setState({ id: requestId, loaded: true, feedback }); });
    const off = onFeedbackChanged((changedId, record) => {
      if (!alive) return;
      if (changedId === null) setState({ id: requestId, loaded: true, feedback: null });
      else if (String(changedId) === String(requestId)) setState({ id: requestId, loaded: true, feedback: record });
    });
    return () => { alive = false; off(); };
  }, [requestId]);
  // A new request id: not loaded until its own read finishes (the state still holds the previous id's).
  return state.id === requestId ? { loaded: state.loaded, feedback: state.feedback } : { loaded: false, feedback: null };
}
