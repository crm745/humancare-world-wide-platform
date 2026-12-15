import { useRef, useState } from 'react';
import { Image, View } from 'react-native';
import { router } from 'expo-router';
import { useApp } from '../state/AppContext';
import { BackButton, Body, Screen } from '../components/layout';
import { Button, Field, Heading, Text } from '../components/ui';
import { SignupConsents, consentsBody } from '../components/SignupConsents';
import { NationalityPhoneFields } from '../components/NationalityPhone';
import { GenderField } from '../components/GenderField';
import { REGISTER_GENDER_OPTIONS } from '../data/mock';
import { PasswordField } from '../components/widgets';
import { LOGO } from '../data/images';
import { errorText } from '../lib/errorText';
import { apiPost } from '../lib/api';
import { codeStepFrom, setAuthStep } from '../lib/authFlow';
import { INITIAL_PHONE_STATE, dialOf, pickNationality, pickPhoneCountry } from '../lib/phoneCountry';
import { isValidEmail, isValidMobileNumber, isValidNamePart, passwordProblemKey } from '../lib/validators';
import { NeedsInternet } from '../components/network/NeedsInternet';
import { TYPE } from '../theme/typography';

const LOGO_W = 150;
const LOGO_RATIO = 2440 / 1405;

// The sign-up form. Google/Apple buttons live on the Login screen only; someone new who
// uses them finishes on complete-profile.js (gender, nationality, mobile + consents) instead.
export default function Register() {
  const { t, toast } = useApp();
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [gender, setGender] = useState('');
  // Nationality, and the phone's country: its calling code follows the nationality until the
  // person changes the code by hand (see lib/phoneCountry.js).
  const [where, setWhere] = useState(INITIAL_PHONE_STATE);
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  // Set synchronously on the first tap: `busy` only disables the button after the next render, so a quick
  // double tap could otherwise send two sign-ups (and use up two of the server's sign-up attempts).
  const sending = useRef(false);
  const [attempted, setAttempted] = useState(false);
  // The one consent: the Terms and Conditions and the Privacy Policy. Required.
  const [agreed, setAgreed] = useState(false);
  const passwordProblem = password ? passwordProblemKey(password) : null; // a dictionary key, or null
  const passwordError = passwordProblem ? t(passwordProblem) : null;
  const confirmError = confirm && confirm !== password ? t('err_pwd_mismatch') : null;
  const ready = isValidNamePart(firstName) && isValidNamePart(lastName) && gender && where.nationality && isValidMobileNumber(phone, dialOf(where.phoneCountry)) && isValidEmail(email)
    && password && !passwordError && confirm === password && agreed;

  // Creates the account (unverified, password hashed server-side) and texts an OTP;
  // register-otp.js verifies it with the ticket and signs straight in.
  const submit = async () => {
    if (sending.current) return;
    if (!ready) {
      setAttempted(true);
      toast(t('register_fill_all'));
      return;
    }
    sending.current = true;
    setBusy(true);
    try {
      // The backend saves these as proof of consent and refuses sign-up without the two required ones.
      const data = await apiPost('/auth/register', {
        name: `${firstName.trim()} ${lastName.trim()}`, firstName: firstName.trim(), lastName: lastName.trim(), email: email.trim(), mobile: phone.trim(), password,
        countryCode: dialOf(where.phoneCountry), phoneCountry: where.phoneCountry,
        gender, nationality: where.nationality,
        consents: consentsBody(agreed),
      });
      toast(t('change_otp_sent'));
      setAuthStep('register-otp', codeStepFrom(data));
      router.push('/register-otp');
    } catch (err) {
      toast(errorText(err, t));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <Screen bg="bg-white">
      {/* No header strip: the back button is the first thing inside the scrolling page, so it scrolls away with it. */}
      <Body contentClassName="px-[26px] pb-[26px] pt-[26px]">
        <BackButton className="mb-3" />
        {/* The official HumanCare logo, as it is everywhere else in the app: its own proportions, never stretched. The picture already carries the HUMANCARE wordmark. */}
        <Image
          source={LOGO} accessible accessibilityLabel={t('gs_logo_label')} resizeMode="contain"
          style={{ width: LOGO_W, height: LOGO_W / LOGO_RATIO, alignSelf: 'center', marginBottom: 14 }}
        />
        <Heading className="text-center text-[27.5px]">{t('register_title')}</Heading>
        <Text className="mb-7 mt-2.5 text-center text-muted" style={TYPE.lead}>{t('register_sub')}</Text>
        <View className="gap-[18px]">
          <View className="flex-row gap-2.5">
            <Field
              large required className="flex-1" label={t('field_first_name')} placeholder={t('field_first_name')} value={firstName} onChangeText={setFirstName}
              autoCapitalize="words" error={firstName && !isValidNamePart(firstName) ? t('pd_err_first') : undefined}
            />
            <Field
              large required className="flex-1" label={t('field_last_name')} placeholder={t('field_last_name')} value={lastName} onChangeText={setLastName}
              autoCapitalize="words" error={lastName && !isValidNamePart(lastName) ? t('pd_err_last') : undefined}
            />
          </View>
          <GenderField value={gender} onChange={setGender} showError={attempted} options={REGISTER_GENDER_OPTIONS} />
          <NationalityPhoneFields
            nationality={where.nationality} phoneCountry={where.phoneCountry} phone={phone} showErrors={attempted}
            onNationality={(code) => setWhere((s) => pickNationality(s, code))}
            onPhoneCountry={(code) => setWhere((s) => pickPhoneCountry(s, code))}
            onPhone={setPhone}
          />
          <Field
            large required label={t('field_email_address')} placeholder="you@example.com" keyboardType="email-address" autoCapitalize="none" value={email} onChangeText={setEmail}
            error={email && !isValidEmail(email) ? t('change_err_email') : undefined}
          />
          <PasswordField
            required label={t('field_password')} placeholder={t('ph_create_password')} value={password} onChangeText={setPassword}
            error={passwordError} hint={t('pwd_hint')}
          />
          <PasswordField
            required label={t('field_confirm_password')} placeholder={t('ph_reenter_password')} value={confirm} onChangeText={setConfirm}
            error={confirmError}
          />
        </View>
        <SignupConsents value={agreed} onChange={setAgreed} />
        <Button large title={t('register_btn')} dimmed={!ready} loading={busy} needsNetwork onPress={submit} className="mt-[26px]" textClassName="tracking-wide" />
        <NeedsInternet />
        <Text className="mt-6 text-center text-muted" style={TYPE.body}>
          {t('register_login_q')} <Text className="font-inter-bold text-primary" onPress={() => router.push('/login')}>{t('cta_login')}</Text>
        </Text>
      </Body>
    </Screen>
  );
}
