import React, { useEffect, useRef, useState } from 'react';
import { PermissionsAndroid, Platform, ActivityIndicator, View } from 'react-native';
import { WebView } from 'react-native-webview';

export default function HumancareScreen({ navigation }) {
    const webRef = useRef(null);
    const [url, setUrl] = useState(null);

    // paste the useEffect from Step 3 here (permissions + fetch link)

    if (!url) return <View style={{ flex: 1, justifyContent: 'center' }}><ActivityIndicator /></View>;

    return (
        <WebView
            ref={webRef}
            source={{ uri: url }}
        /* paste the WebView props and onMessage from Step 3 here */
        />
    );
}