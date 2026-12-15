import { forwardRef, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Pressable, View } from 'react-native';
import { useNavigation, usePathname } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft, FileText, House, MapPin, User } from 'lucide-react-native';
import { useApp } from '../state/AppContext';
import { emitTabReselect, goBack, onTabReselect, switchTab } from '../lib/nav';
import { Text, cx } from './ui';
import { useFabScrollPad, useSosFabVisible } from './sos/hooks';
import { fabClearance, scrollPadFor } from '../lib/sos';
import { KeyboardScroll, useKeyboardOpen } from './keyboard';
import { COLORS } from '../theme/colors';
import { ConnectionBanner } from './network/ConnectionBanner';
import { useFitScroll } from '../lib/useFitScroll';
import { TYPE } from '../theme/typography';

// Full-height screen with safe-area padding. `bg` is a Tailwind background class.
export function Screen({ children, bg = 'bg-canvas', padded, className = '', style }) {
  const insets = useSafeAreaInsets();
  return (
    <View className={`flex-1 ${bg} ${padded ? 'px-[26px] pb-[26px]' : ''} ${className}`} style={[{ paddingTop: insets.top, paddingBottom: padded ? insets.bottom + 26 : 0 }, style]}>
      {children}
    </View>
  );
}

// Vertically scrolling body with no visible scrollbar (the prototype's .noscroll).
// Bottom padding is set here, not by contentClassName (the style would override any pb-* class):
// room for the tab bar when there is one, the device's safe area, and a gap so the last
// button never sits against the bottom edge or the gesture bar.
const BOTTOM_GAP = 32;
// forwardRef so a parent (e.g. RequestStep, to scroll back to the top offending
// field when validation fails) can call scrollTo on the underlying ScrollView.
// `bottomEdge`: how far the bottom of this scroll area is above the bottom of the screen, when the screen has a fixed bar of its own under it.
// `footerHeight`: the height of a bar that rides on top of the keyboard under this scroll area (see components/keyboard).
// `onTouchStart`: called when a touch begins anywhere on the scroll area, without taking the touch from what is under it (the login screen uses it to close its country list on an outside tap).
// `clearSos`: where the floating SOS button shows, the end of the scroll is at least `sosMinPad` (96) and at least the button's clearance (lib/sos.js), so the last item scrolls fully above it.
export const SOS_MIN_PAD = 96;
export const Body = forwardRef(function Body({ children, className = '', contentClassName = '', withNav, grow = true, bottomEdge = 0, refreshControl, footerHeight = 0, clearSos = false, noScrollWhenFits = false, onTouchStart }, ref) {
  const insets = useSafeAreaInsets();
  const inner = useRef(null);
  const fit = useFitScroll(noScrollWhenFits); // true while a "Couldn't load" view is shown: no scrolling when it fits
  // The bottom padding: the screen's own, or the room the floating SOS button needs where it shows, whichever is more (lib/sos.js).
  const own = (withNav ? 64 : 0) + BOTTOM_GAP + insets.bottom;
  const { paddingBottom: ownPadding, scrollProps } = useFabScrollPad({ ownPad: own, edge: bottomEdge });
  const sosVisible = useSosFabVisible();
  const paddingBottom = clearSos
    ? scrollPadFor({ ownPad: Math.max(ownPadding, SOS_MIN_PAD), visible: sosVisible, clearance: fabClearance({ edge: bottomEdge, insetBottom: insets.bottom }) })
    : ownPadding;
  // Tapping the active tab again scrolls this screen back to the top. The tabs stay mounted, so only the tab in front answers (the others are asleep behind it).
  const navigation = useNavigation();
  useEffect(() => (withNav ? onTabReselect(() => { if (navigation.isFocused()) inner.current?.scrollTo({ y: 0, animated: true }); }) : undefined), [withNav, navigation]);
  return (
    <KeyboardScroll
      ref={(node) => { inner.current = node; if (typeof ref === 'function') ref(node); else if (ref) ref.current = node; }}
      footerHeight={footerHeight}
      className={`flex-1 ${className}`}
      contentContainerClassName={`${grow ? 'flex-grow' : ''} ${contentClassName}`}
      contentContainerStyle={{ paddingBottom }}
      {...scrollProps}
      showsVerticalScrollIndicator={false}
      refreshControl={refreshControl}
      onTouchStart={onTouchStart}
      scrollEnabled={fit.scrollEnabled} onLayout={fit.onLayout} onContentSizeChange={fit.onContentSizeChange}
    >
      {children}
    </KeyboardScroll>
  );
});

// A small round icon button. It is drawn smaller than a finger, so hitSlop widens the touch area to at least 44 px without changing its look;
// `label` is what a screen reader says for it (the icon alone says nothing).
export function IconButton({ children, onPress, className = '', label }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} hitSlop={8} className={cx('h-[34px] w-[34px] items-center justify-center rounded-full bg-soft active:opacity-70', className)}>
      {children}
    </Pressable>
  );
}

export function BackButton({ onPress = goBack, className = '' }) {
  const { t, isRTL } = useApp();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={t('home_back')} hitSlop={4} className={cx('h-9 w-9 items-center justify-center rounded-[10px] bg-soft active:opacity-70', className)}>
      <View style={isRTL ? { transform: [{ scaleX: -1 }] } : null}>
        <ChevronLeft size={22} color="#17233D" strokeWidth={2} />
      </View>
    </Pressable>
  );
}

// The one header bar for every screen that has one (All Services, Tracking, Requests, Documents, ...): white, a
// 44 px soft back button, the title next to it, and an optional right-hand element. Keep every screen on this
// component so the header looks the same everywhere.
// The connection banner (components/network/ConnectionBanner.js) sits directly under it; the request form turns it off (`banner={false}`) and shows it under its step bar instead.
export function TopBar({ title, onBack, right, left, banner = true }) {
  const { t, isRTL } = useApp();
  return (
    <>
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 18, paddingTop: 14, paddingBottom: 12, backgroundColor: '#FFFFFF', borderBottomWidth: 1, borderBottomColor: '#E4E9F2' }}>
      {left || (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('home_back')}
          onPress={onBack || goBack}
          style={{ width: 44, height: 44, borderRadius: 12, backgroundColor: '#EEF3FB', alignItems: 'center', justifyContent: 'center' }}
        >
          <View style={isRTL ? { transform: [{ scaleX: -1 }] } : null}>
            <ChevronLeft size={20} color="#0D2340" strokeWidth={2.4} />
          </View>
        </Pressable>
      )}
      {title ? <Text accessibilityRole="header" style={{ flex: 1, ...TYPE.headerTitle, color: '#0D2340' }}>{title}</Text> : <View style={{ flex: 1 }} />}
      {right}
    </View>
    {banner ? <ConnectionBanner /> : null}
    </>
  );
}

const TABS = [
  { id: '/home', key: 'nav_home', Icon: House },
  { id: '/active-tracking', key: 'nav_tracking', Icon: MapPin },
  { id: '/my-requests', key: 'nav_requests', Icon: FileText },
  { id: '/profile', key: 'nav_profile', Icon: User },
];

// Scrolls a ScrollView back to the top when the tab you are on is tapped again.
// The tabs stay mounted, so every one of them is listening: only the tab in front answers.
export function useScrollToTopOnTabTap(ref) {
  const navigation = useNavigation();
  useEffect(() => onTabReselect(() => { if (navigation.isFocused()) ref.current?.scrollTo({ y: 0, animated: true }); }), [ref, navigation]);
}

function Tab({ on, label, Icon, reduceMotion, onPress }) {
  // The pill fades in over about 150 ms (no fade when Reduce Motion is on).
  const [fade] = useState(() => new Animated.Value(on ? 1 : 0));
  useEffect(() => {
    if (reduceMotion) fade.setValue(on ? 1 : 0);
    else Animated.timing(fade, { toValue: on ? 1 : 0, duration: 150, useNativeDriver: true }).start();
  }, [on, reduceMotion, fade]);
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={label}
      aria-selected={on}
      onPress={onPress}
      style={{ flex: 1, minHeight: 48, alignItems: 'center', justifyContent: 'center' }}
    >
      <View style={{ width: 56, height: 32, alignItems: 'center', justifyContent: 'center' }}>
        <Animated.View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: 16, backgroundColor: COLORS.primarySoft, opacity: fade }} />
        <View style={{ zIndex: 1 }}>
          <Icon size={22} color={on ? COLORS.primary : '#6B7A90'} strokeWidth={2} />
        </View>
      </View>
      <Text numberOfLines={1} maxFontSizeMultiplier={1.2} style={{ marginTop: 4, ...(on ? TYPE.navLabelActive : TYPE.navLabel), color: on ? '#0D2340' : '#6B7A90' }}>{label}</Text>
    </Pressable>
  );
}

// Bottom tab bar: Home, Tracking, Requests, Profile. Corporates see "Cases" (corporate
// dashboard) in place of "Requests" and have no Tracking tab (the request list API is for patients). The white bar is full width; the tabs sit centred in
// at most 560. Tapping another tab SWITCHES to it (the tab screens stay mounted: app/(tabs)/_layout.js); tapping the tab you are on scrolls it to the top, and the bar hides while the keyboard is up. (The Android back button is
// handled once for the whole app: components/SystemBack.js.)
export function BottomNav() {
  const { t, isCorporate } = useApp();
  const pathname = usePathname();
  const insets = useSafeAreaInsets();
  const [reduceMotion, setReduceMotion] = useState(false);
  const keyboard = useKeyboardOpen();

  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled().then(setReduceMotion).catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion);
    return () => sub.remove();
  }, []);

  if (keyboard) return null;
  return (
    <View style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 64 + insets.bottom, paddingBottom: insets.bottom, backgroundColor: '#FFFFFF', borderTopWidth: 1, borderTopColor: '#E4E9F2' }}>
      <View accessibilityRole="tablist" style={{ flex: 1, flexDirection: 'row', width: '100%', maxWidth: 560, alignSelf: 'center' }}>
        {TABS.filter(({ id }) => !(isCorporate && id === '/active-tracking')).map(({ id, key, Icon }) => {
          const corporateCases = id === '/my-requests' && isCorporate;
          const target = corporateCases ? '/corporate-dashboard' : id;
          const on = pathname === target;
          return (
            <Tab
              key={id}
              on={on}
              Icon={Icon}
              label={corporateCases ? t('nav_cases') : t(key)}
              reduceMotion={reduceMotion}
              onPress={() => (on ? emitTabReselect() : switchTab(target))}
            />
          );
        })}
      </View>
    </View>
  );
}
