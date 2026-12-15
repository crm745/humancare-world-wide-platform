import { useRef, useState } from 'react';
import { View } from 'react-native';
import { Redirect, router } from 'expo-router';
import { useApp } from '../state/AppContext';
import { BackButton, Body, Screen } from '../components/layout';
import { Button, Field, Heading, Text } from '../components/ui';
import { NationalityPhoneFields } from '../components/NationalityPhone';
import { GenderField } from '../components/GenderField';
import { REGISTER_GENDER_OPTIONS } from '../data/mock';
import { SignupConsents, consentsBody } from '../components/SignupConsents';
import { errorText } from '../lib/errorText';
import { apiPost } from '../lib/api';
import { codeStepFrom, getAuthStep, setAuthStep } from '../lib/authFlow';
import { INITIAL_PHONE_STATE, dialOf, pickNationality, pickPhoneCountry } from '../lib/phoneCountry';
import { isValidMobileNumber, isValidName, isValidNamePart } from '../lib/validators';
import { NeedsInternet } from '../components/network/NeedsInternet';
import { TYPE } from '../theme/typography';

// Sign-up for someone new who tapped Google/Apple on the Login screen: a short step for what
// the provider cannot give us (gender, nationality, mobile number) and the consents. The name
// and email the provider already gave are not asked for again; the name is only asked when the
// provider sent none (Apple lets people hide it). The mobile code on register-otp.js finishes
// the account and lands on Home. No password: they sign in with Google/Apple.
export default function CompleteProfile() {
  const { t, toast } = useApp();
  const [step] = useState(() => getAuthStep('social-signup'));
  const nameKnown = isValidName(step?.name);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [gender, setGender] = useState('');
  const [where, setWhere] = useState(INITIAL_PHONE_STATE);
  const [phone, setPhone] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  // Set on the first tap, before the re-render that disables the button: a double tap sends one sign-up, not two.
  const sending = useRef(false);
  const [attempted, setAttempted] = useState(false);
  if (!step) return <Redirect href="/login" />;

  const name = nameKnown ? step.name.trim() : '';
  const ready = (nameKnown || (isValidNamePart(firstName) && isValidNamePart(lastName))) && gender && where.nationality && isValidMobileNumber(phone, dialOf(where.phoneCountry)) && agreed;

  const submit = async () => {
    if (sending.current) return;
    if (!ready) {
      setAttempted(true);
      toast(t('complete_fill_all'));
      return;
    }
    sending.current = true;
    setBusy(true);
    try {
      const data = await apiPost('/auth/social/register', {
        signupTicket: step.signupTicket, mobile: phone.trim(),
        ...(nameKnown ? { name } : { firstName: firstName.trim(), lastName: lastName.trim() }),
        countryCode: dialOf(where.phoneCountry), phoneCountry: where.phoneCountry,
        gender, nationality: where.nationality,
        consents: consentsBody(agreed),
      });
      toast(t('change_otp_sent'));
      setAuthStep('register-otp', codeStepFrom(data));
      router.push('/register-otp');
    } catch (err) {
      toast(errorText(err, t));
      // The 15-minute sign-up ticket ran out: start again from the Google/Apple button.
      if (err.code === 'ticket_invalid') router.replace('/login');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <Screen bg="bg-white">
      <View className="px-[26px] pt-[26px]"><BackButton /></View>
      <Body contentClassName="px-[26px] pb-[26px] pt-5">
        <Heading className="text-center text-[27.5px]">{t('complete_profile_title')}</Heading>
        <Text className="mt-2.5 text-center text-muted" style={TYPE.lead}>{t('complete_profile_sub')}</Text>
        {nameKnown ? (
          <View className="mb-7 mt-4 rounded-xl bg-input px-4 py-3">
            <Text className="text-center text-muted" style={TYPE.bodySmall}>{t('complete_profile_signing_as').replace('{name}', name)}</Text>
            <Text className="mt-0.5 text-center text-faint" style={TYPE.bodySmall} numberOfLines={1}>{step.email}</Text>
          </View>
        ) : <View className="mb-7" />}
        <View className="gap-[18px]">
          {!nameKnown && (
            <View className="flex-row gap-2.5">
              <Field
                large required className="flex-1" label={t('field_first_name')} placeholder={t('field_first_name')} value={firstName} onChangeText={setFirstName}
                autoCapitalize="words" error={(attempted || firstName) && !isValidNamePart(firstName) ? t('pd_err_first') : undefined}
              />
              <Field
                large required className="flex-1" label={t('field_last_name')} placeholder={t('field_last_name')} value={lastName} onChangeText={setLastName}
                autoCapitalize="words" error={(attempted || lastName) && !isValidNamePart(lastName) ? t('pd_err_last') : undefined}
              />
            </View>
          )}
          <GenderField value={gender} onChange={setGender} showError={attempted} options={REGISTER_GENDER_OPTIONS} />
          <NationalityPhoneFields
            nationality={where.nationality} phoneCountry={where.phoneCountry} phone={phone} showErrors={attempted}
            onNationality={(code) => setWhere((s) => pickNationality(s, code))}
            onPhoneCountry={(code) => setWhere((s) => pickPhoneCountry(s, code))}
            onPhone={setPhone}
          />
        </View>
        <SignupConsents value={agreed} onChange={setAgreed} />
        <Button large title={t('send_otp_btn')} dimmed={!ready} loading={busy} needsNetwork onPress={submit} className="mt-[26px]" />
        <NeedsInternet />
      </Body>
    </Screen>
  );
}
