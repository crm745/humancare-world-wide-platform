import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, Star } from 'lucide-react-native';
import { useApp } from '../state/AppContext';
import { apiGet } from '../lib/api';
import { formatDate } from '../lib/dateFormat';
import { goBack } from '../lib/nav';
import { detailsView, statusCard } from '../lib/requestDetailsView';
import { useResource } from '../lib/useResource';
import {
  FEEDBACK_MAX_LENGTH, counterText, feedbackMode, limitComment, quoted, ratingLabelKey, ratingLine, starA11yKey, submitFeedback, submitState,
} from '../lib/feedback';
import { Body, SOS_MIN_PAD, Screen } from '../components/layout';
import { LoadFailure } from '../components/LoadFailure';
import { PressBox } from '../components/PressBox';
import { Spinner } from '../components/Spinner';
import { KeyboardBar, KeyboardScroll } from '../components/keyboard';
import { MultilineInput } from '../components/request/MultilineInput';
import { FONT, ScreenHeader, WRAP } from '../components/request/DetailsParts';
import { FeedbackRequestCard } from '../components/feedback/FeedbackRequestCard';
import { StarRating, StarRow, STAR_GOLD } from '../components/feedback/StarRating';
import { useFeedback } from '../components/feedback/useFeedback';
import { useFocusState } from '../components/inputChrome';
import { COLORS } from '../theme/colors';

// Feedback on a completed request (lib/feedback.js): the "Rate Your Experience" form, or, once feedback exists (just sent or sent before),
// the "Thank You for Your Feedback" view, never the form again. Reached from My Requests (a completed card's feedback row) and from Request
// Details (under the Completed banner), only in builds where PATIENT_FEEDBACK_ENABLED is on; otherwise this screen goes straight back.
// The request is loaded the way Request Details loads it (the same cache key), so coming from there shows it at once.
const NAVY = '#0D2340';
const INK = '#17233D';
const MUTED = '#5B6B84';
const BLUE = COLORS.primary;
const PAGE = { backgroundColor: '#F2F6FC' };

// A circle with a soft halo around it, centred (the form's teal check, the thank-you view's gold star).
function HaloIcon({ size, bg, halo, children }) {
  const ring = size + 16;
  return (
    <View style={{ alignSelf: 'center', width: ring, height: ring, borderRadius: ring / 2, backgroundColor: halo, alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: bg, alignItems: 'center', justifyContent: 'center' }}>{children}</View>
    </View>
  );
}

function Intro({ icon, title, text, titleSize, titleLine }) {
  return (
    <View style={{ alignItems: 'center', gap: 6 }}>
      {icon}
      <Text accessibilityRole="header" style={[{ marginTop: 8, fontFamily: FONT[800], fontSize: titleSize, lineHeight: titleLine, color: NAVY, textAlign: 'center' }, WRAP]}>{title}</Text>
      <Text style={[{ fontFamily: FONT[400], fontSize: 14, lineHeight: 20, color: MUTED, textAlign: 'center' }, WRAP]}>{text}</Text>
    </View>
  );
}

// The 52 tall bottom button. `disabled` is pale (COLORS.primaryMuted) and does nothing; `busy` shows the spinner.
function BarButton({ label, onPress, disabled = false, busy = false, testID }) {
  return (
    <PressBox
      testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, busy }}
      onPress={disabled ? undefined : onPress} disabled={disabled}
      style={({ pressed }) => ({ minHeight: 52, borderRadius: 14, backgroundColor: disabled && !busy ? COLORS.primaryMuted : BLUE, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 10, opacity: pressed && !disabled ? 0.88 : busy ? 0.92 : 1 })}
    >
      {busy ? <Spinner size={18} /> : null}
      <Text style={{ flexShrink: 1, fontFamily: FONT[800], fontSize: 16, lineHeight: 22, color: '#FFFFFF', textAlign: 'center' }}>{label}</Text>
    </PressBox>
  );
}

function BarFrame({ children }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={{ backgroundColor: '#FFFFFF', borderTopWidth: 1, borderTopColor: '#E4E9F2', paddingTop: 12, paddingHorizontal: 16, paddingBottom: Math.max(insets.bottom, 12) + 8, gap: 10 }}>
      {children}
    </View>
  );
}

// The comment input is the request form's multiline input (the cursor line stays above the keyboard). Its minimum is exactly three lines of
// 21, so no line is ever cut in half; on a phone it grows with the text, in a browser longer text scrolls inside it (as on the request form).
const INPUT_MIN = 63;

function FeedbackForm({ requestId, card, t, isRTL }) {
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [barHeight, setBarHeight] = useState(0);
  const focus = useFocusState();
  const scrollRef = useRef(null);
  const line = ratingLine(rating, t);
  const button = submitState({ rating, sending });

  // On success the saved feedback reaches useFeedback (lib/feedback.js notifies it), and the screen switches to the thank-you view.
  // On failure the rating and the text stay as they are, with a short error and Retry.
  const send = async () => {
    if (button.disabled) return;
    setSending(true);
    setFailed(false);
    try {
      await submitFeedback(requestId, { rating, comment });
    } catch {
      setFailed(true);
      setSending(false);
      setTimeout(() => { if (scrollRef.current && scrollRef.current.scrollToEnd) scrollRef.current.scrollToEnd({ animated: true }); }, 60);
    }
  };

  return (
    <>
      <KeyboardScroll
        ref={scrollRef} style={{ flex: 1 }} footerHeight={barHeight} showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingTop: 20, paddingHorizontal: 16, paddingBottom: SOS_MIN_PAD, gap: 16 }} // the end of the form scrolls clear of the floating SOS button
      >
        <Intro
          icon={<HaloIcon size={60} bg="#E0F5F4" halo="rgba(224,245,244,0.55)"><Check size={30} color="#0B6564" strokeWidth={2.8} /></HaloIcon>}
          title={t('fb_completed_title')} text={t('fb_completed_text')} titleSize={20} titleLine={26}
        />
        {card}
        <View style={{ backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E4E9F2', borderRadius: 18, padding: 16, alignItems: 'center' }}>
          <Text style={[{ fontFamily: FONT[800], fontSize: 17, lineHeight: 23, color: NAVY, textAlign: 'center' }, WRAP]}>{t('fb_question')}</Text>
          <View style={{ marginTop: 10 }}>
            <StarRating value={rating} onChange={(n) => { setRating(n); setFailed(false); }} groupLabel={t('fb_question')} />
          </View>
          <Text
            testID="feedback-rating-line" accessibilityLiveRegion="polite"
            style={[{ marginTop: 8, fontFamily: line.chosen ? FONT[800] : FONT[500], fontSize: 14, lineHeight: 20, color: line.chosen ? '#8F4C08' : MUTED, textAlign: 'center' }, WRAP]}
          >
            {line.text}
          </Text>
        </View>
        <View style={{ gap: 8 }}>
          <Text style={[{ fontFamily: FONT[800], fontSize: 15, lineHeight: 20, color: NAVY }, WRAP]}>
            {t('fb_comment_label')} <Text style={{ fontFamily: FONT[500], color: MUTED }}>{t('fb_optional')}</Text>
          </Text>
          <View style={{ minHeight: 104, borderRadius: 14, borderWidth: 1.5, borderColor: focus.focused ? BLUE : '#DCE3EE', backgroundColor: '#FFFFFF', paddingVertical: 12, paddingHorizontal: 14 }}>
            <MultilineInput
              testID="feedback-comment" accessibilityLabel={`${t('fb_comment_label')} ${t('fb_optional')}`}
              value={comment} onChangeText={(text) => setComment(limitComment(text))} maxLength={FEEDBACK_MAX_LENGTH} multiline
              placeholder={t('fb_placeholder')} placeholderTextColor="#97A4B8" editable={!sending}
              onFocus={focus.onFocus} onBlur={focus.onBlur}
              style={{ minHeight: INPUT_MIN, fontFamily: FONT[400], fontSize: 14.5, lineHeight: 21, color: INK, textAlignVertical: 'top', textAlign: isRTL ? 'right' : 'left', padding: 0 }}
            />
            <Text
              accessibilityLabel={t('fb_counter_a11y', { count: limitComment(comment).length, max: FEEDBACK_MAX_LENGTH })}
              style={{ marginTop: 4, alignSelf: 'flex-end', fontFamily: FONT[400], fontSize: 12, lineHeight: 16, color: MUTED }}
            >
              {counterText(comment)}
            </Text>
          </View>
        </View>
        {/* A failure: the rating and the text stay, with the error and Retry here at the end of the form (the bottom bar is under the floating SOS button). */}
        {failed ? (
          <View testID="feedback-error" accessibilityRole="alert" accessibilityLiveRegion="assertive" style={{ flexDirection: 'row', alignItems: 'center', gap: 10, borderRadius: 12, backgroundColor: '#FDECEC', paddingVertical: 6, paddingHorizontal: 10 }}>
            <Text style={[{ flex: 1, minWidth: 0, fontFamily: FONT[600], fontSize: 13, lineHeight: 18, color: '#B42318' }, WRAP]}>{t('fb_error')}</Text>
            <PressBox
              testID="feedback-retry" accessibilityRole="button" accessibilityLabel={t('fb_retry')} onPress={send}
              style={({ pressed }) => ({ flexShrink: 0, minHeight: 44, minWidth: 44, justifyContent: 'center', paddingHorizontal: 10, opacity: pressed ? 0.7 : 1 })}
            >
              <Text style={{ fontFamily: FONT[800], fontSize: 13.5, color: '#B42318' }}>{t('fb_retry')}</Text>
            </PressBox>
          </View>
        ) : null}
      </KeyboardScroll>
      <KeyboardBar onLayout={(e) => setBarHeight(Math.round(e.nativeEvent.layout.height))}>
        <BarFrame>
          <BarButton testID="feedback-submit" label={t(button.labelKey)} onPress={send} disabled={button.disabled} busy={button.busy} />
        </BarFrame>
      </KeyboardBar>
    </>
  );
}

function FeedbackThanks({ feedback, card, t, lang }) {
  const [barHeight, setBarHeight] = useState(0);
  const date = feedback.submittedAt ? formatDate(feedback.submittedAt) : '';
  const label = t(ratingLabelKey(feedback.rating));
  return (
    <>
      <Body bottomEdge={barHeight} clearSos>
        <View style={{ paddingTop: 24, paddingHorizontal: 16, gap: 16 }}>
          <Intro
            icon={<HaloIcon size={64} bg="#FFF4E0" halo="rgba(255,244,224,0.6)"><Star size={30} color={STAR_GOLD} fill={STAR_GOLD} strokeWidth={1.6} /></HaloIcon>}
            title={t('fb_thanks_title')} text={t('fb_thanks_text')} titleSize={21} titleLine={27}
          />
          {card}
          <View testID="feedback-saved" style={{ backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E4E9F2', borderRadius: 18, padding: 16, gap: 10 }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', columnGap: 10, rowGap: 2 }}>
              <Text style={{ fontFamily: FONT[800], fontSize: 12.5, lineHeight: 17, letterSpacing: 0.8, textTransform: 'uppercase', color: MUTED }}>{t('fb_your_feedback')}</Text>
              {date ? <Text style={{ fontFamily: FONT[400], fontSize: 13, lineHeight: 18, color: MUTED }}>{date}</Text> : null}
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 4 }}>
              <StarRow value={feedback.rating} size={24} gap={4} label={t(starA11yKey(feedback.rating))} />
              <Text importantForAccessibility="no" accessibilityElementsHidden style={{ fontFamily: FONT[800], fontSize: 15, lineHeight: 20, color: '#8F4C08' }}>{label}</Text>
            </View>
            {feedback.comment ? (
              <Text testID="feedback-saved-comment" style={[{ fontFamily: FONT[400], fontSize: 15, lineHeight: 22, color: INK }, WRAP]}>{quoted(feedback.comment, lang)}</Text>
            ) : null}
          </View>
        </View>
      </Body>
      <View onLayout={(e) => setBarHeight(Math.round(e.nativeEvent.layout.height))}>
        <BarFrame>
          <BarButton testID="feedback-back" label={t('fb_back_to_requests')} onPress={() => router.dismissTo('/my-requests')} />
        </BarFrame>
      </View>
    </>
  );
}

export default function RequestFeedback() {
  const { t, isRTL, lang } = useApp();
  const { id } = useLocalSearchParams();
  const { data, error, reload } = useResource({
    key: `request:${id}`,
    enabled: Boolean(id),
    fetcher: () => apiGet(`/requests/me/${id}`).then(({ request: r }) => r),
  });
  const request = data ?? null;
  const saved = useFeedback(id);
  const mode = feedbackMode({ request, feedbackLoaded: saved.loaded, feedback: saved.feedback });

  // The flag is off (a release build): nothing here is for patients yet.
  useEffect(() => { if (mode === 'off') goBack(); }, [mode]);

  const title = mode === 'thanks' ? t('fb_feedback_title') : t('fb_rate_title');
  const header = <ScreenHeader title={title} backLabel={t('home_back')} isRTL={isRTL} onBack={goBack} />;
  if (mode === 'off') return <Screen style={PAGE} />;

  if (mode === 'loading') {
    return (
      <Screen style={PAGE}>
        {header}
        {!id || (error && !request) ? <LoadFailure titleKey="lf_title_request" error={error} message={t('rd_load_failed')} onRetry={id ? reload : undefined} /> : (
          <View accessible accessibilityRole="progressbar" accessibilityLabel={t('sk_loading_request')} style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Spinner size={26} color={BLUE} trackColor="#E1E7F0" />
          </View>
        )}
      </Screen>
    );
  }

  if (mode === 'unavailable') {
    return (
      <Screen style={PAGE}>
        {header}
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <Text style={[{ fontFamily: FONT[500], fontSize: 14.5, lineHeight: 21, color: MUTED, textAlign: 'center' }, WRAP]}>{t('fb_unavailable')}</Text>
        </View>
      </Screen>
    );
  }

  const head = detailsView(request, t).header;
  const card = <FeedbackRequestCard serviceKey={head.serviceKey} name={head.name} reference={head.reference} completedDate={statusCard(request).date} t={t} />;
  return (
    <Screen style={PAGE}>
      {header}
      {mode === 'thanks'
        ? <FeedbackThanks feedback={saved.feedback} card={card} t={t} lang={lang} />
        : <FeedbackForm requestId={id} card={card} t={t} isRTL={isRTL} />}
    </Screen>
  );
}
