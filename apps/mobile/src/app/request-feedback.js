import { Redirect, useLocalSearchParams } from 'expo-router';
import { legacyFeedbackTarget } from '../lib/legacyFeedback';

// The old feedback screen's address. The in-app star rating and comment were replaced by the Google Review invitation, which sits on
// Request Details: an old link to /request-feedback?id=<request> opens that request's Request Details (without a usable id, My Requests).
export default function RequestFeedbackRedirect() {
  const { id } = useLocalSearchParams();
  return <Redirect href={legacyFeedbackTarget(id)} />;
}
