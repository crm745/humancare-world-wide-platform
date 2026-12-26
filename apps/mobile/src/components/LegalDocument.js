import { Image, View, useWindowDimensions } from 'react-native';
import { useApp } from '../state/AppContext';
import { LOGO } from '../data/images';
import { useOpenLink } from '../lib/useOpenLink';
import { Body, Screen, TopBar } from './layout';
import { Text } from './ui';

// Centered, non-interactive HWW background watermark shared by legal and About screens.
export function PageWatermark() {
  const { width } = useWindowDimensions();
  const watermarkWidth = Math.min(300, Math.max(240, Math.round(width * 0.65)));
  const watermarkHeight = Math.round(watermarkWidth * (1405 / 2440));

  return (
    <View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 0,
      }}
    >
      <Image
        source={LOGO}
        resizeMode="contain"
        accessible={false}
        style={{ width: watermarkWidth, height: watermarkHeight, opacity: 0.09 }}
      />
    </View>
  );
}

// Shared legal document screen for Terms & Conditions and Privacy Policy.
export function LegalDocument({ titleKey, sections, email = 'support@humancareworldwide.com' }) {
  const { t, isRTL } = useApp();
  const open = useOpenLink();

  return (
    <Screen>
      <TopBar title={t(titleKey)} />
      <View className="flex-1">
        <PageWatermark />

        <Body clearSos contentClassName="px-[18px] pt-4 pb-4">
          {sections.map(([headingKey, bodyKey], i) => (
            <View key={headingKey} className={i === 0 ? '' : 'mt-4'}>
              <Text
                accessibilityRole="header"
                className="font-inter-black text-[15px] leading-[21px] text-navy"
                style={{ textAlign: isRTL ? 'right' : 'left' }}
              >
                {`${i + 1}. ${t(headingKey)}`}
              </Text>
              <Text
                className="mt-[6px] font-inter text-[14px] leading-[21.5px]"
                style={{ color: '#3A475C', textAlign: isRTL ? 'right' : 'left' }}
              >
                {t(bodyKey)}
                {i === sections.length - 1 ? ' ' : ''}
                {i === sections.length - 1 && (
                  <>
                    <Text
                      accessibilityRole="link"
                      onPress={() => open(`mailto:${email}`)}
                      className="font-inter-semibold text-[14px] leading-[21.5px] text-primary"
                    >
                      {email}
                    </Text>
                    {'.'}
                  </>
                )}
              </Text>
            </View>
          ))}
        </Body>
      </View>
    </Screen>
  );
}
