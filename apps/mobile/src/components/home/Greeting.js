import { View } from 'react-native';
import { useApp } from '../../state/AppContext';
import { Text } from '../ui';
import { greetingLine } from '../../lib/localizedName';
import { TYPE } from '../../theme/typography';

// "Hello, <name>" and the sub-line. With no name yet it is just "Hello". The name is shown in the app language's script where its spelling is
// known (नमस्ते, राधिका), and capitalised when typed in lower case; the stored name is never changed (lib/localizedName.js).
export function Greeting({ name }) {
  const { t, lang } = useApp();
  const hello = greetingLine(t('greeting'), name, lang);
  return (
    <View style={{ gap: 4, marginBottom: 16 }}>
      <Text accessibilityRole="header" style={{ ...TYPE.title, letterSpacing: -0.22, color: '#0D2340' }}>{hello}</Text>
      <Text style={{ fontSize: 14, lineHeight: 20, color: '#5B6B84' }}>{t('greetingSub')}</Text>
    </View>
  );
}
