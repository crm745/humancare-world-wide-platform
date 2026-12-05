import { useState } from 'react';
import { Platform, Pressable, View } from 'react-native';
import { router } from 'expo-router';
import DateTimePicker from '@react-native-community/datetimepicker';
import { Calendar, ChevronDown } from 'lucide-react-native';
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
import { isGroundService, pickRequestCountry, pickRequestPhoneCountry } from '../../lib/requestForm';
import { patientRelationshipProblem } from '../../lib/patientRelationship';
import { isValidAge, isValidDateString, isValidMobileNumber, isValidName } from '../../lib/validators';
import { isPrivateCharter, isPrivateCharterAge, originCityResetPatch, firstAnchorOnStep, toCityChoice, toManualCity, travelTypePatch, TRAVEL_TYPES } from '../../lib/privateCharter';
import { CountryPicker } from '../../components/NationalityPhone';
import CityField from '../../components/request/CityField';
import CharterTripFields from '../../components/request/CharterTripFields';
import { Anchor, RequestFrame } from '../../components/request/RequestFrame';
import { PatientRelationshipField } from '../../components/request/PatientRelationshipField';
import { DestinationCountryField } from '../../components/request/DestinationCountryField';
import { destinationCountryProblem } from '../../lib/destinationCountry';
import { Field, FieldLabel, Input, Text } from '../../components/ui';
import { Select, Sheet } from '../../components/widgets';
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


function dateStringToObj(value) {
  if (value && isValidDateString(value)) {
    const [y, m, d] = value.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  return new Date();
}
function dateObjToString(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// A transfer can't be scheduled for a date that's already passed; a date of death
// (`past` fields) can't be in the future.
const TODAY = new Date();
TODAY.setHours(0, 0, 0, 0);
const isNotFuture = (value) => isValidDateString(value) && value <= dateObjToString(new Date());

// Replaces free-typed "YYYY-MM-DD" (easy to fumble mid-emergency — "20/11/2026"
// trips the validator) with a native calendar. Android shows its own picker dialog
// on demand; iOS has no built-in dialog chrome for the spinner, so that one is
// wrapped in the existing Sheet component with a Done button.
// @react-native-community/datetimepicker is native-only (no web implementation at
// all), so on web its spinner silently renders nothing — just an empty sheet. The
// browser already has a perfectly good native date input, so we use that there
// instead of pulling in a whole separate calendar-widget dependency just for web.
function WebDateField({ label, required, value, onChange, error, past }) {
  return (
    <View>
      <FieldLabel required={required}>{label}</FieldLabel>
      {/* eslint-disable-next-line react/no-unknown-property -- plain DOM <input>, web-only branch */}
      <input
        type="date"
        required={required}
        value={value || ''}
        min={past ? undefined : dateObjToString(TODAY)}
        max={past ? dateObjToString(TODAY) : undefined}
        onChange={(e) => onChange(e.target.value)}
        style={{
          width: '100%',
          boxSizing: 'border-box',
          borderRadius: 10,
          border: '1.5px solid #E1E7F0',
          background: '#F7F9FC',
          padding: '12px',
          fontSize: 15,
          color: value ? '#17233D' : '#97A4B8',
          fontFamily: 'inherit',
        }}
      />
      {error ? <Text className="mt-1 text-[12px] text-danger">{error}</Text> : null}
    </View>
  );
}

function DateField({ label, required, value, onChange, error, past }) {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  const limits = past ? { maximumDate: TODAY } : { minimumDate: TODAY };

  if (Platform.OS === 'web') {
    return <WebDateField label={label} required={required} value={value} onChange={onChange} error={error} past={past} />;
  }

  const handleAndroidChange = (event, selected) => {
    setOpen(false);
    if (event.type === 'dismissed' || !selected) return;
    onChange(dateObjToString(selected));
  };

  return (
    <View>
      <FieldLabel required={required}>{label}</FieldLabel>
      <Pressable
        onPress={() => setOpen(true)}
        className="flex-row items-center justify-between gap-1 rounded-[10px] border-[1.5px] border-field bg-input px-3 py-3"
      >
        <Text className={`text-[15px] ${value ? 'text-ink' : 'text-faint'}`}>{value || t('ph_select_date')}</Text>
        <Calendar size={16} color="#97A4B8" />
      </Pressable>
      {error ? <Text className="mt-1 text-[12px] text-danger">{error}</Text> : null}

      {Platform.OS === 'android' && open && (
        <DateTimePicker value={dateStringToObj(value)} mode="date" {...limits} onChange={handleAndroidChange} />
      )}

      {Platform.OS !== 'android' && (
        <Sheet visible={open} onClose={() => setOpen(false)} title={label}>
          <DateTimePicker
            value={dateStringToObj(value)}
            mode="date"
            display="spinner"
            {...limits}
            onChange={(_event, selected) => selected && onChange(dateObjToString(selected))}
          />
          <Pressable onPress={() => setOpen(false)} className="mt-4 items-center rounded-xl bg-primary py-3.5">
            <Text className="font-inter-bold text-[15px] text-white">Done</Text>
          </Pressable>
        </Sheet>
      )}
    </View>
  );
}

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
  // Relationship to Patient: Ground Ambulance ONLY, by its exact service key. Private Charter and Commercial Airline share this page and never ask it.
  const ground = isGroundService(draft.service);
  // Ground Ambulance only: the existing Country is called Origin Country, and a Destination Country goes above the destination place. Every other service on this page keeps its labels and fields.
  // Private Charter does the same: its one country selector IS the Origin Country, and its Destination Country is in components/request/CharterTripFields.js.
  const countryLabel = t(ground || charter ? 'field_origin_country' : 'field_country');
  const serverError = (field) => (serverErrors ? serverErrors[field] : undefined);
  // Flips true the first time Continue is tapped while something required is still blank;
  // before that, an untouched required field shows no error (nobody wants red borders on a
  // form they haven't started filling in yet).
  const [attempted, setAttempted] = useState(false);
  const [picking, setPicking] = useState(null); // 'country' | 'phone' | null
  const { isOffline } = useNetwork(); // Continue works offline (this step only collects information); only the verified-city check needs the server

  // What is wrong, in page order. The first one is where the page scrolls to.
  const problemsFor = (d) => [
    ['name', !isValidName(d.name)],
    ['age', draft.age.trim() === '' || !isValidAge(draft.age) || (charter && !isPrivateCharterAge(draft.age)) || !draft.gender],
    ...(charter ? [['travelType', !draft.travelType]] : []),
    ...(mortal ? [['relation', !draft.relation], ['deathPlace', !draft.deathPlace.trim()], ['deathDate', !isNotFuture(draft.deathDate)]] : []),
    ...(ground ? [['patientRelationship', patientRelationshipProblem(d)]] : []),
    ['country', !draft.country || (charter && !draft.countryIso)],
    ['location', locationProblems(d, charter, { offline: isOffline }).location !== null],
    ...(charter ? [['destCountry', !d.destCountryIso]] : []),
    ...(ground ? [['destCountry', destinationCountryProblem(d)]] : []),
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
              required past label={t('field_date_of_death')} value={draft.deathDate} onChange={(deathDate) => updateDraft({ deathDate })}
              error={(attempted || draft.deathDate) && !isNotFuture(draft.deathDate) ? t('err_valid_date') : undefined}
            />
          </Anchor>
        </>
      )}
      {ground && <PatientRelationshipField attempted={attempted} serverError={serverError('patientRelationship')} />}
      <Anchor id="country">
        <FieldLabel required>{countryLabel}</FieldLabel>
        <Pressable
          onPress={() => setPicking('country')} accessibilityRole="button"
          accessibilityLabel={`${countryLabel}, ${countryDisplay(draft.countryIso, draft.country) || t('ph_select_country')}`}
          className="min-h-[48px] flex-row items-center justify-between gap-2 rounded-[10px] border-[1.5px] border-field bg-input px-3 py-3 active:opacity-80"
        >
          <Text className={`flex-1 text-[15px] ${draft.country ? '' : 'text-faint'}`} numberOfLines={1}>{countryDisplay(draft.countryIso, draft.country) || t('ph_select_country')}</Text>
          <ChevronDown size={16} color="#97A4B8" />
        </Pressable>
        {attempted && !draft.country ? <Text className="mt-1 text-[12px] text-danger">{t('req_required')}</Text> : serverError('country') ? <Text className="mt-1 text-[12px] text-danger">{serverError('country')}</Text> : null}
      </Anchor>
      {charter ? <CharterTripFields attempted={attempted} serverError={serverError} offline={isOffline} /> : null}
      {!charter && (<>
      <Anchor id="location">
        <CityField
          required label={t(charter ? 'field_origin_city' : 'field_location')} testID="origin-city" structured={charter} t={t} placeholderKey={ground ? 'ph_city' : undefined}
          onManual={(text) => updateDraft({ originCity: toManualCity(text, draft.countryIso), location: toManualCity(text, draft.countryIso).label })}
          value={draft.location} city={draft.originCity}
          countryIso={draft.countryIso} countryName={draft.country} restrictToCountry
          // typing again makes it a typed place (manual) until a suggestion is tapped; a tapped suggestion keeps its verified city (and country)
          onChangeText={(location) => updateDraft({ location, originCity: null })}
          onSelect={(city) => updateDraft({ originCity: city, location: city.label })}
          error={locationError(locProblems.location, 'origin')}
        />
      </Anchor>
      {ground && <DestinationCountryField attempted={attempted} serverError={serverError('destinationCountry')} />}
      <Anchor id="dest">
        <CityField
          required label={t(charter ? 'field_destination_city' : ground ? 'field_destination_location' : 'field_destination')} testID="destination-city" structured={charter} t={t} placeholderKey={ground ? 'ph_city' : undefined}
          onManual={(text) => updateDraft({ destCity: toManualCity(text, null), dest: toManualCity(text, null).label })}
          value={draft.dest} city={draft.destCity}
          onChangeText={(dest) => updateDraft({ dest, destCity: null })}
          onSelect={(city) => updateDraft({ destCity: city, dest: city.label })}
          error={locationError(locProblems.dest, 'destination')}
        />
      </Anchor>
      </>)}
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
          required label={t(mortal ? 'field_transfer_date' : 'field_preferred_date')} value={draft.date} onChange={(date) => updateDraft({ date })}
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
        visible={picking === 'country'} title={countryLabel} selected={draft.countryIso}
        onPick={(code) => { setPicking(null); updateDraft({ ...pickRequestCountry(draft, code), ...(charter ? originCityResetPatch(draft, code) : {}) }); }} onClose={() => setPicking(null)}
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
