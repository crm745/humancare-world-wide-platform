import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { ChevronDown, MapPin } from 'lucide-react-native';
import { DateField } from '../../components/BrandDatePicker';
import { formatLocalDate, todayLocal } from '../../lib/brandDatePicker';
import { genderLabels } from '../../lib/genderLabels';
import { useApp } from '../../state/AppContext';
import {
  DECEASED_RELATIONS, MORTAL_TRANSFERS,
  isMortal,
} from '../../data/mock';
import { displayNameOf, countryDisplay } from '../../lib/countryNames';
import { apiGet } from '../../lib/api';
import { resolveCharterCities } from '../../lib/citySearch';
import { useNetwork } from '../../state/NetworkContext';
import { locationProblems } from '../../lib/locationRules';
import { GROUND_PICKUP_LOCATIONS, isGroundService, pickRequestCountry, pickRequestPhoneCountry } from '../../lib/requestForm';
import { isValidAge, isValidDateString, isValidMobileNumber, isValidName } from '../../lib/validators';
import {
  ORGAN_OTHER, ORGAN_OTHER_MAX, ORGAN_TYPES, TRAVEL_TYPES, clearErrorsForPatch, firstAnchorOnStep, isOrganTransfer, isPrivateCharter, isPrivateCharterAge, organTypePatch, toCityChoice, toManualCity, travelTypePatch,
} from '../../lib/privateCharter';
import { CountryPicker } from '../../components/NationalityPhone';
import { MultilineInput } from '../../components/request/MultilineInput';
import CityField from '../../components/request/CityField';
import { Anchor, RequestFrame } from '../../components/request/RequestFrame';
import { Field, FieldLabel, Input, Text } from '../../components/ui';
import { Select } from '../../components/widgets';
import { TeleStep1 } from '../../components/request/TeleStep1';
import { isTeleService } from '../../lib/teleConsultation';
import { MortalStep1 } from '../../components/request/MortalStep1';
import { isMortalService } from '../../lib/mortalRemains';
import { HomeStep1 } from '../../components/request/HomeStep1';
import { isHomeService } from '../../lib/homeHealthcare';
import { MvtStep1 } from '../../components/request/MvtStep1';
import { isMvtService } from '../../lib/medicalValueTravel';
import { MarineStep1 } from '../../components/request/MarineStep1';
import { isMarineService } from '../../lib/marineMedicalSafety';
import { CorporateStep1 } from '../../components/request/CorporateStep1';
import { isCorporateService } from '../../lib/corporateMedical';

// What the Mortal Remains answers READ in the app's language. Only the shown text: the value stored and sent stays the English one ("Father",
// "domestic"), so nothing the backend compares changes.
const RELATION_LABELS = (t) => Object.fromEntries(DECEASED_RELATIONS.map((r) => [r, t(`rd_rel_${r.toLowerCase()}`)]));
const TRANSFER_LABELS = (t) => Object.fromEntries(MORTAL_TRANSFERS.map((m) => [m, t(`rd_transfer_${m}`)]));


const isNotFuture = (value) => {
  if (!isValidDateString(value)) return false;
  const t = todayLocal();
  return value <= formatLocalDate(t.year, t.month, t.day);
};

function SectionHeading({ children, first }) {
  return <Text className={`font-inter-black text-[17px] text-navy ${first ? '' : 'mt-3'}`}>{children}</Text>;
}

// Step 1 of 3: the patient and the trip. For Mortal Remains the same page asks about the
// deceased instead, in calmer wording. What the person needs, and how to word it, comes on
// the next page.
function GenericStep1() {
  const { t, draft, updateDraft, serverErrors } = useApp();
  const mortal = isMortal(draft.service);
  // Private Charter: the cities are picked from the server's verified list, and the API's own
  // limits apply. Every other service keeps the free-text places.
  const charter = isPrivateCharter(draft.service);
  const ground = isGroundService(draft.service);
  const serverError = (field) => (serverErrors ? serverErrors[field] : undefined);
  // Flips true the first time Continue is tapped while something required is still blank;
  // before that, an untouched required field shows no error (nobody wants red borders on a
  // form they haven't started filling in yet).
  const [attempted, setAttempted] = useState(false);
  const [picking, setPicking] = useState(null); // 'country' | 'phone' | null
  const { isOffline } = useNetwork(); // Continue works offline (this step only collects information); only the verified-city check needs the server

  const organTransfer = isOrganTransfer(draft);
  const problemsFor = (d) => [
    ['name', !isValidName(d.name)],
    ['age', draft.age.trim() === '' || !isValidAge(draft.age) || (charter && !isPrivateCharterAge(draft.age)) || !draft.gender],
    ...(charter ? [['travelType', !draft.travelType]] : []),
    ...(charter && d.travelType === 'organ_transfer' ? [
      ['organType', !ORGAN_TYPES.includes(d.organType)],
      ['organOther', d.organType === ORGAN_OTHER && !String(d.organOther || '').trim()],
    ] : []),
    ...(mortal ? [['relation', !draft.relation], ['deathPlace', !draft.deathPlace.trim()], ['deathDate', !isNotFuture(draft.deathDate)]] : []),
    ['country', !draft.country || (charter && !draft.countryIso)],
    ...(isGroundService(d.service) ? [['pickupLocation', !GROUND_PICKUP_LOCATIONS.includes(d.pickupLocation)]] : []),
    ['location', locationProblems(d, charter, { offline: isOffline }).location !== null],
    ['dest', locationProblems(d, charter, { offline: isOffline }).dest !== null],
    ['phone', !isValidMobileNumber(draft.phone, draft.cc)],
    ['date', !isValidDateString(draft.date)],
    ...(mortal ? [['mortalTransfer', !draft.mortalTransfer]] : []),
  ];
  const firstError = (patch) => problemsFor(patch ? { ...draft, ...patch } : draft).find(([, wrong]) => wrong)?.[0] || null;

  // Private Charter: the backend takes a city only as a verified { geonameId }. A city typed by hand and never picked is matched to the verified
  // list here, when Continue is tapped: if it names exactly one city ("Pune"), that city is used and the text stays as typed; if it names none
  // or several, nothing is guessed and the field asks for a suggestion to be picked.
  // Offline nothing is asked: the typed places are kept as typed (saved in the encrypted draft like everything else) and are matched when the request is submitted, online.
  const prepare = charter ? async () => {
    if (isOffline) return {};
    const patch = await resolveCharterCities(apiGet, draft, toCityChoice);
    if (Object.keys(patch).length) updateDraft(patch);
    return patch;
  } : undefined;

  // Each location field is judged on its own (lib/locationRules.js). A city from another country is a conflict, so it is said at once; the other
  // messages wait for a Continue tap, as the other fields do.
  const locProblems = locationProblems(draft, charter, { offline: isOffline });
  const locationError = (problem, apiField) => {
    if (problem === 'wrong_country') return t('err_wrong_country', { country: countryDisplay(draft.countryIso, draft.country) });
    if (problem && !attempted) return undefined;
    if (problem === 'pick_city') return t('req_pick_city_manual');
    if (problem === 'required') return charter ? t('err_select_city_manual') : t('req_required');
    return charter ? serverError(apiField) : undefined;
  };

  return (
    <RequestFrame
      step={1} firstError={firstError} prepare={prepare} onInvalid={() => setAttempted(true)} onNext={() => router.push('/request/step2')}
      nextKey="req_next_medical" serverAnchor={firstAnchorOnStep(serverErrors, 1)}
    >
      <SectionHeading first>{t(mortal ? 'step1_heading_mortal' : 'step1_heading')}</SectionHeading>
      <Anchor id="name">
        <Field
          required label={t(mortal ? 'field_deceased_name' : 'field_patient_name')} placeholder={mortal ? t('ph_deceased_name') : t('ph_patient_full_name')}
          value={draft.name} onChangeText={(name) => updateDraft({ name })}
          error={(attempted || draft.name) && !isValidName(draft.name) ? t('pd_err_full') : serverError('patientName')}
        />
      </Anchor>
      <Anchor id="age">
        <View className="flex-row gap-2.5">
          <Field
            required className="flex-1" label={t(mortal ? 'field_deceased_age' : 'field_age')} placeholder={t('field_deceased_age')} keyboardType="number-pad" value={draft.age} onChangeText={(age) => updateDraft({ age })}
            error={(attempted || draft.age) && (!draft.age.trim() || !isValidAge(draft.age) || (charter && !isPrivateCharterAge(draft.age))) ? t('err_valid_age') : serverError('patientAge')}
          />
          <View className="flex-1">
            <FieldLabel required>{t('field_gender')}</FieldLabel>
            <Select value={draft.gender} options={['Male', 'Female', 'Other']} onChange={(gender) => updateDraft({ gender })} title={t('field_gender')} labels={genderLabels(t)} keepSize placeholder={t('gender_placeholder')} />
            {attempted && !draft.gender ? <Text className="mt-1 text-[12px] text-danger">{t('req_required')}</Text> : serverError('patientGender') ? <Text className="mt-1 text-[12px] text-danger">{serverError('patientGender')}</Text> : null}
          </View>
        </View>
      </Anchor>
      {charter && (
        <Anchor id="travelType">
          <FieldLabel required>{t('field_travel_type')}</FieldLabel>
          <Select
            value={draft.travelType} options={TRAVEL_TYPES} labels={Object.fromEntries(TRAVEL_TYPES.map((k) => [k, t(`travel_${k}`)]))}
            onChange={(travelType) => updateDraft(travelTypePatch(draft, travelType))} title={t('field_travel_type')} placeholder={t('travel_type_placeholder')}
          />
          {attempted && !draft.travelType ? <Text className="mt-1 text-[12px] text-danger">{t('req_required')}</Text> : serverError('travelType') ? <Text className="mt-1 text-[12px] text-danger">{serverError('travelType')}</Text> : null}
        </Anchor>
      )}
      {charter && organTransfer && (
        <Anchor id="organType">
          <FieldLabel required>Type of Organ</FieldLabel>
          <Select
            value={draft.organType} options={ORGAN_TYPES}
            onChange={(organType) => updateDraft(organTypePatch(organType))}
            title="Type of Organ" placeholder="Select organ or tissue" keepSize
          />
          {attempted && !ORGAN_TYPES.includes(draft.organType)
            ? <Text className="mt-1 text-[12px] text-danger">{t('req_required')}</Text>
            : serverError('organType') ? <Text className="mt-1 text-[12px] text-danger">{serverError('organType')}</Text> : null}
        </Anchor>
      )}
      {charter && organTransfer && draft.organType === ORGAN_OTHER && (
        <Anchor id="organOther">
          <Field
            required label="Specify Organ / Tissue" placeholder="Enter organ or tissue name."
            maxLength={ORGAN_OTHER_MAX} value={draft.organOther}
            onChangeText={(organOther) => updateDraft({ organOther })}
            error={attempted && !String(draft.organOther || '').trim() ? t('req_required') : serverError('organOther')}
          />
        </Anchor>
      )}
      {mortal && (
        <>
          <Anchor id="relation">
            <FieldLabel required>{t('field_relation')}</FieldLabel>
            <Select value={draft.relation} options={DECEASED_RELATIONS} labels={RELATION_LABELS(t)} onChange={(relation) => updateDraft({ relation })} title={t('field_relation')} placeholder={t('ph_select_relation')} />
            {attempted && !draft.relation ? <Text className="mt-1 text-[12px] text-danger">{t('req_required')}</Text> : null}
          </Anchor>
          <Anchor id="deathPlace">
            <Field
              required label={t('field_place_of_death')} placeholder={t('ph_place_of_death')} value={draft.deathPlace} onChangeText={(deathPlace) => updateDraft({ deathPlace })}
              error={attempted && !draft.deathPlace.trim() ? t('req_required') : undefined}
            />
          </Anchor>
          <Anchor id="deathDate">
            <DateField
              required maxDate={todayLocal()} label={t('field_date_of_death')} value={draft.deathDate} onChange={(deathDate) => updateDraft({ deathDate })}
              error={(attempted || draft.deathDate) && !isNotFuture(draft.deathDate) ? t('err_valid_date') : undefined}
            />
          </Anchor>
        </>
      )}
      <Anchor id="country">
        <FieldLabel required>{t('field_country')}</FieldLabel>
        <Pressable
          onPress={() => setPicking('country')} accessibilityRole="button"
          accessibilityLabel={`${t('field_country')}, ${countryDisplay(draft.countryIso, draft.country) || t('ph_select_country')}`}
          className="min-h-[48px] flex-row items-center justify-between gap-2 rounded-[10px] border-[1.5px] border-field bg-input px-3 py-3 active:opacity-80"
        >
          <Text className={`flex-1 text-[15px] ${draft.country ? '' : 'text-faint'}`} numberOfLines={1}>{countryDisplay(draft.countryIso, draft.country) || t('ph_select_country')}</Text>
          <ChevronDown size={16} color="#97A4B8" />
        </Pressable>
        {attempted && !draft.country ? <Text className="mt-1 text-[12px] text-danger">{t('req_required')}</Text> : serverError('country') ? <Text className="mt-1 text-[12px] text-danger">{serverError('country')}</Text> : null}
      </Anchor>
      {ground && (
        <Anchor id="pickupLocation">
          <FieldLabel required>Patient's Pickup Location</FieldLabel>
          <Select
            value={draft.pickupLocation}
            options={GROUND_PICKUP_LOCATIONS}
            onChange={(pickupLocation) => updateDraft({ pickupLocation })}
            title="Patient's Pickup Location"
            placeholder="Select pickup location"
          />
          {attempted && !GROUND_PICKUP_LOCATIONS.includes(draft.pickupLocation)
            ? <Text className="mt-1 text-[12px] text-danger">{t('req_required')}</Text>
            : serverError('pickupLocation') ? <Text className="mt-1 text-[12px] text-danger">{serverError('pickupLocation')}</Text> : null}
        </Anchor>
      )}
      <Anchor id="location">
        {charter ? (
          <CityField
            required label={t('field_origin_city')} testID="origin-city" structured t={t}
            onManual={(text) => updateDraft({ originCity: toManualCity(text, draft.countryIso), location: toManualCity(text, draft.countryIso).label })}
            value={draft.location} city={draft.originCity}
            countryIso={draft.countryIso} countryName={draft.country} restrictToCountry
            // typing again makes it a typed place (manual) until a suggestion is tapped; a tapped suggestion keeps its verified city (and country)
            onChangeText={(location) => updateDraft({ location, originCity: null })}
            onSelect={(city) => updateDraft({ originCity: city, location: city.label })}
            error={locationError(locProblems.location, 'origin')}
          />
        ) : (
          <View>
            <FieldLabel required>{t('field_location')}</FieldLabel>
            <View className="min-h-[96px] flex-row gap-2.5 rounded-[10px] border-[1.5px] border-field bg-input p-3">
              <View className="pt-0.5"><MapPin size={18} color="#97A4B8" strokeWidth={2} /></View>
              <MultilineInput
                testID="current-address-input"
                multiline
                textAlignVertical="top"
                maxLength={191}
                value={draft.location}
                onChangeText={(location) => updateDraft({ location, originCity: null })}
                accessibilityLabel={t('field_location')}
                placeholder={t('ph_current_address')}
                placeholderTextColor="#97A4B8"
                className="min-h-[72px] flex-1 p-0 font-inter text-[15px] leading-[21px] text-ink"
              />
            </View>
            {locationError(locProblems.location, 'origin') ? (
              <Text className="mt-1 text-[12px] text-danger">{locationError(locProblems.location, 'origin')}</Text>
            ) : null}
          </View>
        )}
      </Anchor>
      <Anchor id="dest">
        {ground ? (
          <View>
            <FieldLabel required>{t('field_destination_address')}</FieldLabel>
            <View className="min-h-[96px] flex-row gap-2.5 rounded-[10px] border-[1.5px] border-field bg-input p-3">
              <View className="pt-0.5"><MapPin size={18} color="#97A4B8" strokeWidth={2} /></View>
              <MultilineInput
                testID="destination-address-input"
                multiline
                textAlignVertical="top"
                maxLength={191}
                value={draft.dest}
                onChangeText={(dest) => updateDraft({ dest, destCity: null })}
                accessibilityLabel={t('field_destination_address')}
                placeholder={t('ph_destination_address')}
                placeholderTextColor="#97A4B8"
                className="min-h-[72px] flex-1 p-0 font-inter text-[15px] leading-[21px] text-ink"
              />
            </View>
            {locationError(locProblems.dest, 'destination') ? (
              <Text className="mt-1 text-[12px] text-danger">{locationError(locProblems.dest, 'destination')}</Text>
            ) : null}
          </View>
        ) : (
          <CityField
            required label={t(charter ? 'field_destination_city' : 'field_destination')} testID="destination-city" structured={charter} t={t}
            onManual={(text) => updateDraft({ destCity: toManualCity(text, null), dest: toManualCity(text, null).label })}
            value={draft.dest} city={draft.destCity}
            onChangeText={(dest) => updateDraft({ dest, destCity: null })}
            onSelect={(city) => updateDraft({ destCity: city, dest: city.label })}
            error={locationError(locProblems.dest, 'destination')}
          />
        )}
      </Anchor>
      <Anchor id="phone">
        <FieldLabel required>{t('field_contact_number')}</FieldLabel>
        <View className="flex-row gap-2">
          <Pressable
            onPress={() => setPicking('phone')} accessibilityRole="button"
            accessibilityLabel={`${t('phone_country_code_label')}, ${displayNameOf(draft.phoneCountry)} ${draft.cc}`}
            className="min-h-[48px] min-w-[96px] flex-row items-center justify-center gap-1 rounded-[10px] border-[1.5px] border-field bg-input px-3 active:opacity-80"
          >
            <Text className="text-[13px]">{draft.phoneCountry} {draft.cc}</Text>
            <ChevronDown size={16} color="#97A4B8" />
          </Pressable>
          <Input className="flex-1" placeholder={t('ph_enter_number')} keyboardType="phone-pad" value={draft.phone} onChangeText={(phone) => updateDraft({ phone })} />
        </View>
        {(attempted || draft.phone) && !isValidMobileNumber(draft.phone, draft.cc) ? <Text className="mt-1 text-[12px] text-danger">{draft.phone ? t('err_number_for_country') : t('req_required')}</Text> : serverError('patientContact') ? <Text className="mt-1 text-[12px] text-danger">{serverError('patientContact')}</Text> : null}
      </Anchor>
      <Anchor id="date">
        <DateField
          required minDate={todayLocal()} label={t(mortal ? 'field_transfer_date' : 'field_preferred_date')} value={draft.date} onChange={(date) => updateDraft({ date })}
          error={(attempted || draft.date) && !isValidDateString(draft.date) ? t('err_valid_date') : serverError('preferredDate')}
        />
      </Anchor>
      {mortal && (
        <Anchor id="mortalTransfer">
          <FieldLabel required>{t('field_mortal_transfer')}</FieldLabel>
          <Select
            value={draft.mortalTransfer} options={MORTAL_TRANSFERS} labels={TRANSFER_LABELS(t)}
            onChange={(mortalTransfer) => updateDraft({ mortalTransfer })} title={t('field_mortal_transfer')} placeholder={t('ph_mortal_transfer')}
          />
          {attempted && !draft.mortalTransfer ? <Text className="mt-1 text-[12px] text-danger">{t('req_required')}</Text> : null}
        </Anchor>
      )}
      <CountryPicker
        visible={picking === 'country'} title={t('field_country')} selected={draft.countryIso}
        onPick={(code) => { setPicking(null); updateDraft(pickRequestCountry(draft, code)); }} onClose={() => setPicking(null)}
      />
      <CountryPicker
        visible={picking === 'phone'} title={t('phone_country_code_label')} selected={draft.phoneCountry}
        onPick={(code) => { setPicking(null); updateDraft(pickRequestPhoneCountry(draft, code)); }} onClose={() => setPicking(null)}
      />
    </RequestFrame>
  );
}

// Teleconsultation ("tele"), Mortal Remains ("mortal") and Home Healthcare ("homecare") have their own Step 1 (components/request/TeleStep1.js, MortalStep1.js,
// HomeStep1.js); every other service keeps the page above, unchanged.
export default function RequestStep1() {
  const { draft } = useApp();
  if (isCorporateService(draft.service)) return <CorporateStep1 />;
  if (isHomeService(draft.service)) return <HomeStep1 />;
  if (isMvtService(draft.service)) return <MvtStep1 />;
  if (isMarineService(draft.service)) return <MarineStep1 />;
  if (isMortalService(draft.service)) return <MortalStep1 />;
  return isTeleService(draft.service) ? <TeleStep1 /> : <GenericStep1 />;
}
