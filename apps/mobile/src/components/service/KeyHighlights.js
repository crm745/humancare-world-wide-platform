import { View } from 'react-native';
import {
  Activity, Anchor, Award, BedDouble, Building2, CircleCheck, ClipboardCheck, Clock, Globe, HandHelping, House, MapPin, ShieldPlus, Siren, UserCheck, Video,
} from 'lucide-react-native';
import { Text } from '../ui';
import { useApp } from '../../state/AppContext';
import { COLORS } from '../../theme/colors';
import { FALLBACK_ICON, highlightRowLabel } from '../../lib/highlightRows';

// Icon name (lib/highlightRows.js) -> the icon from the icon set the app already uses.
const ICONS = {
  clock: Clock, video: Video, house: House, bedDouble: BedDouble, siren: Siren, anchor: Anchor,
  building: Building2, shieldPlus: ShieldPlus, userCheck: UserCheck, mapPin: MapPin, globe: Globe, award: Award, activity: Activity, clipboardCheck: ClipboardCheck, handHelping: HandHelping,
  [FALLBACK_ICON]: CircleCheck,
};

// The key highlights of a service, one row per highlight (the same list for every service). `rows` is buildHighlightRows() of lib/highlightRows.js.
// No fixed heights and no line limits: a long or translated text wraps and is never cut. The rows follow the app's text direction (the icon sits on the right in Arabic).
export function KeyHighlights({ rows }) {
  const { isRTL } = useApp();
  // Text on the web aligns by the language of its own words (dir="auto"), so English text in the Arabic layout would sit on the left next to a right-hand icon: the alignment follows the app direction instead.
  const align = isRTL ? 'right' : 'left';
  return (
    <View
      accessibilityRole="list"
      style={{ marginTop: 16, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E4E9F2', borderRadius: 16, paddingHorizontal: 16 }}
    >
      {rows.map((row, index) => {
        const Icon = ICONS[row.icon] || ICONS[FALLBACK_ICON];
        return (
          <View
            key={row.key}
            accessible
            accessibilityRole="listitem"
            accessibilityLabel={highlightRowLabel(row)}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderTopWidth: index === 0 ? 0 : 1, borderTopColor: '#EEF1F6' }}
          >
            {/* Decorative: hidden from screen readers (the row's label already says everything). */}
            <View
              aria-hidden
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={{ width: 40, height: 40, borderRadius: 12, backgroundColor: COLORS.primarySoft, alignItems: 'center', justifyContent: 'center' }}
            >
              <Icon size={20} color={COLORS.primary} strokeWidth={2.2} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text className="font-inter-black" style={{ fontSize: 15, lineHeight: 20, color: '#0D2340', textAlign: align }}>{row.title}</Text>
              {!!row.subtitle && <Text style={{ fontSize: 13, lineHeight: 18, color: '#5B6B84', textAlign: align }}>{row.subtitle}</Text>}
            </View>
          </View>
        );
      })}
    </View>
  );
}
