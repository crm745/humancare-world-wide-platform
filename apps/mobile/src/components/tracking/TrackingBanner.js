import { useEffect, useMemo, useState } from 'react';
import { Image, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Circle, Defs, Line, RadialGradient, Stop } from 'react-native-svg';
import { useApp } from '../../state/AppContext';
import { ServiceIcon } from '../home/ServiceIcon';
import { FONT } from '../request/DetailsParts';
import { COLORS } from '../../theme/colors';
import { GLOW, GRADIENT, startMinuteTicker, ticketView } from '../../lib/trackingBanner';

// The top card of Tracking Details, drawn as a ticket: one blue card with
//   - the service chip and the request number,
//   - FROM city / the service's drawn picture / TO city (or, for a service without a route, its title beside the picture),
//   - a dashed tear line with a notch at each end,
//   - STATUS / UPDATED / PICKUP (DATE for a service that is not a transport; two columns when the request has no date).
// What it says comes from lib/trackingBanner.js ticketView (built from `d`, what lib/trackingDetailsView.js returns); the chip is configured in
// lib/trackingBannerConfig.js and the picture in lib/trackingBannerImages.js. The pictures are bundled with the app and never loaded from the network.
// No text is ever cut: a long city, title or value wraps.
const BRAND = COLORS.primary;
const NAVY = '#0D2340';
const PAGE = '#F2F6FC'; // the Tracking Details page background: the notches are holes in the ticket
const NOTCH = 20;

// The bundled pictures, by the name lib/trackingBannerImages.js uses.
const PICTURES = {
  'banner-private-charter': require('../../../assets/images/banner/banner-private-charter.png'),
  'banner-medical-escort': require('../../../assets/images/banner/banner-medical-escort.png'),
  'banner-ground-ambulance': require('../../../assets/images/banner/banner-ground-ambulance.png'),
  'banner-hospital': require('../../../assets/images/banner/banner-hospital.png'),
  'banner-home-healthcare': require('../../../assets/images/banner/banner-home-healthcare.png'),
  'banner-teleconsultation': require('../../../assets/images/banner/banner-teleconsultation.png'),
  'banner-repatriation': require('../../../assets/images/banner/banner-repatriation.png'),
  'banner-marine': require('../../../assets/images/banner/banner-marine.png'),
  'banner-medical-travel': require('../../../assets/images/banner/banner-medical-travel.png'),
  'banner-corporate': require('../../../assets/images/banner/banner-corporate.png'),
};

// The text styles of the card (sizes as fontSize / lineHeight). Letter spacing is given in em in the design: 0.08em of 11.5 and 0.06em of 11.5.
const ROUTE_LABEL = { fontFamily: FONT[700], fontSize: 11.5, lineHeight: 14, letterSpacing: 0.92, textTransform: 'uppercase', color: 'rgba(255,255,255,0.7)' };
const BIG = { fontFamily: FONT[800], fontSize: 21, lineHeight: 27, color: '#FFFFFF' };
const FACT_LABEL = { fontFamily: FONT[700], fontSize: 11.5, lineHeight: 14, letterSpacing: 0.69, textTransform: 'uppercase', color: 'rgba(255,255,255,0.7)' };
const FACT_VALUE = { marginTop: 4, fontFamily: FONT[800], fontSize: 14.5, lineHeight: 19, color: '#FFFFFF' };

// The current time, moved on once a minute while the screen is open (so "2 min ago" keeps up).
function useMinuteClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => startMinuteTicker(() => setNow(Date.now())), []);
  return now;
}

// A decorative picture (screen readers skip it), fitted inside its box and never stretched. It is not mirrored in Arabic.
function Picture({ source, style }) {
  return <Image source={source} accessible={false} importantForAccessibility="no" resizeMode="contain" style={style} />;
}

// `d` is what buildTrackingDetails returns.
export default function TrackingBanner({ d }) {
  const { t, isRTL, lang } = useApp();
  const now = useMinuteClock();
  const v = useMemo(() => ticketView(d, { t, rtl: isRTL, nowMs: now }), [d, t, isRTL, lang, now]); // eslint-disable-line react-hooks/exhaustive-deps -- `lang` re-formats the dates
  const picture = d.bannerImage ? PICTURES[d.bannerImage.image] : null;
  // The row runs the other way in Arabic on its own (the screen's direction); the text inside each part is aligned to match.
  const start = isRTL ? 'right' : 'left';
  const end = isRTL ? 'left' : 'right';
  const side = isRTL ? 'left' : 'right'; // the soft highlight's corner
  const fill = { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 };

  return (
    // The shadow sits on an outer layer: a layer that clips its content (overflow hidden) would clip its own shadow on iOS.
    <View style={{ borderRadius: 20, backgroundColor: GRADIENT.colors[1], shadowColor: NAVY, shadowOffset: { width: 0, height: 10 }, shadowOpacity: 0.14, shadowRadius: 24, elevation: 6 }}>
      <View accessible accessibilityRole="summary" accessibilityLabel={v.label} style={{ borderRadius: 20, overflow: 'hidden' }}>
        <LinearGradient colors={GRADIENT.colors} locations={GRADIENT.locations} start={GRADIENT.start} end={GRADIENT.end} style={fill} />
        {/* A soft glow in the top corner: a radial fade from white to nothing, never a solid circle. */}
        <View accessible={false} importantForAccessibility="no-hide-descendants" pointerEvents="none" style={{ position: 'absolute', top: -GLOW.size / 2, [side]: -GLOW.size / 3, width: GLOW.size, height: GLOW.size }}>
          <Svg width={GLOW.size} height={GLOW.size}>
            <Defs>
              <RadialGradient id="tbGlow" cx="50%" cy="50%" r="50%">
                <Stop offset="0" stopColor="#FFFFFF" stopOpacity={GLOW.opacity} />
                <Stop offset="1" stopColor="#FFFFFF" stopOpacity={0} />
              </RadialGradient>
            </Defs>
            <Circle cx={GLOW.size / 2} cy={GLOW.size / 2} r={GLOW.size / 2} fill="url(#tbGlow)" />
          </Svg>
        </View>

        {/* The top part */}
        <View style={{ paddingTop: 16, paddingHorizontal: 16, paddingBottom: 14, gap: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <View style={{ flexShrink: 1, minWidth: 0, height: 28, borderRadius: 14, paddingHorizontal: 11, backgroundColor: '#FFFFFF', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <ServiceIcon serviceKey={d.chipIcon} size={15} color={NAVY} fill={NAVY} fillOpacity={0.12} />
              {v.showChipLabel ? <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: FONT[800], fontSize: 12.5, color: BRAND }}>{d.chipLabel}</Text> : null}
            </View>
            <View style={{ width: 1, height: 16, backgroundColor: 'rgba(255,255,255,0.35)' }} />
            <Text numberOfLines={1} style={{ flexShrink: 0, fontFamily: FONT[700], fontSize: 12.5, letterSpacing: 0.375, color: 'rgba(255,255,255,0.85)' }}>{d.reference}</Text>
          </View>

          {v.route ? (
            // FROM / picture / TO. Each city takes at most 38% of the row and wraps rather than being cut; the picture takes what is left (96 x 52 at most) and
            // gives way first, down to 64 wide, before a city has to wrap.
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View style={{ flexShrink: 1, maxWidth: '38%', alignItems: 'flex-start' }}>
                <Text style={[ROUTE_LABEL, { textAlign: start }]}>{t('lbl_from')}</Text>
                <Text style={[BIG, { textAlign: start }]}>{v.from}</Text>
              </View>
              <View style={{ flex: 1, minWidth: 64, height: 52, alignItems: 'center', justifyContent: 'center' }}>
                {picture ? <Picture source={picture} style={{ width: '100%', maxWidth: 96, height: 52 }} /> : null}
              </View>
              <View style={{ flexShrink: 1, maxWidth: '38%', alignItems: 'flex-end' }}>
                <Text style={[ROUTE_LABEL, { textAlign: end }]}>{t('lbl_to')}</Text>
                <Text style={[BIG, { textAlign: end }]}>{v.to}</Text>
              </View>
            </View>
          ) : (
            // No route (Home Healthcare, Teleconsultation, Hospital ...): the title (and the patient's area below it, when known) beside the picture.
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <View style={{ flex: 1, minWidth: 0, alignItems: 'flex-start' }}>
                <Text style={[BIG, { textAlign: start }]}>{v.title}</Text>
                {v.subtitle ? <Text style={{ marginTop: 4, fontFamily: FONT[400], fontSize: 13.5, lineHeight: 18, color: 'rgba(255,255,255,0.82)', textAlign: start }}>{v.subtitle}</Text> : null}
              </View>
              {picture ? <Picture source={picture} style={{ width: 104, height: 64 }} /> : null}
            </View>
          )}
        </View>

        {/* The tear line: a 2px dashed line, 14 in from each side, with a notch (a circle in the page's colour, half outside the card) at each end. */}
        <View accessible={false} importantForAccessibility="no-hide-descendants" pointerEvents="none" style={{ height: 2 }}>
          <View style={{ position: 'absolute', top: 0, left: 14, right: 14, height: 2 }}>
            <Svg width="100%" height={2}>
              <Line x1="0" y1="1" x2="100%" y2="1" stroke="rgba(255,255,255,0.3)" strokeWidth={2} strokeDasharray="6 5" />
            </Svg>
          </View>
          <View style={{ position: 'absolute', top: 1 - NOTCH / 2, left: -NOTCH / 2, width: NOTCH, height: NOTCH, borderRadius: NOTCH / 2, backgroundColor: PAGE }} />
          <View style={{ position: 'absolute', top: 1 - NOTCH / 2, right: -NOTCH / 2, width: NOTCH, height: NOTCH, borderRadius: NOTCH / 2, backgroundColor: PAGE }} />
        </View>

        {/* The bottom part: equal columns, the value under its label; a value wraps (other languages) and is never cut. */}
        <View style={{ flexDirection: 'row', gap: 10, paddingTop: 14, paddingHorizontal: 16, paddingBottom: 16 }}>
          {v.facts.map((f) => (
            <View key={f.key} style={{ flex: 1, minWidth: 0, alignItems: 'flex-start' }}>
              <Text style={[FACT_LABEL, { textAlign: start }]}>{f.label}</Text>
              <Text style={[FACT_VALUE, { textAlign: start }]}>{f.value}</Text>
            </View>
          ))}
        </View>
      </View>
    </View>
  );
}
