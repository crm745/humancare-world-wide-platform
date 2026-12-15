import { useMemo, useState } from 'react';
import { FlatList, Modal, Pressable, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, ChevronDown, Search, X } from 'lucide-react-native';
import { useApp } from '../state/AppContext';
import { dialOf } from '../lib/phoneCountry';
import { displayNameOf, flagEmoji, searchCountriesLocalized } from '../lib/countryNames';
import { isValidMobileNumber } from '../lib/validators';
import { FieldLabel, Input, Text } from './ui';
import { COLORS } from '../theme/colors';
import { INPUT_RESET_PROPS, INPUT_RESET_STYLE, focusBorder, useFocusState } from './inputChrome';
import { KeyboardModalView, MODAL_EDGE_PROPS } from './keyboard';

// A dial code reads left to right in every language ("+971", never "971+" inside Arabic text): the Unicode left-to-right isolate, as components/sos/SosModal.js.
const ltr = (text) => `\u2066${text}\u2069`;

// A full-height list of every country, each row its flag and its name, with a search box. Typing a name ("emir") or a dial code
// ("971", "+1") narrows it. `selected` is an ISO code, and the row for it is ticked; countries
// that share a dial code (+1, +7, +44) are separate rows, so the choice is a country, not a code.
// `showDial`: the list for a phone number's country code also shows each country's dial code after its name ("India (+91)"); the
// Nationality / Country lists do not.
export function CountryPicker({ visible, title, selected, onPick, onClose, showDial = false }) {
  const { t, isRTL } = useApp();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState('');
  const searchFocus = useFocusState();
  const results = useMemo(() => searchCountriesLocalized(query), [query]);
  const close = () => { setQuery(''); onClose(); };
  const pick = (code) => { setQuery(''); onPick(code); };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={close} {...MODAL_EDGE_PROPS}>
      <KeyboardModalView>
      <View className="flex-1 bg-white" style={{ paddingTop: insets.top, paddingBottom: insets.bottom, direction: isRTL ? 'rtl' : 'ltr' }}>
        <View className="flex-row items-center justify-between border-b border-line px-[18px] pb-3 pt-4">
          <Text className="font-inter-black text-[17px] text-navy" accessibilityRole="header">{title}</Text>
          <Pressable onPress={close} accessibilityRole="button" accessibilityLabel={t('country_picker_close')} className="h-11 w-11 items-center justify-center rounded-full bg-soft active:opacity-70">
            <X size={18} color="#45526B" />
          </Pressable>
        </View>
        <View className={`mx-[18px] my-3 flex-row items-center gap-2 rounded-[10px] border-[1.5px] ${focusBorder(searchFocus.focused)} bg-input px-3`}>
          <Search size={16} color="#97A4B8" />
          <TextInput
            value={query} onChangeText={setQuery} autoCorrect={false} autoCapitalize="none" returnKeyType="search"
            accessibilityLabel={t('country_picker_search')} placeholder={t('country_picker_search')} placeholderTextColor="#97A4B8"
            className="min-h-[46px] flex-1 font-inter text-[15px] text-ink"
            {...INPUT_RESET_PROPS} style={INPUT_RESET_STYLE} onFocus={searchFocus.onFocus} onBlur={searchFocus.onBlur}
          />
        </View>
        <FlatList
          data={results} keyExtractor={(c) => c.code} keyboardShouldPersistTaps="handled"
          initialNumToRender={20} windowSize={10}
          ListEmptyComponent={<Text className="px-[18px] py-6 text-center text-[14px] text-muted">{t('country_picker_empty')}</Text>}
          renderItem={({ item }) => {
            const on = item.code === selected;
            const dial = showDial ? dialOf(item.code) : '';
            return (
              <Pressable
                onPress={() => pick(item.code)} accessibilityRole="button" accessibilityState={{ selected: on }}
                accessibilityLabel={dial ? `${displayNameOf(item.code)}, ${dial}` : displayNameOf(item.code)}
                className={`min-h-[48px] flex-row items-center gap-3 border-b border-divider px-[18px] py-2.5 active:bg-soft ${on ? 'bg-primary-soft' : ''}`}
              >
                {/* The country's flag (from its ISO code: lib/countryNames.js flagEmoji) in a fixed-width slot, so every name starts at the same place. */}
                <Text accessible={false} importantForAccessibility="no" style={{ width: 30, fontSize: 22, lineHeight: 28, textAlign: 'center' }}>{flagEmoji(item.code)}</Text>
                {/* The name, then (phone code lists) the dial code in brackets: it wraps with the name, never cut off. */}
                <Text className="flex-1 text-[15px] text-navy">
                  {displayNameOf(item.code)}
                  {dial ? <Text className="font-inter-semibold text-[15px] text-navy">{` (${ltr(dial)})`}</Text> : null}
                </Text>
                {on ? <Check size={16} color={COLORS.primary} strokeWidth={2.6} /> : <View className="w-4" />}
              </Pressable>
            );
          }}
        />
      </View>
      </KeyboardModalView>
    </Modal>
  );
}

// The button of a phone number's country code, in the row with the number field: the country's flag and its dial code ("🇮🇳 +91 ▾"). It opens the
// country list (CountryPicker with showDial). `iso` is the chosen country, `dial` the code that goes with the number (unchanged: the form's own value).
export function PhoneCodeButton({ iso, dial, label, onPress }) {
  const flag = flagEmoji(iso);
  return (
    <Pressable
      onPress={onPress} accessibilityRole="button" accessibilityLabel={`${label}, ${displayNameOf(iso)} ${dial}`}
      className="min-h-[48px] min-w-[96px] flex-row items-center justify-center gap-1.5 rounded-[10px] border-[1.5px] border-field bg-input px-3 active:opacity-80"
    >
      {flag ? <Text accessible={false} importantForAccessibility="no" style={{ fontSize: 18, lineHeight: 22 }}>{flag}</Text> : null}
      <Text className="text-[14px]" numberOfLines={1}>{ltr(dial)}</Text>
      <ChevronDown size={16} color="#97A4B8" />
    </Pressable>
  );
}

// "Nationality" with the phone number under it. Nationality opens the country list; the calling
// code ("+91 ▾") opens the same list and is editable, because many people live abroad and use a
// local number. The parent keeps the state (see lib/phoneCountry.js for the rules).
export function NationalityPhoneFields({ nationality, phoneCountry, phone, onNationality, onPhoneCountry, onPhone, showErrors }) {
  const { t } = useApp();
  const [picking, setPicking] = useState(null); // 'nationality' | 'phone' | null
  const dial = dialOf(phoneCountry);
  const phoneBad = phone ? !isValidMobileNumber(phone, dial) : showErrors;

  return (
    <>
      <View>
        <FieldLabel large required>{t('field_nationality')}</FieldLabel>
        <Pressable
          onPress={() => setPicking('nationality')} accessibilityRole="button"
          accessibilityLabel={`${t('field_nationality')}, ${nationality ? displayNameOf(nationality) : t('nationality_placeholder')}`}
          className="min-h-[52px] flex-row items-center justify-between gap-2 rounded-[10px] border-[1.5px] border-field bg-input px-3 py-3 active:opacity-80"
        >
          <Text className={`flex-1 text-[16.5px] ${nationality ? '' : 'text-faint'}`} numberOfLines={1}>{nationality ? displayNameOf(nationality) : t('nationality_placeholder')}</Text>
          <ChevronDown size={16} color="#97A4B8" />
        </Pressable>
        {showErrors && !nationality ? <Text className="mt-1 text-[12px] text-danger">{t('nationality_required')}</Text> : null}
      </View>

      <View>
        <FieldLabel large required>{t('field_mobile_number')}</FieldLabel>
        <View className="flex-row gap-2">
          <Pressable
            onPress={() => setPicking('phone')} accessibilityRole="button"
            accessibilityLabel={`${t('country_code_label')}, ${displayNameOf(phoneCountry)} ${dial}`}
            className="min-h-[52px] min-w-[96px] flex-row items-center justify-center gap-1 rounded-[10px] border-[1.5px] border-field bg-input px-3 active:opacity-80"
          >
            <Text className="text-[16.5px]">{dial}</Text>
            <ChevronDown size={16} color="#97A4B8" />
          </Pressable>
          <Input large className="flex-1" placeholder={t('field_mobile_number')} keyboardType="phone-pad" accessibilityLabel={t('field_mobile_number')} value={phone} onChangeText={onPhone} />
        </View>
        {phoneBad ? <Text className="mt-1 text-[12px] text-danger">{phone ? t('phone_invalid_for_country') : t('phone_required')}</Text> : null}
      </View>

      <CountryPicker
        visible={picking === 'nationality'} title={t('field_nationality')} selected={nationality}
        onPick={(code) => { setPicking(null); onNationality(code); }} onClose={() => setPicking(null)}
      />
      <CountryPicker
        visible={picking === 'phone'} title={t('country_code_label')} selected={phoneCountry}
        onPick={(code) => { setPicking(null); onPhoneCountry(code); }} onClose={() => setPicking(null)}
      />
    </>
  );
}
