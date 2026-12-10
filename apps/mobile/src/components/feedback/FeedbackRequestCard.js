import { Text, View, useWindowDimensions } from 'react-native';
import { ServiceIcon } from '../home/ServiceIcon';
import { FONT, WRAP } from '../request/DetailsParts';
import { COLORS } from '../../theme/colors';

// The request on the feedback screens: white, 1px #E4E9F2, radius 16, padding 12/14; a 40px service tile (COLORS.primarySoft / COLORS.primary), the service
// name (15/20, 800), "REQ-xxxx · Completed <date>" (12.5/17, #5B6B84; the date is left out when it is not known) and the "Completed" pill.
// The pill never shrinks; the name and the line under it wrap. On a narrow screen (under 340) or with large text the pill goes under the
// name, so the name keeps room to wrap at word boundaries.
export function FeedbackRequestCard({ serviceKey, name, reference, completedDate, t }) {
  const { width, fontScale } = useWindowDimensions();
  const pillBelow = width < 340 || fontScale >= 1.3;
  const sub = completedDate ? t('fb_card_sub_date', { ref: reference, date: completedDate }) : reference;
  const pill = (
    <View style={{ flexShrink: 0, alignSelf: pillBelow ? 'flex-start' : 'auto', paddingVertical: 4, paddingHorizontal: 10, borderRadius: 999, backgroundColor: '#E0F5F4' }}>
      <Text style={{ fontFamily: FONT[800], fontSize: 12, lineHeight: 16, color: '#0B6564' }}>{t('status_completed')}</Text>
    </View>
  );
  return (
    <View style={{ backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E4E9F2', borderRadius: 16, paddingVertical: 12, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <View style={{ width: 40, height: 40, borderRadius: 12, backgroundColor: COLORS.primarySoft, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <ServiceIcon serviceKey={serviceKey} size={20} color={COLORS.primary} fill={COLORS.primary} fillOpacity={0.12} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[{ fontFamily: FONT[800], fontSize: 15, lineHeight: 20, color: '#0D2340' }, WRAP]}>{name}</Text>
        {sub ? <Text style={[{ fontFamily: FONT[400], fontSize: 12.5, lineHeight: 17, color: '#5B6B84' }, WRAP]}>{sub}</Text> : null}
        {pillBelow ? <View style={{ marginTop: 6 }}>{pill}</View> : null}
      </View>
      {pillBelow ? null : pill}
    </View>
  );
}
