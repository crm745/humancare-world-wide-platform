import { useState } from 'react';
import { Pressable } from 'react-native';
import { ChevronDown } from 'lucide-react-native';
import { useApp } from '../../state/AppContext';
import { countryDisplay } from '../../lib/countryNames';
import { isValidDestinationCountry, pickDestinationCountry } from '../../lib/destinationCountry';
import { CountryPicker } from '../NationalityPhone';
import { Anchor } from './RequestFrame';
import { FieldLabel, Text } from '../ui';

// "Destination Country" on Step 1, placed immediately above the Destination Location of the three services that ask it (Ground Ambulance, Medical Value Travel, Marine). It is the same
// country picker and the same look as the origin Country field. Required: its error shows after Continue was tapped (`attempted`); `serverError` is the server's own refusal of the field,
// when the form shows those. Picking a country sets only this field (never the contact number's calling code). The anchor id lets "Continue" scroll to it when it is the first wrong field.
// Only those three Step 1 pages render this component (the Ground Ambulance page by its exact service key); no other service's form contains it.
export function DestinationCountryField({ attempted, serverError }) {
  const { t, draft, updateDraft } = useApp();
  const [picking, setPicking] = useState(false);
  const wrong = !isValidDestinationCountry(draft);
  const shown = countryDisplay(draft.destCountryIso, draft.destCountry);
  return (
    <Anchor id="destCountry">
      <FieldLabel required>{t('field_destination_country')}</FieldLabel>
      <Pressable
        onPress={() => setPicking(true)} accessibilityRole="button" accessibilityLabel={`${t('field_destination_country')}, ${shown || t('ph_select_country')}`}
        className="min-h-[48px] flex-row items-center justify-between gap-2 rounded-[10px] border-[1.5px] border-field bg-input px-3 py-3 active:opacity-80"
      >
        <Text className={`flex-1 text-[15px] ${shown ? '' : 'text-faint'}`} numberOfLines={1}>{shown || t('ph_select_country')}</Text>
        <ChevronDown size={16} color="#97A4B8" />
      </Pressable>
      {attempted && wrong ? <Text className="mt-1 text-[12px] text-danger">{t('err_destination_country')}</Text>
        : serverError ? <Text className="mt-1 text-[12px] text-danger">{serverError}</Text> : null}
      <CountryPicker
        visible={picking} title={t('field_destination_country')} selected={draft.destCountryIso}
        onPick={(code) => { setPicking(false); updateDraft(pickDestinationCountry(code)); }} onClose={() => setPicking(false)}
      />
    </Anchor>
  );
}
