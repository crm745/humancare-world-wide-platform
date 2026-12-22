// FIRST: if this window is the Google sign-in popup coming back from Google, hand the answer over before anything else loads (the web only).
import { googleCallback } from '../lib/googleCallback';
import '../lib/navGuardInstall'; // the navigation guard on the router: a repeated tap does not stack the same screen twice (lib/navGuard.js)
import '../../global.css';
import { View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useEffect } from 'react';
import { useFonts } from 'expo-font';
import { BOOT_MAX_MS, hideBootSplash } from '../lib/bootSplash';
import { BootSplashHider } from '../components/BootSplashHider';
// Per-weight imports so only these five font files are bundled.
import { Inter_400Regular } from '@expo-google-fonts/inter/400Regular';
import { Inter_500Medium } from '@expo-google-fonts/inter/500Medium';
import { Inter_600SemiBold } from '@expo-google-fonts/inter/600SemiBold';
import { Inter_700Bold } from '@expo-google-fonts/inter/700Bold';
import { Inter_800ExtraBold } from '@expo-google-fonts/inter/800ExtraBold';
import { AppProvider, useApp } from '../state/AppContext';
import { NetworkProvider } from '../state/NetworkContext';
import { Toast } from '../components/widgets';
import { BannerDriver } from '../components/network/BannerDriver';
import { AuthGate } from '../components/AuthGate';
import { NotificationTapHandler } from '../components/NotificationTapHandler';
import { DeviceRegistrationHandler } from '../components/DeviceRegistrationHandler';
import { SosFab } from '../components/sos/SosFab';
import { RecaptchaBadgeGate } from '../components/RecaptchaBadgeGate';
import { KeyboardRoot } from '../components/keyboard';
import { SystemBack } from '../components/SystemBack';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { cleanupLegacyFeedbackOnce } from '../lib/legacyFeedback';
import { useIdleSession } from '../components/IdleSessionGuard';
import { GoogleCallbackScreen } from '../components/GoogleCallbackScreen';
import { BootScreen } from '../components/BootScreen';

function Shell() {
  const { isRTL } = useApp();
  const idle = useIdleSession(); // the 30-minute idle session timeout (components/IdleSessionGuard.js)
  // Once per phone: removes what the old in-app feedback saved (only its hc_feedback:* keys; lib/legacyFeedback.js). Never throws.
  useEffect(() => { cleanupLegacyFeedbackOnce({ storage: AsyncStorage }); }, []);
  // Arabic flips the layout in place, like the prototype's .phone.rtl, without an app reload.
  return (
    <View className="flex-1 bg-canvas" style={{ direction: isRTL ? 'rtl' : 'ltr' }} {...idle.viewProps}>
      <BootSplashHider />
      <StatusBar style="dark" />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: '#F2F6FC' } }} />
      <SosFab />
      <RecaptchaBadgeGate />
      <AuthGate />
      <NotificationTapHandler />
      <DeviceRegistrationHandler />
      <BannerDriver />
      <Toast />
      <SystemBack />
    </View>
  );
}

export default function RootLayout() {
  // Whatever happens (a picture that never loads, an error, the Google sign-in window that has no splash), the browser's boot picture is never left up.
  useEffect(() => { const timer = setTimeout(hideBootSplash, BOOT_MAX_MS); return () => clearTimeout(timer); }, []);
  const [fontsLoaded] = useFonts({ Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold, Inter_800ExtraBold });
  // The Google popup, back from Google: it has handed its answer over (lib/googleCallback.web.js) and must NOT start the app (no splash, no Getting Started).
  if (googleCallback) return <GoogleCallbackScreen />;
  if (!fontsLoaded) return <BootScreen />; // the splash's picture, never an empty page, while the fonts load
  return (
    <SafeAreaProvider>
      <KeyboardRoot>
        <NetworkProvider>
          <AppProvider>
            <Shell />
          </AppProvider>
        </NetworkProvider>
      </KeyboardRoot>
    </SafeAreaProvider>
  );
}
