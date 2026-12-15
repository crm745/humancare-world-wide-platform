import { View } from 'react-native';
import { Accessibility, Bed, Check } from 'lucide-react-native';
import { useApp } from '../../state/AppContext';
import { AIRLINE_MODES } from '../../data/mock';
import { Text } from '../ui';
import { PressBox } from '../PressBox';
import { COLORS } from '../../theme/colors';

// Commercial Airlines, "Travel type": one card per way of flying, instead of two pills. The value is the same as the pills gave
// (draft.airlineMode, 'stretcher' or 'wheelchair'); only one card is chosen at a time. The cards are a radio group and each card
// is one radio: it reads its title, its description and its "Best if" line, and whether it is chosen.
export const TRAVEL_TYPE_ICONS = { stretcher: Bed, wheelchair: Accessibility };

const NAVY = '#0D2340';
const SLATE = '#5B6B84';
const BORDER = '#E4E9F2';
const SELECTED_BG = '#F3F4FB';
const PRESSED_BG = '#F7F8FC';
const TAG = { bg: '#E0F5F4', text: '#0B6564' };
const BADGE = 20;
const BADGE_INSET = 10;
// The side the badge is on keeps this much free, so a long title or description never runs under the badge.
export const BADGE_ROOM = BADGE + BADGE_INSET - 14 + 6;

export const travelCardLabel = (title, desc, best) => `${title}. ${desc} ${best}`;

// The badge is top right, top left in a right-to-left language (the app mirrors with a CSS direction, so left and right are
// written for the side they mean).
export const badgeSide = (isRTL) => (isRTL ? { left: BADGE_INSET } : { right: BADGE_INSET });
export const badgeRoom = (isRTL) => (isRTL ? { paddingLeft: BADGE_ROOM } : { paddingRight: BADGE_ROOM });

function TravelCard({ mode, selected, onPress, isRTL, t }) {
  const Icon = TRAVEL_TYPE_ICONS[mode];
  const title = t(`rd_travel_${mode}`);
  const desc = t(`rd_travel_${mode}_desc`);
  const best = t(`rd_travel_${mode}_best`);
  return (
    <PressBox
      onPress={onPress}
      accessibilityRole="radio" accessibilityState={{ checked: selected, selected }} aria-checked={selected} accessibilityLabel={travelCardLabel(title, desc, best)}
      // Pressed: a light background, nothing moves, so it is the same with Reduce Motion on.
      style={({ pressed }) => ({
        minHeight: 48, borderRadius: 16, padding: 14, flexDirection: 'row', alignItems: 'flex-start', gap: 12,
        backgroundColor: selected ? SELECTED_BG : pressed ? PRESSED_BG : '#FFFFFF',
        borderWidth: selected ? 2 : 1, borderColor: selected ? COLORS.primary : BORDER,
        // The 2px border of the chosen card takes its extra pixel from the padding, so the content does not jump.
        ...(selected ? { padding: 13 } : null),
      })}
    >
      <View
        accessible={false} importantForAccessibility="no-hide-descendants"
        style={{ width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: selected ? '#FFFFFF' : COLORS.primarySoft }}
      >
        <Icon size={20} color={COLORS.primary} strokeWidth={2} />
      </View>
      <View accessible={false} importantForAccessibility="no-hide-descendants" style={[{ flex: 1, minWidth: 0, gap: 4 }, badgeRoom(isRTL)]}>
        <Text style={{ fontSize: 15, lineHeight: 20, color: NAVY }} className="font-inter-black">{title}</Text>
        <Text style={{ fontSize: 13, lineHeight: 18, color: SLATE }} className="font-inter">{desc}</Text>
        <View style={{ alignSelf: 'flex-start', maxWidth: '100%', minHeight: 22, justifyContent: 'center', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6, backgroundColor: TAG.bg, marginTop: 4 }}>
          <Text style={{ fontSize: 11.5, lineHeight: 15, color: TAG.text }} className="font-inter-black">{best}</Text>
        </View>
      </View>
      {selected ? (
        <View
          testID={`travel-check-${mode}`} accessible={false} importantForAccessibility="no-hide-descendants"
          style={[{ position: 'absolute', top: BADGE_INSET, width: BADGE, height: BADGE, borderRadius: BADGE / 2, backgroundColor: COLORS.primary, alignItems: 'center', justifyContent: 'center' }, badgeSide(isRTL)]}
        >
          <Check size={13} color="#FFFFFF" strokeWidth={3} />
        </View>
      ) : null}
    </PressBox>
  );
}

export function TravelTypeCards({ label, value, onChange }) {
  const { t, isRTL } = useApp();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ gap: 10 }}>
      {AIRLINE_MODES.map((mode) => (
        <TravelCard key={mode} mode={mode} selected={value === mode} onPress={() => onChange(mode)} isRTL={isRTL} t={t} />
      ))}
    </View>
  );
}
