import { View } from 'react-native';
import { useApp } from '../state/AppContext';
import { GENDER_OPTIONS } from '../data/mock';
import { FieldLabel, Text } from './ui';
import { Select } from './widgets';
import { TYPE } from '../theme/typography';

// Gender as a dropdown (Create Account and the Google/Apple step). The list shows the translated
// labels; `value` and `onChange` use the values the API stores ("male", "prefer_not_to_say"...).
// `options`: the values offered (all of GENDER_OPTIONS unless the screen passes its own list; Create Account and the Google/Apple step pass
// REGISTER_GENDER_OPTIONS).
export function GenderField({ value, onChange, showError, options = GENDER_OPTIONS }) {
  const { t } = useApp();
  const labels = options.map((option) => t(`gender_${option}`));
  return (
    <View>
      <FieldLabel large required>{t('field_gender')}</FieldLabel>
      <Select
        large value={value ? t(`gender_${value}`) : ''} options={labels} title={t('field_gender')} placeholder={t('gender_placeholder')}
        onChange={(label) => onChange(options[labels.indexOf(label)])}
      />
      {showError && !value ? <Text className="mt-1 text-danger" style={TYPE.caption}>{t('gender_required')}</Text> : null}
    </View>
  );
}
