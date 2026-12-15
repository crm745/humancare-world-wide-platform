import { Text as NativeText, View } from 'react-native';
import { useApp } from '../../state/AppContext';
import { reviewState } from '../../lib/requestDocuments';
import { historyRows } from '../../lib/documentHistoryView';
import { Card, Text } from '../ui';
import { C, Card as DetailsCard, FONT, Section, WRAP } from './DetailsParts';
import { COLORS } from '../../theme/colors';
import { TYPE } from '../../theme/typography';

const STATUS_COLOR = {
  approved: '#0B6564', rejected: '#C53030', unsafe: '#C53030', scan_failed: '#C53030', awaiting_review: COLORS.primary, checking: '#5B6B84',
};

// Every document of a request in the review workflow, earlier versions included: name, size and date, how
// each stands, why one was rejected, and which version replaced which. Display only: the rows cannot be
// opened or downloaded, and show nothing about where a file is stored. Nothing for older requests and
// other services.
export default function DocumentHistory({ request, className = 'mt-5', styled = false }) {
  const { t } = useApp();
  if (reviewState(request) === null) return null;
  const rows = historyRows(request.requestDocuments, t); // the app's own words in the person's language
  // Request Details draws it in its own card style (a section label over a card); Tracking keeps the card it always had.
  if (styled) {
    return (
      <Section title={t('dh_title')}>
        <DetailsCard>
          {rows.length === 0 && <NativeText style={{ ...TYPE.bodySmall, color: C.muted }}>{t('rd_no_documents')}</NativeText>}
          {rows.map((row, i) => (
            <View key={row.id} style={{ marginTop: i === 0 ? 0 : 12, paddingTop: i === 0 ? 0 : 12, borderTopWidth: i === 0 ? 0 : 1, borderTopColor: C.divider, opacity: row.superseded ? 0.6 : 1 }}>
              <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
                <NativeText numberOfLines={2} style={[{ ...TYPE.itemTitle, flex: 1, minWidth: 0, color: C.navy }, WRAP]}>{row.name}</NativeText>
                <NativeText style={{ flexShrink: 0, maxWidth: '45%', fontFamily: FONT[700], fontSize: 12, lineHeight: 16, color: STATUS_COLOR[row.status] || C.muted, textAlign: 'right' }}>{row.statusLabel}</NativeText>
              </View>
              {!!row.meta && <NativeText style={{ ...TYPE.caption, marginTop: 2, color: C.muted }}>{row.meta}</NativeText>}
              {row.superseded && <NativeText style={{ ...TYPE.caption, marginTop: 2, color: C.muted }}>{t('dh_earlier')}</NativeText>}
              {row.notes.map((note) => <NativeText key={note} style={[{ ...TYPE.caption, marginTop: 2, color: C.muted }, WRAP]}>{note}</NativeText>)}
              {!!row.reason && <NativeText style={[{ ...TYPE.hint, marginTop: 6, color: '#C53030' }, WRAP]}>{row.reason}</NativeText>}
              {!!row.guidance && <NativeText style={[{ ...TYPE.hint, marginTop: 6, color: '#C53030' }, WRAP]}>{row.guidance}</NativeText>}
            </View>
          ))}
        </DetailsCard>
      </Section>
    );
  }
  return (
    <Card className={`p-[18px] ${className}`}>
      <Text className="text-navy" style={TYPE.groupTitle}>{t('dh_title')}</Text>
      {rows.length === 0 && <Text className="mt-2 text-faint" style={TYPE.bodySmall}>{t('rd_no_documents')}</Text>}
      {rows.map((row, i) => (
        <View key={row.id} className={`${i === 0 ? 'mt-3' : 'mt-3 border-t border-divider pt-3'} ${row.superseded ? 'opacity-60' : ''}`}>
          <View className="flex-row items-start justify-between gap-3">
            <Text className="min-w-0 flex-1 text-navy" style={TYPE.itemTitle} numberOfLines={2}>{row.name}</Text>
            <Text className={`font-inter-bold text-[12px] ${row.statusClass}`}>{row.statusLabel}</Text>
          </View>
          {!!row.meta && <Text className="mt-0.5 text-faint" style={TYPE.caption}>{row.meta}</Text>}
          {row.superseded && <Text className="mt-0.5 text-muted" style={TYPE.caption}>{t('dh_earlier')}</Text>}
          {row.notes.map((note) => <Text key={note} className="mt-0.5 text-muted" style={TYPE.caption}>{note}</Text>)}
          {!!row.reason && <Text className="mt-1.5 text-danger" style={TYPE.hint}>{row.reason}</Text>}
          {!!row.guidance && <Text className="mt-1.5 text-danger" style={TYPE.hint}>{row.guidance}</Text>}
        </View>
      ))}
    </Card>
  );
}
