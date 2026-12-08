import { View } from 'react-native';
import { useApp } from '../state/AppContext';
import { Consent } from './ui';
import { LinkedSentence } from './LinkedSentence';

// The one sign-up consent, shared by the sign-up form and the Google/Apple "complete your
// profile" screen so both show the same wording: agreeing to the Terms and Conditions and the
// Privacy Policy (both links open their page). It is required. Changing this text means bumping
// CONSENT_VERSION in the backend's auth.controller.js. The words are the dictionary's consent_signup (the English
// text is unchanged); each language places the two links where its word order needs them.
// `value` is true once the box is ticked.
export function SignupConsents({ value, onChange }) {
  const { t } = useApp();
  return (
    <View className="mt-[18px]">
      <Consent on={value} onToggle={() => onChange(!value)}>
        <LinkedSentence
          className="text-[13.5px] leading-5 text-muted"
          text={t('consent_signup')}
          links={{ terms: { label: t('register_terms_link'), path: '/terms' }, privacy: { label: t('privacy_title'), path: '/privacy' } }}
        />
      </Consent>
    </View>
  );
}

// What the backend expects under `consents`: only what was shown and agreed to.
export function consentsBody(agreed) {
  return { termsPrivacy: agreed };
}
