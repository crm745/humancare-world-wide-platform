import { useEffect, useRef, useState } from 'react';
import { Linking, Pressable, ScrollView, View } from 'react-native';
import { useApp } from '../../state/AppContext';
import { apiGet } from '../../lib/api';
import { useRetryOnRestore } from '../../lib/useRetryOnRestore';
import { useNetwork } from '../../state/NetworkContext';
import {
  GEONAMES_ATTRIBUTION_FALLBACK, SEARCH_DEBOUNCE_MS, describeCityError, normaliseCityText, searchCitiesCached, searchableQuery,
} from '../../lib/citySearch';
import { isManualCityName, toCityChoice } from '../../lib/privateCharter';
import { suggestionsFor } from '../../lib/locationRules';
import { cityErrorText, cityNoMatchText } from '../../lib/cityMessages';
import { countryDisplay } from '../../lib/countryNames';
import { placeDisplay } from '../../lib/cityNames';
import { FieldLabel, Input, Text } from '../ui';
import { Spinner } from '../Spinner';
import { useListMaxHeight, useReveal } from '../keyboard';
import { WRAP } from './DetailsParts';
import { COLORS } from '../../theme/colors';

// A city (or place) typed into the field, with suggestions in a compact dropdown right under it. No modal, no separate screen.
//
//   - The person types; whatever they type is kept exactly as typed (`value`, reported by onChangeText). Nothing is ever replaced for them.
//   - From two letters on, matching cities from the server's verified list (GeoNames, via GET /geo/cities, the same search as before) are
//     listed under the field. Tapping one fills the field with it and closes the list (onSelect receives { geonameId, name, label, countryCode }).
//   - The list closes when the field loses focus (a tap anywhere else, or another field) and opens again when the field is focused.
//   - `countryIso` / `countryName` / `restrictToCountry`: when the field is held to the form's country, only the suggestions of that country are listed
//     (a city of another country cannot be picked), and the empty message says which country was searched. Typed text is never filtered.
//   - `structured` (Private Charter): `city` holds the chosen city; typing again clears it (the form clears it in onChangeText) until another is
//     chosen. A city is chosen by tapping a GeoNames suggestion, or, when GeoNames has no match, by tapping the explicit "Use “<text>”" option
//     (`onManual`): the typed name is then kept as a manual city (no GeoNames id). Without `structured` (every other service) the text is the answer.
//   - `localized` (every form with a city field: app/request/step1.js with Private Charter, Mortal Remains, Medical Value Travel, Marine Medical Safety):
//     the searching, empty and error messages are in the app's language. Only the words change: search, filtering and choosing are the same either way.
//   - `searchCountry` (Private Charter's Origin / Destination City): an ISO code. The server then searches only that country (GET /geo/cities?country=XX), so the best matches OF that
//     country are listed. Without it the search is worldwide, as for every other service. When it changes, the list on screen is dropped.
//   - `needsCountryHint`: text shown instead of the placeholder while the field's country has not been chosen yet; the field cannot be typed into until then.
// The "problem" kept while offline: it makes the field try again when the connection returns, and is never shown.
const QUIET_OFFLINE = Object.freeze({ kind: 'network', retry: true, message: '' });

export default function CityField({ label, required, value = '', city = null, onChangeText, onSelect, error, testID, structured = false, countryIso = '', countryName = '', restrictToCountry = false, onManual, localized = false, placeholderKey = 'ph_city_country', searchCountry = '', needsCountryHint = '' }) {
  const { t } = useApp();
  const { isOffline } = useNetwork();
  // Offline (or when the search cannot reach the server) the person just types: no search is made and nothing is shown about it. The field is a normal text field; the form says what it needs
  // (a verified city) when the person continues. The search is made again by itself when the connection is back (useRetryOnRestore below).
  const offline = useRef(isOffline);
  useEffect(() => { offline.current = isOffline; }, [isOffline]);
  const reveal = useReveal();
  // The list gets what is left above the keyboard, at most 220 px (the top bars, the label, the field and the Continue bar take the rest).
  const listMax = useListMaxHeight({ reserved: 300, min: 110, max: 220 });
  const [open, setOpen] = useState(false);
  // idle: too short to search; loading; done: results (maybe none); error: see `problem`.
  const [state, setState] = useState('idle');
  const [cities, setCities] = useState([]);
  const [problem, setProblem] = useState(null);
  const [attribution, setAttribution] = useState(GEONAMES_ATTRIBUTION_FALLBACK);
  const latest = useRef(0); // which search the screen is waiting for; an older answer is dropped
  const timer = useRef(null);
  const blurTimer = useRef(null);
  const pressing = useRef(false); // a suggestion is being pressed: the field's blur must not close the list under the finger
  const shown = useRef(''); // the text the list on screen is for, so the same text is never searched twice
  const box = useRef(null);

  const run = (text) => {
    clearTimeout(timer.current);
    const query = searchableQuery(text);
    latest.current += 1;
    const mine = latest.current;
    if (!query) { shown.current = ''; setState('idle'); setCities([]); setProblem(null); return; }
    const key = normaliseCityText(query);
    if (shown.current === key) return; // this list is already on screen
    if (offline.current) { shown.current = ''; setCities([]); setProblem(QUIET_OFFLINE); setState('error'); return; } // offline: no search, no message
    setState('loading');
    setProblem(null);
    searchCitiesCached(apiGet, query, searchCountry ? { country: searchCountry } : undefined)
      .then((result) => {
        if (mine !== latest.current) return; // a newer search has started: this answer is stale
        shown.current = key;
        setCities(result.cities);
        setAttribution(result.attribution);
        setState('done');
      })
      .catch((err) => {
        if (mine !== latest.current) return;
        shown.current = '';
        setCities([]);
        setProblem(describeCityError(err));
        setState('error');
      });
  };

  const onType = (text) => {
    onChangeText(text);
    setOpen(true);
    clearTimeout(timer.current);
    latest.current += 1; // anything still on its way is for older text
    if (!searchableQuery(text)) { shown.current = ''; setState('idle'); setCities([]); setProblem(null); return; }
    if (normaliseCityText(text) !== shown.current) setState(offline.current ? 'error' : 'loading');
    if (offline.current) setProblem(QUIET_OFFLINE);
    timer.current = setTimeout(() => run(text), SEARCH_DEBOUNCE_MS);
  };

  // The connection came back after a search failed: the same text is searched once more (a read; nothing is sent).
  useRetryOnRestore({ failed: state === 'error' && !!(problem && problem.retry), retry: () => { shown.current = ''; run(value); } });

  const onFocus = () => {
    clearTimeout(blurTimer.current);
    setOpen(true);
    if (searchableQuery(value)) run(value); // reopens with the list for what is already typed
  };

  const onBlur = () => {
    clearTimeout(blurTimer.current);
    blurTimer.current = setTimeout(() => {
      if (pressing.current) return;
      clearTimeout(timer.current);
      latest.current += 1;
      setOpen(false);
    }, 150);
  };

  const pick = (result) => {
    pressing.current = false;
    clearTimeout(timer.current);
    latest.current += 1;
    const choice = toCityChoice(result);
    shown.current = normaliseCityText(choice.label);
    onSelect(choice);
    setOpen(false);
  };

  useEffect(() => () => { clearTimeout(timer.current); clearTimeout(blurTimer.current); }, []);

  // A different country is a different list: whatever was searched or shown for the old one is dropped (an answer still on its way is ignored).
  const firstCountry = useRef(true);
  useEffect(() => {
    if (firstCountry.current) { firstCountry.current = false; return; }
    clearTimeout(timer.current);
    latest.current += 1;
    shown.current = '';
    setCities([]);
    setProblem(null);
    setState('idle');
    setOpen(false);
  }, [searchCountry]);

  // What is listed: the verified results, of the selected country when this field is held to it.
  const listed = suggestionsFor(cities, { countryIso, restrict: restrictToCountry, max: 10 });
  const inCountry = restrictToCountry && countryIso ? ` in ${countryName || 'the selected country'}` : '';
  // A failure to reach the server is never drawn as a message under the field (see above); other failures (busy, unavailable, a refused search) still are.
  const quiet = state === 'error' && !!problem && problem.kind === 'network';
  const visible = open && state !== 'idle' && !quiet;
  // The open list is brought into view above the keyboard (the form scrolls just enough).
  useEffect(() => {
    if (!visible) return undefined;
    const t = setTimeout(() => reveal(box), 60);
    return () => clearTimeout(t);
  }, [visible, state, listed.length, reveal]);

  const chosen = structured && city && !city.manual ? city.geonameId : null;
  // The explicit way past a missing GeoNames match: offered for typed text no city has been chosen for (never while a search is still running).
  const canUseTyped = structured && !!onManual && !city && state !== 'loading' && isManualCityName(value);
  const useTyped = () => {
    pressing.current = false;
    clearTimeout(timer.current);
    latest.current += 1;
    onManual(value);
    setOpen(false);
  };
  return (
    <View testID={testID}>
      <FieldLabel required={required}>{label}</FieldLabel>
      <Input
        value={value} onChangeText={onType} onFocus={onFocus} onBlur={onBlur}
        placeholder={needsCountryHint || t(placeholderKey)} editable={!needsCountryHint} autoCorrect={false} autoCapitalize="words" maxLength={80}
        accessibilityLabel={label} autoComplete="off"
      />
      {error ? <Text className="mt-1 text-[12px] text-danger">{error}</Text> : null}
      {structured && city && city.manual ? (
        <Text className="mt-1 text-[12px] leading-4 text-muted" testID={testID ? `${testID}-manual-note` : undefined}>{t('city_manual_note')}</Text>
      ) : null}
      {canUseTyped ? (
        <Pressable
          onPressIn={() => { pressing.current = true; }} onPressOut={() => { pressing.current = false; }}
          onPress={useTyped} accessibilityRole="button" accessibilityLabel={t('city_use_typed', { city: value.trim() })} testID={testID ? `${testID}-use-typed` : undefined}
          className="mt-1.5 min-h-[44px] justify-center rounded-xl border-[1.5px] border-primary px-3.5 py-2 active:opacity-80"
        >
          <Text className="font-inter-bold text-[14px] leading-5 text-primary" style={WRAP}>{t('city_use_typed', { city: value.trim() })}</Text>
        </Pressable>
      ) : null}

      {visible ? (
        <View
          ref={box} collapsable={false}
          className="mt-1.5 overflow-hidden rounded-xl border border-line bg-white"
          style={{ shadowColor: '#0D2340', shadowOpacity: 0.08, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 3 }}
        >
          {state === 'loading' ? (
            <View className="flex-row items-center gap-2.5 px-3.5 py-3" accessibilityRole="progressbar" accessibilityLabel={t('a11y_searching_cities')}>
              <Spinner size={16} color={COLORS.primary} trackColor={COLORS.primarySoft} />
              <Text className="text-[13px] text-muted">{localized ? t('city_searching') : 'Searching…'}</Text>
            </View>
          ) : null}
          {state === 'done' && listed.length === 0 ? (
            <Text className="px-3.5 py-3 text-[13px] leading-[19px] text-muted">
              {localized
                ? cityNoMatchText(t, { restricted: !!inCountry, country: countryDisplay(countryIso, countryName), structured })
                : structured ? `No matching city${inCountry}. Check the spelling, or use what you typed.` : `No matching city${inCountry}. You can keep what you typed.`}
            </Text>
          ) : null}
          {state === 'error' && problem ? (
            <View className="px-3.5 py-3">
              <Text className="text-[13px] leading-[19px] text-danger">{localized ? cityErrorText(t, problem) : problem.message}</Text>
              {problem.retry ? (
                <Pressable
                  onPress={() => { shown.current = ''; run(value); }} accessibilityRole="button" accessibilityLabel={t('a11y_retry_city')}
                  className="mt-2 min-h-[44px] items-center justify-center rounded-xl border-[1.5px] border-primary active:opacity-80"
                >
                  <Text className="font-inter-bold text-[14px] text-primary">{t('btn_retry_generic')}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {state === 'done' && listed.length > 0 ? (
            <>
              <ScrollView style={{ maxHeight: listMax }} nestedScrollEnabled showsVerticalScrollIndicator keyboardShouldPersistTaps="handled">
                {listed.map((result, i) => (
                  <Pressable
                    key={result.geonameId}
                    onPressIn={() => { pressing.current = true; }} onPressOut={() => { pressing.current = false; }}
                    onPress={() => pick(result)} accessibilityRole="button" accessibilityLabel={placeDisplay(result.label, { countryCode: result.countryCode })}
                    className={`min-h-[44px] justify-center px-3.5 py-2.5 active:bg-soft ${i > 0 ? 'border-t border-divider' : ''} ${chosen === result.geonameId ? 'bg-primary-soft' : ''}`}
                  >
                    {/* shown in the person's language ("मुंबई, महाराष्ट्र, भारत"); what is picked, and sent, is the result itself (its GeoNames id) */}
                    <Text className="text-[14.5px] leading-5 text-ink" style={WRAP}>{placeDisplay(result.label, { countryCode: result.countryCode })}</Text>
                  </Pressable>
                ))}
              </ScrollView>
              {/* GeoNames data is CC BY 4.0: it is credited wherever its results are shown. */}
              <Pressable
                onPress={() => Linking.openURL(attribution.url).catch(() => {})} accessibilityRole="link" accessibilityLabel={attribution.text}
                className="border-t border-divider px-3.5 py-2"
              >
                <Text className="text-[11px] leading-4 text-faint">{attribution.text}</Text>
              </Pressable>
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
