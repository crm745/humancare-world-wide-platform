import { Image, View } from 'react-native';
import { Globe, HeartHandshake, Hospital, Smartphone } from 'lucide-react-native';
import { useApp } from '../state/AppContext';
import { ABOUT_INTRO } from '../data/aboutContent';
import { LOGO } from '../data/images';
import { COLORS } from '../theme/colors';
import { Body, Screen, TopBar } from '../components/layout';
import { Text } from '../components/ui';

const LOGO_WIDTH = 116;
const LOGO_HEIGHT = Math.round(LOGO_WIDTH * (1405 / 2440));

const SECTIONS = [
  { headingKey: 'about_s1_h', Icon: HeartHandshake },
  { headingKey: 'about_s2_h', Icon: Smartphone },
  { headingKey: 'about_s3_h', Icon: Hospital },
  { headingKey: 'about_s4_h', Icon: Globe },
];

// About Us (Profile > About Us): "Story" layout directly on the page background with no watermark or cards.
export default function About() {
  const { t, isRTL } = useApp();

  return (
    <Screen>
      <TopBar title={t('prof_about')} />
      <Body clearSos contentClassName="px-[18px] pt-[14px]">
        {/* Top block: centred official logo and tagline */}
        <View className="items-center pb-[18px]">
          <Image
            source={LOGO}
            resizeMode="contain"
            accessible
            accessibilityRole="image"
            accessibilityLabel="HumanCare World Wide"
            style={{ width: LOGO_WIDTH, height: LOGO_HEIGHT }}
          />
          <Text
            accessibilityRole="header"
            className="mt-[10px] font-inter-black text-[15px] leading-[21px] text-navy text-center"
          >
            {t('about_tagline')}
          </Text>
        </View>

        <View className="h-[1px] bg-line" />

        {/* Four story sections, one per approved paragraph */}
        {SECTIONS.map(({ headingKey, Icon }, i) => {
          const isLast = i === SECTIONS.length - 1;
          return (
            <View key={headingKey}>
              <View className="py-[18px] px-1">
                <View style={{ flexDirection: isRTL ? 'row-reverse' : 'row', alignItems: 'center', gap: 12 }}>
                  <View
                    accessible={false}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    className="w-[38px] h-[38px] rounded-[11px] bg-primary-soft items-center justify-center"
                  >
                    <Icon size={19} color={COLORS.primary} />
                  </View>
                  <View className="flex-1 shrink">
                    <Text
                      accessibilityRole="header"
                      className="font-inter-black text-[16px] leading-[22px] text-navy"
                      style={isRTL ? { textAlign: 'right' } : null}
                    >
                      {t(headingKey)}
                    </Text>
                  </View>
                </View>

                <Text
                  android_hyphenationFrequency="normal"
                  className="mt-[10px] font-inter text-[14px] leading-[21.5px]"
                  style={{ color: '#3A475C', textAlign: 'justify' }}
                  selectable
                >
                  {ABOUT_INTRO.paragraphs[i] ? t(`about_p${i + 1}`) : ''}
                </Text>
              </View>
              {!isLast && <View className="h-[1px] bg-line" />}
            </View>
          );
        })}

        {/* Ensures >= 110 bottom clearance above the floating SOS button */}
        <View style={{ height: 18 }} />
      </Body>
    </Screen>
  );
}
