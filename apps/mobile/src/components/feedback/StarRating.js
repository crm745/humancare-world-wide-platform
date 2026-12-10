import { Pressable, View } from 'react-native';
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSequence, withSpring, withTiming } from 'react-native-reanimated';
import { Star } from 'lucide-react-native';
import { useApp } from '../../state/AppContext';
import { RATINGS, starA11yKey } from '../../lib/feedback';

export const STAR_GOLD = '#F2A93B';
export const STAR_EMPTY = '#D5DCE7';
// 40px stars, 10px apart; each star sits in a 48x48 touch target (4px each side), so the targets are 2px apart.
export const STAR_SIZE = 40;
export const STAR_TARGET = 48;
export const STAR_TARGET_GAP = 2;

// One star: filled gold, or an outline. `size` is the drawn star.
export function StarGlyph({ filled, size }) {
  return <Star size={size} color={filled ? STAR_GOLD : STAR_EMPTY} fill={filled ? STAR_GOLD : 'none'} strokeWidth={1.6} />;
}

function RatingStar({ n, filled, checked, onChoose, label }) {
  const reduceMotion = useReducedMotion();
  const scale = useSharedValue(1);
  const anim = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const press = () => {
    // A small bounce on the star that was tapped; none with Reduce Motion.
    if (!reduceMotion) scale.set(withSequence(withTiming(1.22, { duration: 90 }), withSpring(1, { damping: 9, stiffness: 260 })));
    onChoose(n);
  };
  return (
    <Pressable
      accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked }}
      onPress={press} hitSlop={0}
      style={{ width: STAR_TARGET, height: STAR_TARGET, alignItems: 'center', justifyContent: 'center' }}
    >
      <Animated.View style={anim}><StarGlyph filled={filled} size={STAR_SIZE} /></Animated.View>
    </Pressable>
  );
}

// The five stars of the form, a radio group ("1 star, Poor" ... "5 stars, Excellent"). The row follows the app's direction, so in Arabic the
// first star is on the right and the stars fill from the right.
export function StarRating({ value, onChange, groupLabel }) {
  const { t } = useApp();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={groupLabel} style={{ flexDirection: 'row', justifyContent: 'center', gap: STAR_TARGET_GAP }}>
      {RATINGS.map((n) => (
        <RatingStar key={n} n={n} filled={value >= n} checked={value === n} onChoose={onChange} label={t(starA11yKey(n))} />
      ))}
    </View>
  );
}

// The stars of saved feedback (24px, not interactive). One label for the whole row: "4 stars, Very good".
export function StarRow({ value, size = 24, gap = 4, label }) {
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label} style={{ flexDirection: 'row', gap }}>
      {RATINGS.map((n) => <StarGlyph key={n} filled={value >= n} size={size} />)}
    </View>
  );
}
