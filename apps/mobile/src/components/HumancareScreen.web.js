import { View } from 'react-native';
import { Text } from './ui';

export default function HumancareScreen() {
    return (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
            <Text style={{ fontSize: 15, color: '#0D2340', textAlign: 'center' }}>
                Humancare WebView is available on the mobile app.
            </Text>
        </View>
    )
}