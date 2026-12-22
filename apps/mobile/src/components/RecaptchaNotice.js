import { Platform, View } from 'react-native';
import { useApp } from '../state/AppContext';
import { Text } from './ui';

// The reCAPTCHA notice Google asks for wherever its badge is hidden: "This site is protected by reCAPTCHA." Shown (web only)
// on the screens that send a code through Firebase, which is where reCAPTCHA runs. Since April 2, 2026 Google no longer asks
// for links to its Privacy Policy and Terms of Service here, and recommends removing them, so the notice is plain text.
export function RecaptchaNotice() {
  const { t } = useApp();
  if (Platform.OS !== 'web') return null;
  return (
    <View style={{ marginTop: 18, paddingHorizontal: 8 }}>
      <Text className="text-center text-[11.5px] leading-4 text-faint">{t('recaptcha_notice')}</Text>
    </View>
  );
}
