import { useEffect } from 'react';
import { Text, View } from 'react-native';
import { hideBootSplash } from '../lib/bootSplash';
import { googleCallback } from '../lib/googleCallback';

// What the Google sign-in popup shows once Google has sent it back to the app (see lib/googleCallback.web.js). It is only here for the moment
// before the popup closes itself. It has no providers and no navigation of its own on purpose: the popup must not start the app.
// The browser's boot picture is removed at once: a window the browser does not close must not look as if HumanCare had opened inside it.
export function GoogleCallbackScreen() {
  useEffect(() => { hideBootSplash(); }, []);
  // An answer nothing here was waiting for (see lib/googleCallback.web.js): the person is told what to do.
  const unmatched = googleCallback?.matched === false;
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF', padding: 24 }}>
      <Text style={{ fontSize: 18, fontWeight: '700', color: '#0D2340', textAlign: 'center' }}>{unmatched ? 'Google sign-in window' : 'Signing you in…'}</Text>
      <Text style={{ marginTop: 8, fontSize: 14, color: '#5B6B84', textAlign: 'center' }}>{unmatched ? 'Close this window. If HumanCare did not sign you in, press Continue with Google again.' : 'You can close this window.'}</Text>
    </View>
  );
}
