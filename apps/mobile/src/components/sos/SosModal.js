import { useEffect, useState } from 'react';
import { Animated, Easing, Modal, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Headset, MessageCircle, Phone } from 'lucide-react-native';
import { useApp } from '../../state/AppContext';
import { SOS_HELPLINES } from '../../data/mock';
import { emergencyUrl, whatsappUrl } from '../../lib/sos';
import { useOpenLink } from '../../lib/useOpenLink';
import { holdSosOpen } from '../../lib/sosOpen';
import { useReduceMotion } from '../skeleton/hooks';
import { Text } from '../ui';
import { PressBox } from '../PressBox';
import { HelplineFlag } from './HelplineFlag';

const RED = '#C53030';
const GREEN = '#187A3F';
// A product name: the same in every language.
const WHATSAPP = 'WhatsApp';
const NAVY = '#0D2340';
const MUTED = '#5B6B84';
// The largest text size the narrow parts of a row follow: past this a phone number would no longer fit on one line.
const ROW_MAX_FONT_SCALE = 1.5;
// A phone number reads left to right in every language (the Unicode "left-to-right isolate").
const ltr = (text) => `⁦${text}⁩`;

// WhatsApp's mark (a handset inside a speech bubble), drawn from the app's own icon library, which has no brand logos.
function WhatsAppIcon() {
  return (
    <View style={{ width: 18, height: 18, alignItems: 'center', justifyContent: 'center' }}>
      <MessageCircle size={18} color="#FFFFFF" strokeWidth={2.1} />
      <View style={{ position: 'absolute' }}><Phone size={8} color="#FFFFFF" fill="#FFFFFF" strokeWidth={1.5} /></View>
    </View>
  );
}

function ActionButton({ color, label, a11yLabel, onPress, children }) {
  return (
    <PressBox
      accessibilityRole="button" accessibilityLabel={a11yLabel} onPress={onPress}
      style={({ pressed }) => ({ minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center', gap: 3, opacity: pressed ? 0.8 : 1 })}
    >
      <View style={{ width: 38, height: 38, borderRadius: 19, backgroundColor: color, alignItems: 'center', justifyContent: 'center' }}>{children}</View>
      <Text maxFontSizeMultiplier={ROW_MAX_FONT_SCALE} className="font-inter-bold" style={{ fontSize: 11, lineHeight: 14, color }}>{label}</Text>
    </PressBox>
  );
}

// The app's one SOS dialog: the 24/7 helplines, each with Call and WhatsApp. The red banner on Home and the floating SOS
// button both open it, so both start exactly the same emergency flow. It needs no login and no data.
export function SosModal({ visible, onClose }) {
  const { t, isRTL } = useApp();
  const open = useOpenLink();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const [progress] = useState(() => new Animated.Value(0));
  // Tells other dialogs (the Google Review sheet) that SOS is on screen, so they wait (lib/sosOpen.js). Nothing about SOS changes.
  useEffect(() => (visible ? holdSosOpen() : undefined), [visible]);

  useEffect(() => {
    if (!visible || reduceMotion) return undefined;
    progress.setValue(0);
    const run = Animated.timing(progress, { toValue: 1, duration: 200, easing: Easing.out(Easing.quad), useNativeDriver: Platform.OS !== 'web' });
    run.start();
    return () => run.stop();
  }, [visible, reduceMotion, progress]);

  // The link is handed over inside the tap; the dialog closes afterwards. If the phone cannot open it, it closes too, so
  // that the message (drawn by the app, under any dialog) can be read, with the number to dial by hand.
  const act = (url, line) => open(url, t('sos_open_failed', { number: ltr(line.display) })).then(onClose);

  const fade = reduceMotion ? 1 : progress;
  const scale = reduceMotion ? 1 : progress.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] });

  return (
    <Modal visible={visible} transparent animationType="none" onRequestClose={onClose} statusBarTranslucent aria-label={t('sos_help_title')}>
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16, paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12, direction: isRTL ? 'rtl' : 'ltr' }}>
        {/* The backdrop is beside the dialog, not around it: a screen reader never meets the dialog inside a button. */}
        <Animated.View style={[StyleSheet.absoluteFill, { opacity: fade }]}>
          {/* the design's navy at 55%: the `navy` colour of the theme */}
          <View className="bg-navy/55" style={StyleSheet.absoluteFill} />
          <Pressable testID="sos-backdrop" accessible={false} importantForAccessibility="no" focusable={false} tabIndex={-1} onPress={onClose} style={StyleSheet.absoluteFill} />
        </Animated.View>
        <Animated.View
          accessibilityViewIsModal
          accessibilityLabel={Platform.OS === 'web' ? undefined : t('sos_help_title')}
          role={Platform.OS === 'web' ? undefined : 'dialog'}
          style={{ width: '100%', maxWidth: 340, maxHeight: '100%', flexShrink: 1, backgroundColor: '#FFFFFF', borderRadius: 20, opacity: fade, transform: [{ scale }], shadowColor: NAVY, shadowOpacity: 0.18, shadowRadius: 24, shadowOffset: { width: 0, height: 10 }, elevation: 10 }}
        >
          {/* The header and the helplines scroll on a short screen; Cancel stays below them, always in reach. */}
          <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ paddingTop: 16, paddingHorizontal: 14, gap: 6 }} bounces={false}>
            <View style={{ alignItems: 'center', gap: 4 }}>
              <View style={{ width: 40, height: 40, borderRadius: 20, marginBottom: 2, backgroundColor: '#FDECEC', alignItems: 'center', justifyContent: 'center' }}>
                <Headset size={20} color={RED} strokeWidth={2.1} />
              </View>
              <Text accessibilityRole="header" className="font-inter-black text-center" style={{ fontSize: 17, lineHeight: 22, color: NAVY }}>{t('sos_help_title')}</Text>
              <Text className="text-center" style={{ fontSize: 12.5, lineHeight: 17, color: MUTED }}>{t('sos_help_sub')}</Text>
            </View>

            <View>
              {SOS_HELPLINES.map((line, index) => {
                const country = t(line.label);
                const values = { country, number: line.display };
                return (
                  // On a narrow screen, or with large text, the two buttons move under the number instead of squeezing it.
                  <View key={line.iso} style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', columnGap: 8, rowGap: 6, paddingVertical: 8, borderTopWidth: index ? 1 : 0, borderTopColor: '#EEF1F6' }}>
                    <View style={{ flexGrow: 1, maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <HelplineFlag iso={line.iso} />
                      <View style={{ flexShrink: 1, alignItems: 'flex-start' }}>
                        <Text maxFontSizeMultiplier={ROW_MAX_FONT_SCALE} className="font-inter-bold" style={{ fontSize: 12, lineHeight: 15, color: MUTED }}>{country}</Text>
                        <Text maxFontSizeMultiplier={ROW_MAX_FONT_SCALE} numberOfLines={1} adjustsFontSizeToFit className="font-inter-black" style={{ fontSize: 15, lineHeight: 20, color: NAVY, writingDirection: 'ltr' }}>{ltr(line.display)}</Text>
                      </View>
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                      <ActionButton color={RED} label={t('sub_call_btn')} a11yLabel={t('sos_call_a11y', values)} onPress={() => act(emergencyUrl(line.tel), line)}>
                        <Phone size={20} color="#FFFFFF" strokeWidth={2.1} />
                      </ActionButton>
                      <ActionButton color={GREEN} label={WHATSAPP} a11yLabel={t('sos_whatsapp_a11y', values)} onPress={() => act(whatsappUrl(line.whatsapp), line)}>
                        <WhatsAppIcon />
                      </ActionButton>
                    </View>
                  </View>
                );
              })}
            </View>

          </ScrollView>
          <View style={{ paddingHorizontal: 14, paddingTop: 6, paddingBottom: 12 }}>
            <PressBox
              accessibilityRole="button" onPress={onClose} hitSlop={4}
              style={({ pressed }) => ({ minHeight: 40, borderRadius: 12, backgroundColor: '#F2F6FC', alignItems: 'center', justifyContent: 'center', paddingVertical: 8, opacity: pressed ? 0.8 : 1 })}
            >
              <Text className="font-inter-black" style={{ fontSize: 14, color: MUTED }}>{t('sos_modal_cancel')}</Text>
            </PressBox>
          </View>
        </Animated.View>
      </View>
    </Modal>
  );
}
