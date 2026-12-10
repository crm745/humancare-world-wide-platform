import { useEffect, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Circle, Defs, Line, RadialGradient, Stop } from 'react-native-svg';
import { useApp } from '../../state/AppContext';
import { ServiceIcon } from '../home/ServiceIcon';
import { FONT } from '../request/DetailsParts';
import { COLORS } from '../../theme/colors';
import { GLOW, GRADIENT, startMinuteTicker } from '../../lib/trackingBanner';
import { ROUTE_GAP, ROUTE_LINE_MIN, cityWords, isLargeText, routeLayout, ticketBannerView, ticketTopRowWrapped } from '../../lib/trackingTicketBanner';

// The top card of Tracking Details, drawn as a ticket (the refined design): one blue card with
//   - the service chip, a thin divider and the request number (the number moves under the chip when the row does not fit; it is never cut),
//   - FROM city o- - - -o TO city, a plain dashed line between them (or LOCATION across the full width, for a service without a route),
//   - a dashed tear line with a notch at each end,
//   - STATUS (a coloured dot) / UPDATED.
// No picture, no pickup date and no step name. What it says comes from lib/trackingTicketBanner.js ticketBannerView (built from `d`, what
// lib/trackingDetailsView.js returns). No text is ever cut: a long city or location wraps, and a city wraps between words only, never inside one (see
// lib/trackingTicketBanner.js routeLayout: the longer city gets more of the row, then the cities may shrink to 85%, then the route is stacked).
// The only icon is the service's own icon in the chip. Right to left: the app turns it on with a CSS `direction: 'rtl'` on its root view, so the rows mirror on
// their own; the route line is drawn in a left-to-right box with its ends worked out for each direction, so it starts (the filled dot) on the right in Arabic.
const BRAND = COLORS.primary;
const NAVY = '#0D2340';
const PAGE = '#F2F6FC'; // the Tracking Details page background: the notches are holes in the ticket
const RADIUS = 22;
const NOTCH = 22;
const DOT = 10; // the end dots of the route line

// The text styles (fontSize / lineHeight). 0.08em of 11.5 is 0.92.
const LABEL = { fontFamily: FONT[700], fontSize: 11.5, lineHeight: 14, letterSpacing: 0.92, textTransform: 'uppercase', color: 'rgba(255,255,255,0.7)' };
const CITY = { fontFamily: FONT[800], fontSize: 24, lineHeight: 30, color: '#FFFFFF' };
const PLACE = { fontFamily: FONT[800], fontSize: 22, lineHeight: 28, color: '#FFFFFF' };
const VALUE = { fontFamily: FONT[800], fontSize: 14.5, lineHeight: 19, color: '#FFFFFF' };

const hidden = { accessible: false, importantForAccessibility: 'no-hide-descendants', pointerEvents: 'none' };
const fill = { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 };

// The current time, moved on once a minute while the screen is open (so "2 min ago" keeps up).
function useMinuteClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => startMinuteTicker(() => setNow(Date.now())), []);
  return now;
}

// The route line between the cities: a plain 2px dashed line (white at 45%) with a filled 10px dot at the start and a 10px ring at the end. No icon and no
// progress on it. The start is the FROM side, the right in Arabic; the box is left to right, so the two ends below are a physical left / right.
// `stacked` (large text): the line runs the full width between the cities, which sit above and below it.
function RouteLine({ rtl, stacked }) {
  const from = rtl ? 'right' : 'left';
  const to = rtl ? 'left' : 'right';
  return (
    <View {...hidden} testID="ticket-route-line" style={{ ...(stacked ? { alignSelf: 'stretch' } : { flex: 1, flexShrink: 0 }), minWidth: ROUTE_LINE_MIN, height: DOT, direction: 'ltr' }}>
      <View style={{ position: 'absolute', top: DOT / 2 - 1, left: DOT / 2, right: DOT / 2, height: 2 }}>
        <Svg width="100%" height={2}>
          <Line x1="0" y1="1" x2="100%" y2="1" stroke="rgba(255,255,255,0.45)" strokeWidth={2} strokeDasharray="5 4" />
        </Svg>
      </View>
      <View testID="ticket-route-start" style={{ position: 'absolute', top: 0, [from]: 0, width: DOT, height: DOT, borderRadius: DOT / 2, backgroundColor: '#FFFFFF' }} />
      <View testID="ticket-route-end" style={{ position: 'absolute', top: 0, [to]: 0, width: DOT, height: DOT, borderRadius: DOT / 2, borderWidth: 2, borderColor: '#FFFFFF' }} />
    </View>
  );
}

// Invisible copies of a city, for measuring: the whole name on one line and each word on its own, at the normal size (the phone's font size included). They sit
// far wider than the card, so nothing wraps, and the card clips them; screen readers skip them.
function CityMeasure({ which, text, onMeasure }) {
  return (
    <View {...hidden} aria-hidden testID="ticket-measure" style={{ position: 'absolute', top: 0, left: 0, width: 4000, opacity: 0, flexDirection: 'row', alignItems: 'flex-start', direction: 'ltr' }}>
      <Text onLayout={onMeasure(`${which}|${text}|full`)} style={CITY}>{text}</Text>
      {cityWords(text).map((word, i) => <Text key={`${i}:${word}`} onLayout={onMeasure(`${which}|${text}|w${i}`)} style={CITY}>{word}</Text>)}
    </View>
  );
}

// A city's text style for the layout chosen: its size (shrunk to 85% at the least, unless it is one word wider than the whole row) and how wide it may be.
function cityStyle(city, align) {
  const size = city.scale < 1 ? { fontSize: Math.round(CITY.fontSize * city.scale * 10) / 10, lineHeight: Math.round(CITY.lineHeight * city.scale * 10) / 10 } : null;
  return [CITY, size, { flexShrink: 0, maxWidth: city.maxWidth || '100%', textAlign: align }];
}

// `d` is what buildTrackingDetails returns.
export default function TrackingTicketBanner({ d }) {
  const { t, isRTL, lang } = useApp();
  const now = useMinuteClock();
  const v = useMemo(() => ticketBannerView(d, { t, rtl: isRTL, nowMs: now }), [d, t, isRTL, lang, now]); // eslint-disable-line react-hooks/exhaustive-deps -- `lang` re-formats the dates
  // Measured widths: the first row (the width of the card's content, which the route row shares too), the chip and the request number (whether the number
  // goes under the chip).
  // The request number's height also tells how large the text is (it is always one line, 18 at normal size): with large text (the phone's font size at 130%
  // or more) the cities and the two bottom columns are stacked, so no word has to be broken into pieces and nothing overlaps.
  const [size, setSize] = useState({ row: 0, chip: 0, reference: 0, referenceHeight: 0 });
  const set = (key, value) => setSize((s) => (s[key] === value ? s : { ...s, [key]: value }));
  const measure = (key) => (e) => set(key, Math.round(e.nativeEvent.layout.width));
  const measureReference = (e) => { measure('reference')(e); set('referenceHeight', e.nativeEvent.layout.height); };
  const wrapped = ticketTopRowWrapped(size);
  const large = isLargeText(size.referenceHeight);
  // The cities' measured widths (CityMeasure), and the route layout they give (lib/trackingTicketBanner.js routeLayout).
  const [cityWidths, setCityWidths] = useState({});
  const onMeasure = (key) => (e) => { const w = e.nativeEvent.layout.width; setCityWidths((m) => (m[key] === w ? m : { ...m, [key]: w })); };
  const measured = (which, text) => {
    const words = cityWords(text).map((_, i) => cityWidths[`${which}|${text}|w${i}`] || 0);
    return { full: cityWidths[`${which}|${text}|full`] || 0, word: words.length && words.every((w) => w > 0) ? Math.max(...words) : 0 };
  };
  const layout = routeLayout({ row: size.row, from: measured('from', v.from), to: measured('to', v.to), large });
  const stacked = v.route && layout.stacked;
  const start = isRTL ? 'right' : 'left';
  const end = isRTL ? 'left' : 'right';
  const side = isRTL ? 'left' : 'right'; // the soft highlight's corner

  return (
    // The shadow sits on an outer layer: a layer that clips its content (overflow hidden) would clip its own shadow on iOS.
    <View style={{ borderRadius: RADIUS, backgroundColor: GRADIENT.colors[1], shadowColor: NAVY, shadowOffset: { width: 0, height: 10 }, shadowOpacity: 0.14, shadowRadius: 24, elevation: 6 }}>
      <View accessible accessibilityRole="summary" accessibilityLabel={v.label} testID="ticket-banner" style={{ borderRadius: RADIUS, overflow: 'hidden' }}>
        <LinearGradient colors={GRADIENT.colors} locations={GRADIENT.locations} start={GRADIENT.start} end={GRADIENT.end} style={fill} />
        {/* A soft glow in the top corner: a radial fade from white to nothing, never a solid circle. */}
        <View {...hidden} style={{ position: 'absolute', top: -GLOW.size / 2, [side]: -GLOW.size / 3, width: GLOW.size, height: GLOW.size }}>
          <Svg width={GLOW.size} height={GLOW.size}>
            <Defs>
              <RadialGradient id="ttbGlow" cx="50%" cy="50%" r="50%">
                <Stop offset="0" stopColor="#FFFFFF" stopOpacity={GLOW.opacity} />
                <Stop offset="1" stopColor="#FFFFFF" stopOpacity={0} />
              </RadialGradient>
            </Defs>
            <Circle cx={GLOW.size / 2} cy={GLOW.size / 2} r={GLOW.size / 2} fill="url(#ttbGlow)" />
          </Svg>
        </View>

        {/* The top part */}
        <View style={{ padding: 16, gap: 16 }}>
          {/* The chip, a divider and the request number. The row wraps: the number goes under the chip rather than being cut. */}
          <View onLayout={measure('row')} style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 8 }}>
            <View onLayout={measure('chip')} style={{ maxWidth: '100%', minHeight: 32, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 5, backgroundColor: '#FFFFFF', flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <ServiceIcon serviceKey={d.chipIcon} size={16} color={BRAND} fill={BRAND} fillOpacity={0.12} />
              {v.showChipLabel ? <Text style={{ flexShrink: 1, fontFamily: FONT[800], fontSize: 13, lineHeight: 18, color: BRAND }}>{d.chipLabel}</Text> : null}
            </View>
            {wrapped ? null : <View testID="ticket-divider" style={{ width: 1, height: 18, backgroundColor: 'rgba(255,255,255,0.35)' }} />}
            {/* When it does not fit, the number takes a line of its own under the chip (a full-width box; the number inside keeps its own width, which is what is measured). */}
            <View style={wrapped ? { width: '100%', alignItems: 'flex-start' } : null}>
              <Text testID="ticket-reference" onLayout={measureReference} style={{ flexShrink: 0, fontFamily: FONT[700], fontSize: 13, lineHeight: 18, letterSpacing: 0.4, color: 'rgba(255,255,255,0.85)' }}>{d.reference}</Text>
            </View>
          </View>

          {v.route ? (
            <View>
              <CityMeasure which="from" text={v.from} onMeasure={onMeasure} />
              <CityMeasure which="to" text={v.to} onMeasure={onMeasure} />
              {stacked ? (
                // Large text, or cities too long to sit side by side: FROM and its city, the line across the full width, TO and its city; each city has the whole row.
                <View testID="ticket-route-stacked" style={{ gap: 6 }}>
                  <View style={{ alignItems: 'flex-start' }}>
                    <Text style={[LABEL, { textAlign: start }]}>{t('lbl_from')}</Text>
                    <Text testID="ticket-from" style={cityStyle(layout.from, start)}>{v.from}</Text>
                  </View>
                  <RouteLine rtl={isRTL} stacked />
                  <View style={{ alignItems: 'flex-start' }}>
                    <Text style={[LABEL, { textAlign: start }]}>{t('lbl_to')}</Text>
                    <Text testID="ticket-to" style={cityStyle(layout.to, start)}>{v.to}</Text>
                  </View>
                </View>
              ) : (
                // Until the cities are measured (the first moment on screen) the row is kept invisible, so a word is never seen broken, even briefly.
                <View testID="ticket-route" style={{ gap: 2, opacity: layout.ready ? 1 : 0 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
                    <Text style={[LABEL, { textAlign: start }]}>{t('lbl_from')}</Text>
                    <Text style={[LABEL, { textAlign: end }]}>{t('lbl_to')}</Text>
                  </View>
                  {/* The cities get the widths routeLayout gives them (the longer one more), and wrap between words only; the line takes the rest, 48 at least. */}
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: ROUTE_GAP }}>
                    <Text testID="ticket-from" style={cityStyle(layout.from, start)}>{v.from}</Text>
                    <RouteLine rtl={isRTL} />
                    <Text testID="ticket-to" style={cityStyle(layout.to, end)}>{v.to}</Text>
                  </View>
                </View>
              )}
            </View>
          ) : (
            <View testID="ticket-place" style={{ alignItems: 'flex-start', gap: 4 }}>
              {v.location ? (
                <>
                  <Text style={[LABEL, { textAlign: start }]}>{t('lbl_location')}</Text>
                  <Text testID="ticket-location" style={[PLACE, { maxWidth: '100%', textAlign: start }]}>{v.location}</Text>
                </>
              ) : (
                <Text testID="ticket-title" style={[PLACE, { maxWidth: '100%', textAlign: start }]}>{v.title}</Text>
              )}
            </View>
          )}
        </View>

        {/* The bottom part: a slightly darker band under a dashed tear line, 18 in from each side, with a notch (a circle in the page's colour, half outside the card) at each end. */}
        <View style={{ backgroundColor: 'rgba(0,0,0,0.16)' }}>
          <View {...hidden} style={{ height: 2 }}>
            <View style={{ position: 'absolute', top: 0, left: 18, right: 18, height: 2 }}>
              <Svg width="100%" height={2}>
                <Line x1="0" y1="1" x2="100%" y2="1" stroke="rgba(255,255,255,0.25)" strokeWidth={2} strokeDasharray="6 5" />
              </Svg>
            </View>
            <View style={{ position: 'absolute', top: 1 - NOTCH / 2, left: -NOTCH / 2, width: NOTCH, height: NOTCH, borderRadius: NOTCH / 2, backgroundColor: PAGE }} />
            <View style={{ position: 'absolute', top: 1 - NOTCH / 2, right: -NOTCH / 2, width: NOTCH, height: NOTCH, borderRadius: NOTCH / 2, backgroundColor: PAGE }} />
          </View>
          {/* Two equal columns (one under the other with large text); a value wraps and is never cut. */}
          <View testID={large ? 'ticket-facts-stacked' : 'ticket-facts'} style={{ flexDirection: large ? 'column' : 'row', gap: large ? 12 : 10, paddingTop: 14, paddingHorizontal: 16, paddingBottom: 16 }}>
            <View style={{ ...(large ? null : { flex: 1 }), minWidth: 0, alignItems: 'flex-start', gap: 4 }}>
              <Text style={[LABEL, { textAlign: start }]}>{t('lbl_status')}</Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, maxWidth: '100%' }}>
                <View testID="ticket-status-dot" style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: v.status.dot }} />
                <Text style={[VALUE, { flexShrink: 1, textAlign: start }]}>{v.status.label}</Text>
              </View>
            </View>
            <View style={{ ...(large ? null : { flex: 1 }), minWidth: 0, alignItems: 'flex-start', gap: 4 }}>
              <Text style={[LABEL, { textAlign: start }]}>{t('tb_col_updated')}</Text>
              <Text style={[VALUE, { textAlign: start }]}>{v.updated}</Text>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
