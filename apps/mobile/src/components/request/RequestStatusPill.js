import { View } from 'react-native';
import { Pill, Text } from '../ui';
import { toUiStatus } from '../../lib/requestShape';
import { reviewPillText } from '../../lib/documentText';
import { useApp } from '../../state/AppContext';

const TONE = {
  warning: 'bg-warning-soft text-warning',
  info: 'bg-primary-soft text-primary-dark',
  success: 'bg-success-soft text-success',
};

// The status chip of a request. A request in the review workflow passes its `pill` (see reviewPill in
// lib/requestDocuments), which says the same as its banner; every other request, and a workflow request
// whose Case is under way, keeps the usual chip for its status.
export default function RequestStatusPill({ pill, status }) {
  const { t } = useApp();
  if (!pill) return <Pill status={toUiStatus(status)} />;
  const [bg, fg] = TONE[pill.tone].split(' ');
  return (
    <View className={`rounded-full px-2.5 py-1 ${bg}`}>
      <Text className={`font-inter-black text-[11.5px] uppercase tracking-wide ${fg}`}>{reviewPillText(pill, t)}</Text>
    </View>
  );
}
