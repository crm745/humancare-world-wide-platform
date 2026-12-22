import { View } from 'react-native';
import Svg, { Circle, Rect } from 'react-native-svg';

// The two small flags of the SOS dialog (28 x 20), drawn plainly: the app has no flag pictures. Decoration only (the
// country's name stands beside it), so screen readers skip it. A flag is never mirrored for a right-to-left language.
const SHAPES = {
  IN: (
    <>
      <Rect width="28" height="20" fill="#FFFFFF" />
      <Rect width="28" height="6.67" fill="#FF9933" />
      <Rect y="13.33" width="28" height="6.67" fill="#138808" />
      <Circle cx="14" cy="10" r="2.6" fill="none" stroke="#000080" strokeWidth="1" />
    </>
  ),
  OM: (
    <>
      <Rect width="28" height="20" fill="#FFFFFF" />
      <Rect y="13.33" width="28" height="6.67" fill="#008000" />
      <Rect y="6.67" width="28" height="6.66" fill="#C8102E" />
      <Rect width="9" height="20" fill="#C8102E" />
    </>
  ),
  AE: (
    <>
      <Rect width="28" height="20" fill="#FFFFFF" />
      <Rect x="7" width="21" height="6.67" fill="#00732F" />
      <Rect x="7" y="13.33" width="21" height="6.67" fill="#000000" />
      <Rect width="7" height="20" fill="#FF0000" />
    </>
  ),
};

export function HelplineFlag({ iso }) {
  return (
    <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: 28, height: 20, borderRadius: 3, overflow: 'hidden', direction: 'ltr' }}>
      <Svg width={28} height={20} viewBox="0 0 28 20">{SHAPES[iso]}</Svg>
      <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: 3, borderWidth: 1, borderColor: 'rgba(0,0,0,0.15)' }} />
    </View>
  );
}
