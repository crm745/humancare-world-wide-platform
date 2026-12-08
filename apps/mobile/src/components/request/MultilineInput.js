import { createContext, useContext } from 'react';
import { TextInput, View } from 'react-native';
import { useFormInput } from '../keyboard';
import { INPUT_RESET_PROPS, INPUT_RESET_STYLE, focusBorder, useFocusState } from '../inputChrome';

// The request form's text areas: a white card with an icon and a multiline input inside. The CARD is the field (its border, radius, padding
// and background); the input inside it has none of its own, and none of the platform's either (components/inputChrome.js): no browser
// outline drawn as an inner box on the web, no system underline on Android. The card's border turns the brand blue while its input has the focus.
//   <TextAreaCard>                       min. 88 px (the descriptions)
//   <TextAreaCard tall>                  min. 96 px (the addresses)
const FocusReporter = createContext(null);

export function TextAreaCard({ tall, children }) {
  const focus = useFocusState();
  return (
    <FocusReporter.Provider value={focus}>
      <View className={`${tall ? 'min-h-[96px]' : 'min-h-[88px]'} flex-row gap-2.5 rounded-2xl border-[1.5px] ${focusBorder(focus.focused)} bg-white p-3.5`}>
        {children}
      </View>
    </FocusReporter.Provider>
  );
}

// The props an input inside a TextAreaCard needs: the resets, and focus / blur reported to the card (after the input's own onFocus, which
// keeps the cursor line above the keyboard). Outside a card it only adds the resets.
export function useTextAreaInput({ onFocus, onBlur, style } = {}) {
  const card = useContext(FocusReporter);
  return {
    ...INPUT_RESET_PROPS,
    style: [INPUT_RESET_STYLE, style],
    onFocus: (e) => { if (onFocus) onFocus(e); if (card) card.onFocus(e); },
    onBlur: (e) => { if (onBlur) onBlur(e); if (card) card.onBlur(e); },
  };
}

// A multiline text input for the request form: Return adds a line, and the cursor line stays above the keyboard while it grows. It is its own
// component because the keyboard hook reads the form it sits in, so it has to be rendered below the form (inside RequestFrame).
export function MultilineInput({ onFocus, onBlur, style, ...props }) {
  const form = useFormInput({ multiline: true });
  const chrome = useTextAreaInput({ onFocus: (e) => { form.onFocus(e); if (onFocus) onFocus(e); }, onBlur, style });
  return <TextInput {...form} {...props} {...chrome} />;
}
