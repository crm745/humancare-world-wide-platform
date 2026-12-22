import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Modal, PanResponder, Platform, Pressable, View, findNodeHandle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowUpRight, Check, SquarePen, X } from 'lucide-react-native';
import { ServiceIcon } from '../home/ServiceIcon';
import { PressBox } from '../PressBox';
import { Text } from '../ui';
import { MODAL_EDGE_PROPS } from '../keyboard';
import { useReduceMotion } from '../skeleton/hooks';
import { FONT, WRAP } from '../request/DetailsParts';
import { COLORS } from '../../theme/colors';
import { shouldDismissSheet, sheetOffset } from '../../lib/sheetDrag';

// The Google Review bottom sheet (the approved "google-review-final-flow" design, frame 1): it opens by itself, once, over Tracking Details or
// Request Details of a completed request with an approved review page (lib/googleReview.js, components/review/GoogleReviewInvite.js).
// From the top: the drag handle, "How was your experience?" with the X, the request (service icon and name, "REQ-1001 · 10 Dec 2026", Completed),
// "Thank you for choosing HumanCare!", one sentence, "Write a Google Review" and "Maybe Later". No stars, no comment, nothing to submit here.
// Maybe Later, the X, a swipe down, the dimmed area and Android Back all close it the same way (onDismiss). With Reduce Motion it fades in
// instead of sliding. The SOS button stays under the dimmed layer while it is open (the sheet is a Modal above everything).
const NAVY = '#0D2340';
const MUTED = '#5B6B84';
export const SHEET = Object.freeze({
  dim: `${NAVY}80`, // the dimmed layer: the app's navy (#0D2340) at 50%
  radius: 24, padX: 20, padTop: 10, gap: 14,
  handle: { width: 40, height: 5, radius: 3, color: '#D5DCE7' },
  close: { size: 40, bg: '#EEF3FB', icon: MUTED },
  card: { bg: '#F8FAFD', border: '#E4E9F2', radius: 16, pad: 13, tile: 42, tileRadius: 12, tileBg: COLORS.primarySoft },
  badge: { height: 26, bg: '#E0F5F4', fg: '#0B6564' },
  button: { height: 52, radius: 14 },
  later: { height: 48 },
});

// The sheet's content, without the Modal (so it can be rendered on its own). `head`: { serviceKey, name, reference, date } of the request.
export function GoogleReviewSheetBody({ t, isRTL, head, onWrite, onDismiss, headingRef, panHandlers, translateY, bottomInset = 0 }) {
  const sub = [head.reference, head.date].filter(Boolean).join(' · ');
  return (
    <Animated.View
      testID="google-review-sheet" accessibilityViewIsModal {...(panHandlers || {})}
      style={{
        transform: translateY ? [{ translateY }] : undefined, alignSelf: 'center', width: '100%', maxWidth: 560, backgroundColor: '#FFFFFF',
        borderTopLeftRadius: SHEET.radius, borderTopRightRadius: SHEET.radius, paddingHorizontal: SHEET.padX, paddingTop: SHEET.padTop,
        paddingBottom: Math.max(bottomInset, 12) + 8, gap: SHEET.gap, direction: isRTL ? 'rtl' : 'ltr',
      }}
    >
      <View accessible={false} importantForAccessibility="no-hide-descendants" style={{ alignSelf: 'center', width: SHEET.handle.width, height: SHEET.handle.height, borderRadius: SHEET.handle.radius, backgroundColor: SHEET.handle.color }} />
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <Text ref={headingRef} accessibilityRole="header" testID="google-review-sheet-title" style={[{ flex: 1, minWidth: 0, fontFamily: FONT[800], fontSize: 20, lineHeight: 26, color: NAVY }, WRAP]}>{t('gr_sheet_title')}</Text>
        <PressBox
          testID="google-review-sheet-close" accessibilityRole="button" accessibilityLabel={t('country_picker_close')} onPress={onDismiss} hitSlop={4}
          style={({ pressed }) => ({ width: SHEET.close.size, height: SHEET.close.size, borderRadius: SHEET.close.size / 2, backgroundColor: SHEET.close.bg, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.75 : 1 })}
        >
          <X size={20} color={SHEET.close.icon} strokeWidth={2.4} />
        </PressBox>
      </View>
      {/* The request: the badge moves under the name when the row is too narrow (flexWrap), never over it. */}
      <View testID="google-review-sheet-request" style={{ backgroundColor: SHEET.card.bg, borderWidth: 1, borderColor: SHEET.card.border, borderRadius: SHEET.card.radius, padding: SHEET.card.pad, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 8 }}>
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 170, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View accessible={false} importantForAccessibility="no-hide-descendants" style={{ width: SHEET.card.tile, height: SHEET.card.tile, borderRadius: SHEET.card.tileRadius, backgroundColor: SHEET.card.tileBg, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <ServiceIcon serviceKey={head.serviceKey} size={21} color={COLORS.primary} fill={COLORS.primary} fillOpacity={0.12} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[{ fontFamily: FONT[800], fontSize: 15, lineHeight: 20, color: NAVY }, WRAP]}>{head.name}</Text>
            {sub ? <Text style={[{ fontFamily: FONT[400], fontSize: 12.5, lineHeight: 17, color: MUTED }, WRAP]}>{sub}</Text> : null}
          </View>
        </View>
        <View testID="google-review-sheet-badge" style={{ height: SHEET.badge.height, borderRadius: SHEET.badge.height / 2, paddingHorizontal: 10, backgroundColor: SHEET.badge.bg, flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          <Check size={13} color={SHEET.badge.fg} strokeWidth={3} />
          <Text style={{ fontFamily: FONT[800], fontSize: 12, lineHeight: 16, color: SHEET.badge.fg }}>{t('status_completed')}</Text>
        </View>
      </View>
      <View style={{ gap: 6 }}>
        <Text style={[{ fontFamily: FONT[800], fontSize: 15.5, lineHeight: 22, color: NAVY }, WRAP]}>{t('gr_sheet_thanks')}</Text>
        <Text style={[{ fontFamily: FONT[400], fontSize: 14.5, lineHeight: 22, color: MUTED }, WRAP]}>{t('gr_sheet_text')}</Text>
      </View>
      <View>
        <PressBox
          testID="google-review-sheet-write" accessibilityRole="button" accessibilityLabel={t('gr_write')} accessibilityHint={t('gr_opens_google')} onPress={onWrite}
          style={({ pressed }) => ({ minHeight: SHEET.button.height, borderRadius: SHEET.button.radius, backgroundColor: pressed ? COLORS.primaryPressed : COLORS.primary, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 16 })}
        >
          <SquarePen size={18} color="#FFFFFF" strokeWidth={2.2} />
          <Text style={[{ flexShrink: 1, fontFamily: FONT[800], fontSize: 15.5, lineHeight: 21, color: '#FFFFFF', textAlign: 'center' }, WRAP]}>{t('gr_write')}</Text>
          <View testID="google-review-sheet-arrow" style={isRTL ? { transform: [{ scaleX: -1 }] } : null}><ArrowUpRight size={16} color="#FFFFFF" strokeWidth={2.4} /></View>
        </PressBox>
        <PressBox
          testID="google-review-sheet-later" accessibilityRole="button" accessibilityLabel={t('gr_later')} onPress={onDismiss}
          style={({ pressed }) => ({ minHeight: SHEET.later.height, marginTop: 4, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.6 : 1 })}
        >
          <Text style={{ fontFamily: FONT[800], fontSize: 15, color: MUTED }}>{t('gr_later')}</Text>
        </PressBox>
      </View>
    </Animated.View>
  );
}

export function GoogleReviewSheet({ visible, t, isRTL, head, onWrite, onDismiss }) {
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const headingRef = useRef(null);
  const native = Platform.OS !== 'web';
  // Entrance: slides up from below (no slide with Reduce Motion: the Modal only fades). Drag: follows the finger down only.
  const [enter] = useState(() => new Animated.Value(0));
  const [drag] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!visible) return undefined;
    drag.setValue(0);
    if (reduceMotion) { enter.setValue(0); return undefined; }
    enter.setValue(480);
    const run = Animated.timing(enter, { toValue: 0, duration: 260, useNativeDriver: native });
    run.start();
    return () => run.stop();
  }, [visible, reduceMotion, enter, drag, native]);
  // The screen reader starts on the heading.
  useEffect(() => {
    if (!visible) return undefined;
    const timer = setTimeout(() => {
      try { const node = headingRef.current && findNodeHandle(headingRef.current); if (node) AccessibilityInfo.setAccessibilityFocus(node); } catch { /* not supported here */ }
    }, 350);
    return () => clearTimeout(timer);
  }, [visible]);
  const [pan] = useState(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_e, g) => g.dy > 6 && Math.abs(g.dy) > Math.abs(g.dx),
    onPanResponderMove: (_e, g) => drag.setValue(sheetOffset(g.dy)),
    onPanResponderRelease: (_e, g) => {
      if (shouldDismissSheet({ dy: g.dy, vy: g.vy })) onDismiss(); // as DraftSheet: the first handler is enough, it only closes and saves for this request
      else Animated.spring(drag, { toValue: 0, useNativeDriver: false }).start();
    },
    onPanResponderTerminate: () => Animated.spring(drag, { toValue: 0, useNativeDriver: false }).start(),
  }));
  if (!head) return null;
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onDismiss} statusBarTranslucent {...MODAL_EDGE_PROPS}>
      <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: SHEET.dim }}>
        {/* The dimmed area closes the sheet by touch; a screen reader has the X and Maybe Later, so this is not a third button. */}
        <Pressable testID="google-review-sheet-backdrop" accessible={false} importantForAccessibility="no" onPress={onDismiss} style={{ flex: 1 }} />
        <GoogleReviewSheetBody
          t={t} isRTL={isRTL} head={head} onWrite={onWrite} onDismiss={onDismiss} headingRef={headingRef}
          panHandlers={pan.panHandlers} translateY={Animated.add(enter, drag)} bottomInset={insets.bottom}
        />
      </View>
    </Modal>
  );
}
