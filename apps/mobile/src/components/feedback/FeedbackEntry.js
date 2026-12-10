import { Text, View } from 'react-native';
import { router } from 'expo-router';
import { Check, Star } from 'lucide-react-native';
import { useApp } from '../../state/AppContext';
import { PressBox } from '../PressBox';
import { COLORS } from '../../theme/colors';
import { FONT } from '../request/DetailsParts';
import { useFeedback } from './useFeedback';

const BLUE = COLORS.primary;
const TEAL = '#0B6564';

// The way into feedback for ONE completed request (the caller decides that: lib/feedback.js showFeedbackEntry). Before feedback exists it says
// "Rate your experience" with a star; after, "Feedback submitted" with a check, and opens the thank-you view. Both open app/request-feedback.js,
// which picks the view itself. Nothing is drawn until the saved state is known, so it never flips from one to the other.
//   variant 'row'     the bottom row of a completed card on My Requests: a small text button, 44 tall
//   variant 'button'  under the Completed banner on Request Details: a 48 tall outlined button
export function FeedbackEntry({ requestId, reference, variant = 'row' }) {
  const { t } = useApp();
  const { loaded, feedback } = useFeedback(requestId);
  if (!loaded) return null;
  const done = Boolean(feedback);
  const label = done ? t('fb_entry_submitted') : t('fb_entry_rate');
  const a11y = done ? t('fb_entry_submitted_a11y', { ref: reference }) : t('fb_entry_rate_a11y', { ref: reference });
  const open = () => router.push({ pathname: '/request-feedback', params: { id: requestId } });
  const color = done ? TEAL : BLUE;
  const icon = done
    ? <Check size={variant === 'row' ? 16 : 18} color={TEAL} strokeWidth={2.6} />
    : <Star size={variant === 'row' ? 16 : 18} color={BLUE} fill={BLUE} strokeWidth={1.8} />;

  if (variant === 'button') {
    return (
      <PressBox
        testID="feedback-entry" accessibilityRole="button" accessibilityLabel={a11y} onPress={open}
        style={({ pressed }) => ({
          minHeight: 48, borderRadius: 14, borderWidth: 1.5, borderColor: done ? '#BFE5E2' : BLUE, backgroundColor: done ? '#E0F5F4' : '#FFFFFF',
          flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 10, paddingHorizontal: 16, opacity: pressed ? 0.85 : 1,
        })}
      >
        {icon}
        <Text style={{ flexShrink: 1, fontFamily: FONT[800], fontSize: 14.5, lineHeight: 20, color, textAlign: 'center' }}>{label}</Text>
      </PressBox>
    );
  }
  return (
    <PressBox
      testID="feedback-entry" accessibilityRole="button" accessibilityLabel={a11y} onPress={open}
      style={({ pressed }) => ({ minHeight: 44, alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 8, opacity: pressed ? 0.7 : 1 })}
    >
      {icon}
      <View style={{ flexShrink: 1 }}><Text style={{ fontFamily: FONT[700], fontSize: 13.5, lineHeight: 18, color }}>{label}</Text></View>
    </PressBox>
  );
}
