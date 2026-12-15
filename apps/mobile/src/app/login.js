import { useRef, useState } from 'react';
import { Image, Pressable, View, useWindowDimensions } from 'react-native';
import { router } from 'expo-router';
import { ArrowRight, Building2 } from 'lucide-react-native';
import { useApp } from '../state/AppContext';
import { Body, Screen } from '../components/layout';
import { Button, FieldLabel, Heading, Input, Text } from '../components/ui';
import { PasswordField } from '../components/widgets';
import { CountryCodeField, CountryCodeOverlay } from '../components/CountryCodeDropdown';
import { errorText } from '../lib/errorText';
import { navReplace } from '../lib/nav';
import { apiPost } from '../lib/api';
import { saveTokens } from '../lib/session';
import { postSignInRoute } from '../lib/tokens';
import { codeStepFrom, setAuthStep } from '../lib/authFlow';
import { profileFromUser } from '../lib/profile';
import { useSocialAuth } from '../lib/useSocialAuth';
import { OfflineLine } from '../components/network/OfflineLine';
import { Collapse } from '../components/network/Collapse';
import { AnimatedPressBox } from '../components/AnimatedPressBox';
import { isValidEmail, isValidMobileNumber } from '../lib/validators';
import { LOGO } from '../data/images';
import { AppleMark } from '../components/SocialMarks';
import { NeedsInternet } from '../components/network/NeedsInternet';
import { TYPE } from '../theme/typography';

const LOGO_W = 150;
const LOGO_RATIO = 2440 / 1405;

// The Mobile Login / Email Login switch.
function ModeToggle({ mode, onChange, t }) {
  const size = useWindowDimensions().width < 360 ? 'text-[13.5px]' : 'text-[15px]'; // a small phone: each half is only about 125 wide
  const tab = (key, label) => {
    const on = mode === key;
    return (
      <Pressable
        key={key} onPress={() => onChange(key)} accessibilityRole="tab" accessibilityState={{ selected: on }}
        className={`min-w-0 flex-1 items-center justify-center rounded-full px-2 py-3.5 ${on ? 'bg-primary' : ''}`}
      >
        {/* A long label ("Anmeldung per Mobilnummer") takes two centred lines inside its own half; with a large system font it shrinks rather than break a word or leave the pill. */}
        <Text numberOfLines={2} adjustsFontSizeToFit minimumFontScale={0.8} maxFontSizeMultiplier={1.2} className={`text-center font-inter-bold ${size} ${on ? 'text-white' : 'text-muted'}`}>{label.replace(/-/g, '\u2011') /* "E-Mail" is never split at its hyphen */}</Text>
      </Pressable>
    );
  };
  return (
    <View accessibilityRole="tablist" className="mb-[22px] flex-row gap-1 rounded-full border border-field bg-input p-1">
      {tab('phone', t('login_tab_mobile'))}
      {tab('email', t('login_tab_email'))}
    </View>
  );
}

export default function Login() {
  const { t, toast, setSession, setProfile, isRTL } = useApp();
  // Phone and email used to share one field that guessed which you meant — split into
  // two explicit modes instead, so there's no ambiguity and the country code always
  // has a home next to the number.
  const [mode, setMode] = useState('phone');
  const [phone, setPhone] = useState('');
  const [cc, setCc] = useState('+91');
  const codeAnchor = useRef(null); // the country-code row: the floating list is placed against it
  const [codesOpen, setCodesOpen] = useState(false); // the country-code list under the number field
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [formError, setFormError] = useState(null);
  const [busy, setBusy] = useState(false);

  const valid = mode === 'phone' ? isValidMobileNumber(phone, cc) : isValidEmail(email);
  const ready = valid && password.length > 0;

  // Password first; the backend then texts an OTP to the registered mobile and
  // login-otp.js finishes the sign-in with the ticket it hands back.
  const submit = async () => {
    if (!ready) return;
    setFormError(null);
    setBusy(true);
    try {
      const body = mode === 'phone' ? { mobile: phone.trim(), countryCode: cc, password } : { email: email.trim(), password };
      const data = await apiPost('/auth/login', body);
      setAuthStep('login-otp', codeStepFrom(data, { setup: !!data.needsPasswordSetup }));
      router.push('/login-otp');
    } catch (err) {
      if (err.code === 'invalid_credentials' || err.code === 'account_locked') setFormError(errorText(err, t));
      else toast(errorText(err, t));
    } finally {
      setBusy(false);
    }
  };

  const switchTo = (next) => {
    setMode(next);
    setCodesOpen(false); // switching to e-mail login (and back) starts with the list closed
    setFormError(null);
  };

  // Google / Apple: the response must carry usable credentials before anyone is signed in (saveTokens refuses
  // a missing or empty token and stores and announces nothing), and the profile is read before they are saved.
  const afterSocialLogin = async ({ token, refreshToken, user }, attempt) => {
    const destination = postSignInRoute('patient');
    const profile = user ? profileFromUser(user) : null;
    await saveTokens({ token, refreshToken }, { signIn: true, attempt });
    if (profile) setProfile(profile);
    setSession('patient');
    navReplace(destination);
  };

  const socialButtons = useSocialAuth({ toast, afterSocialLogin, t });

  return (
    <Screen bg="bg-white">
      {/* A touch anywhere on the page closes the country list; it is only heard, so the field that was touched still gets it (and the focus). */}
      <Body contentClassName="justify-center p-[26px]" onTouchStart={() => { if (codesOpen) setCodesOpen(false); }}>
        {codesOpen && mode === 'phone' ? <CountryCodeOverlay anchorRef={codeAnchor} value={cc} onChange={setCc} onClose={() => setCodesOpen(false)} /> : null}
        {/* The official HumanCare logo (its picture already carries the HUMANCARE wordmark), in its own proportions. */}
        <Image
          source={LOGO} accessible accessibilityLabel={t('gs_logo_label')} resizeMode="contain"
          style={{ width: LOGO_W, height: LOGO_W / LOGO_RATIO, alignSelf: 'center', marginBottom: 14 }}
        />
        <Heading className="text-center text-[29.5px]">{t('login_title')}</Heading>
        <Text className="mb-6 mt-2.5 text-center text-muted" style={TYPE.lead}>{t('login_sub_back')}</Text>
        <ModeToggle mode={mode} onChange={switchTo} t={t} />

        {mode === 'phone' ? (
          <>
            <FieldLabel large required>{t('field_mobile_number')}</FieldLabel>
            <CountryCodeField value={cc} onChange={setCc} open={codesOpen} onOpenChange={setCodesOpen} title={t('field_mobile_number')} anchorRef={codeAnchor}>
              <Input large className="flex-1" placeholder={t('field_mobile_number')} value={phone} onChangeText={setPhone} keyboardType="phone-pad" onFocus={() => setCodesOpen(false)} onPressIn={() => setCodesOpen(false)} />
            </CountryCodeField>
            {phone && !valid ? <Text className="mt-1 text-danger" style={TYPE.caption}>{t('err_number_for_country')}</Text> : null}
          </>
        ) : (
          <>
            <FieldLabel large required>{t('field_email_address')}</FieldLabel>
            <Input large placeholder={t('field_email_address')} value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" />
            {email && !valid ? <Text className="mt-1 text-danger" style={TYPE.caption}>{t('change_err_email')}</Text> : null}
          </>
        )}

        <View className="mt-[18px]">
          <PasswordField required label={t('field_password')} placeholder={t('ph_your_password')} value={password} onChangeText={setPassword} />
        </View>
        <View className="mt-2.5 items-end">
          <Text className="font-inter-bold text-[14.5px] text-primary" onPress={() => router.push({ pathname: '/forgot-password', params: { origin: '/login' } })}>
            {t('cta_forgot_password')}
          </Text>
        </View>

        {formError ? <Text className="mt-4 text-center text-danger" style={TYPE.bodySmall}>{formError}</Text> : null}
        <Button large title={t('login_btn')} disabled={!ready} loading={busy} needsNetwork onPress={submit} className={formError ? 'mt-4' : 'mt-[30px]'} />
        <NeedsInternet />
        <Text className="my-[22px] text-center text-[14px] text-faint">{t('login_or')}</Text>
        <View className="gap-2.5">
          {socialButtons.filter((b) => b.key !== 'apple').map(({ key, Mark, onPress, disabled, offline }) => (
            <View key={key}>
              {/* The button fades pale (150 ms) when offline and back when the connection returns; the line under it expands and fades in (180 ms), and the reverse. */}
              <AnimatedPressBox
                faded={!!(offline || disabled)}
                onPress={onPress} disabled={disabled || offline}
                accessibilityRole="button" accessibilityState={offline ? { disabled: true } : undefined} accessibilityHint={offline ? t('net_google_offline') : undefined}
                className="h-12 flex-row items-center justify-center gap-2.5 rounded-xl border-[1.5px] border-field bg-white"
              >
                <Mark />
                <Text className="font-inter-bold text-[14px] text-ink">{t(`continue_with_${key}`)}</Text>
              </AnimatedPressBox>
              <Collapse show={!!offline}><View style={{ paddingTop: 8 }}><OfflineLine text={t('net_google_offline')} /></View></Collapse>
            </View>
          ))}
          {/* Apple Sign-In is not switched on yet: shown, but dimmed and it does nothing. */}
          <View
            accessible accessibilityRole="button" accessibilityState={{ disabled: true }} accessibilityLabel={t('continue_with_apple')}
            className="h-12 flex-row items-center justify-center gap-2.5 rounded-xl border-[1.5px] border-field bg-white opacity-40"
          >
            <AppleMark />
            <Text className="font-inter-bold text-[14px] text-ink">{t('continue_with_apple')}</Text>
          </View>
        </View>
        <Text className="mt-6 text-center text-muted" style={TYPE.body}>
          {t('login_signup_q')}{' '}
          <Text className="font-inter-bold text-primary" onPress={() => router.push('/register')}>{t('cta_signup')}</Text>
        </Text>
        {/* Partner login is switched off for now: shown, but dimmed and it does nothing (like Apple Sign-In above). The corporate login
            screen itself is untouched; this was its only way in. */}
        <View
          accessible accessibilityRole="button" accessibilityState={{ disabled: true }} accessibilityLabel={`${t('login_partner_q')} ${t('login_partner_cta')}`}
          className="mt-5 flex-row items-center gap-3 rounded-2xl border-[1.5px] border-navy bg-white p-3.5 opacity-40"
        >
          <View className="h-11 w-11 items-center justify-center rounded-full bg-primary-soft"><Building2 size={22} color="#0D2340" /></View>
          {/* The question and the button text share a row while they fit; when they do not (a long German word at 360 or 390), the button text
              moves under the question, at the end of the row, instead of running past the card. */}
          <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-3 gap-y-1.5">
            <Text className="font-inter-bold text-[14.5px] text-navy" style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>{t('login_partner_q')}</Text>
            <View className="flex-row items-center gap-1" style={isRTL ? { marginRight: 'auto' } : { marginLeft: 'auto' }}>
              <Text className="font-inter-bold text-[14px] text-navy">{t('login_partner_cta')}</Text>
              <ArrowRight size={16} color="#0D2340" />
            </View>
          </View>
        </View>
      </Body>
    </Screen>
  );
}
