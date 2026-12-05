import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { ChevronDown } from 'lucide-react-native';
import { useApp } from '../../state/AppContext';
import { countryDisplay, displayNameOf } from '../../lib/countryNames';
import { locationProblems } from '../../lib/locationRules';
import { toManualCity, destCountryPickPatch } from '../../lib/privateCharter';
import { CountryPicker } from '../NationalityPhone';
import { Anchor } from './RequestFrame';
import CityField from './CityField';
import { FieldLabel, Text } from '../ui';

// The trip section of the Private Charter Air Ambulance form (Step 1), below the Origin Country selector (the patient's existing Country field in step1.js, labelled "Origin Country"):
// Origin City, then Destination Country → Destination City.
//
//   - The Origin City is searched and validated within the existing patient/origin country (draft.countryIso); changing that country (step1.js) clears only the Origin City.
//   - The Destination Country is its own selector; changing it clears only the Destination City and its typed text. Neither touches the patient country or the phone code.
//   - Each City is searched within ITS country (the server filters: GET /geo/cities?country=XX), and a city of another country is a conflict.
//   - A city typed by hand ("Use ...") is kept with the country of its own field; it is never given a GeoNames id.
// Every other service's Step 1 is untouched (step1.js shows this component for Private Charter only).

// A country picker row (the patient Country's look): the chosen country's name, or the placeholder; tapping it opens the searchable country list.
function CountryRow({ label, iso, placeholder, onOpen, error }) {
  const shown = (iso && countryDisplay(iso, displayNameOf(iso))) || '';
  return (
    <View>
      <FieldLabel required>{label}</FieldLabel>
      <Pressable
        onPress={onOpen} accessibilityRole="button" accessibilityLabel={`${label}, ${shown || placeholder}`}
        className="min-h-[48px] flex-row items-center justify-between gap-2 rounded-[10px] border-[1.5px] border-field bg-input px-3 py-3 active:opacity-80"
      >
        <Text className={`flex-1 text-[15px] ${shown ? '' : 'text-faint'}`} numberOfLines={1}>{shown || placeholder}</Text>
        <ChevronDown size={16} color="#97A4B8" />
      </Pressable>
      {error ? <Text className="mt-1 text-[12px] text-danger">{error}</Text> : null}
    </View>
  );
}

export default function CharterTripFields({ attempted, serverError, offline }) {
  const { t, draft, updateDraft } = useApp();
  const [picking, setPicking] = useState(false);

  // A draft saved before Destination Country existed: a destination city already picked from GeoNames supplies its country, once, while it is empty.
  useEffect(() => {
    if (!draft.destCountryIso && draft.destCity && !draft.destCity.manual && draft.destCity.countryCode) updateDraft({ destCountryIso: draft.destCity.countryCode });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- updateDraft is the context setter; only these answers decide whether anything is prefilled
  }, [draft.destCountryIso, draft.destCity]);

  const pickDest = (code) => {
    setPicking(false);
    const patch = destCountryPickPatch(draft, code); // changing the country clears only the Destination City; see lib/privateCharter.js
    if (patch) updateDraft(patch);
  };

  // Each city field is judged on its own (lib/locationRules.js). A city from another country is said at once; the other messages wait for a Continue tap.
  const problems = locationProblems(draft, true, { offline });
  const cityError = (problem, apiField, iso) => {
    if (problem === 'wrong_country') return t('err_wrong_country', { country: displayNameOf(iso) });
    if (problem && !attempted) return undefined;
    if (problem === 'pick_city') return t('req_pick_city_manual');
    if (problem === 'required') return t('err_select_city_manual');
    return serverError(apiField);
  };

  const origin = draft.countryIso; // the patient's existing country field IS the Origin Country
  const dest = draft.destCountryIso;
  return (
    <>
      <Anchor id="location">
        <CityField
          required label={t('field_origin_city')} testID="origin-city" structured t={t}
          onManual={(text) => updateDraft({ originCity: toManualCity(text, origin), location: toManualCity(text, origin).label })}
          value={draft.location} city={draft.originCity}
          countryIso={origin} countryName={draft.country || (origin ? displayNameOf(origin) : '')} restrictToCountry
          searchCountry={origin} needsCountryHint={origin ? '' : t('city_select_country_first')}
          // typing again makes it a typed place (manual) until a suggestion is tapped; a tapped suggestion keeps its verified city (and country)
          onChangeText={(location) => updateDraft({ location, originCity: null })}
          onSelect={(city) => updateDraft({ originCity: city, location: city.label })}
          error={cityError(problems.location, 'origin', origin)}
        />
      </Anchor>
      <Anchor id="destCountry">
        <CountryRow
          label={t('field_destination_country')} iso={dest} placeholder={t('ph_select_country')} onOpen={() => setPicking(true)}
          error={attempted && !dest ? t('req_required') : serverError('destinationCountry')}
        />
      </Anchor>
      <Anchor id="dest">
        <CityField
          required label={t('field_destination_city')} testID="destination-city" structured t={t}
          onManual={(text) => updateDraft({ destCity: toManualCity(text, dest), dest: toManualCity(text, dest).label })}
          value={draft.dest} city={draft.destCity}
          countryIso={dest} countryName={dest ? displayNameOf(dest) : ''} restrictToCountry
          searchCountry={dest} needsCountryHint={dest ? '' : t('city_select_country_first')}
          onChangeText={(value) => updateDraft({ dest: value, destCity: null })}
          onSelect={(city) => updateDraft({ destCity: city, dest: city.label })}
          error={cityError(problems.dest, 'destination', dest)}
        />
      </Anchor>
      <CountryPicker visible={picking} title={t('field_destination_country')} selected={dest} onPick={pickDest} onClose={() => setPicking(false)} />
    </>
  );
}
