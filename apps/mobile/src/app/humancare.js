import HumancareScreen from '../components/HumancareScreen';
import { Screen, TopBar } from '../components/layout';

export default function HumancareRoute() {
    return (
        <Screen>
            <TopBar title="Humancare" />
            <HumancareScreen />
        </Screen>
    );
}
