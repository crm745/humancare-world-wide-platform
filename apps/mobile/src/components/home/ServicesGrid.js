import { Platform, Pressable, View, useWindowDimensions } from 'react-native';
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import { LayoutGrid } from 'lucide-react-native';
import { useApp } from '../../state/AppContext';
import { Text } from '../ui';
import { ServiceIcon } from './ServiceIcon';
import { gridFor } from '../../lib/homeLayout';
import { TYPE } from '../../theme/typography';

const NAVY = '#0D2340'; // the names and the icons (black, as the service icons everywhere else)
const TILE = 58;
const TILE_RADIUS = 18;
const ICON = 25;
const LABEL_GAP = 9; // tile to name
const PRESSED_SCALE = 0.96;
const PRESS_MS = 100;
// A white tile with a thin line and a soft navy shadow (0 4 10, 7%); Android draws a small elevation instead.
const TILE_STYLE = {
  width: TILE, height: TILE, borderRadius: TILE_RADIUS, borderWidth: 1, borderColor: '#E1E6F0', alignItems: 'center', justifyContent: 'center',
  ...Platform.select({
    android: { elevation: 2, shadowColor: NAVY },
    default: { shadowColor: NAVY, shadowOpacity: 0.07, shadowRadius: 10, shadowOffset: { width: 0, height: 4 } },
  }),
};
const TILE_BG = '#FFFFFF';
const TILE_BG_PRESSED = '#F5F6FB';
// A word wider than its cell (only with a very large system font) breaks inside the cell instead of running into the next one.
// Phones do this by themselves; the web build is told to (as components/request/DetailsParts.js WRAP).
const BREAK_LONG_WORDS = Platform.OS === 'web' ? { overflowWrap: 'anywhere', wordBreak: 'break-word' } : null;

// "Our Services" title, the eight services of HOME_SERVICES (data/mock.js) and a "More" tile as the ninth, which opens
// All Services, in ALWAYS three columns (lib/homeLayout.js). No card around the section: each service is its own white tile.
// A name wraps onto as many lines as it needs and is never cut off; every name reserves two lines, so the rows line up, and
// a row with a longer name grows downwards with its tiles still on top. Rows follow the reading direction (Arabic mirrors them).
// A tile marked `placeholder` is only drawn: it has no press, no button role and no pressed state, so it neither looks nor
// acts like something that is broken.
export function ServicesGrid({ services, onPressService, onViewAll }) {
  const { t, lang } = useApp();
  const { width, fontScale } = useWindowDimensions();
  const { columns, gap, rowGap, bleed, labelSize, lineHeight } = gridFor(width, lang);
  // The ninth cell is "More": it opens All Services.
  const items = [...services, { key: '__more', more: true }];
  const rows = [];
  for (let i = 0; i < items.length; i += columns) rows.push(items.slice(i, i + columns));
  const label = { fontSize: labelSize, lineHeight, minHeight: 2 * lineHeight * (fontScale || 1), color: NAVY, textAlign: 'center', alignSelf: 'stretch', ...BREAK_LONG_WORDS };
  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <Text accessibilityRole="header" style={{ ...TYPE.sectionTitle, color: NAVY }}>{t('ourServices')}</Text>
      </View>
      <View style={{ gap: rowGap, marginHorizontal: -bleed }}>
        {rows.map((row, r) => (
          <View key={r} style={{ flexDirection: 'row', alignItems: 'flex-start', gap }}>
            {row.map((s) => (
              <ServiceCell
                key={s.key}
                name={s.more ? t('home_more') : t(s.title)}
                icon={s.more
                  ? <LayoutGrid size={ICON} color={NAVY} strokeWidth={1.8} />
                  : <ServiceIcon serviceKey={s.key} size={ICON} color={NAVY} fill={NAVY} fillOpacity={0.12} />}
                labelStyle={label}
                placeholder={s.placeholder}
                onPress={() => (s.more ? onViewAll() : onPressService(s))}
              />
            ))}
            {row.length < columns && Array.from({ length: columns - row.length }, (_, k) => <View key={`pad${k}`} style={{ flex: 1, minWidth: 0 }} />)}
          </View>
        ))}
      </View>
    </View>
  );
}

// One cell: the tile and the name are ONE button (the whole cell is the touch target, at least 48 tall and wide), read as the
// service name. Pressed: the tile goes a light blue-grey and shrinks to 0.96; with Reduce Motion only the colour changes, at once.
// The shrink runs on the UI thread (reanimated) and is written from the press events, so a touch re-renders nothing but this cell.
function ServiceCell({ name, icon, labelStyle, placeholder, onPress }) {
  const reduceMotion = useReducedMotion();
  const scale = useSharedValue(1);
  const shrink = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const press = (isPressed) => {
    if (reduceMotion) { scale.set(1); return; }
    scale.set(withTiming(isPressed ? PRESSED_SCALE : 1, { duration: PRESS_MS }));
  };
  const cell = { flex: 1, minWidth: 48, minHeight: 48, alignItems: 'center', gap: LABEL_GAP };
  const content = (pressed) => (
    <>
      <Animated.View style={[TILE_STYLE, { backgroundColor: pressed ? TILE_BG_PRESSED : TILE_BG }, shrink]}>{icon}</Animated.View>
      <Text className="font-inter-semibold" style={labelStyle}>{name}</Text>
    </>
  );
  if (placeholder) return <View accessible accessibilityLabel={name} style={cell}>{content(false)}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={name}
      onPress={onPress}
      onPressIn={() => press(true)}
      onPressOut={() => press(false)}
      style={cell}
    >
      {({ pressed }) => content(pressed)}
    </Pressable>
  );
}
