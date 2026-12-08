import { useState } from 'react';
import { Platform } from 'react-native';

// What every text input of the app shares, so a field looks like the design system on every platform and nothing of the platform's own
// input styling shows through:
//   - Web: React Native Web draws a real <input> / <textarea>, and the browser puts its own focus outline (a dark rectangle) around it.
//     For an input that sits inside a styled card (the request form's descriptions, the search boxes) that outline is a second, inner box.
//     It is switched off, and the app shows focus itself: the field's (or its card's) border turns the brand blue.
//   - Android: a bare input with no background of its own can show the system's underline. It is made transparent.
//   - minWidth 0: a web input otherwise keeps the browser's intrinsic width and pushes out of a row instead of taking the room it is given.
export const INPUT_RESET_STYLE = Platform.OS === 'web' ? { outlineStyle: 'none', minWidth: 0 } : { minWidth: 0 };
export const INPUT_RESET_PROPS = { underlineColorAndroid: 'transparent' };

// The border of a field, or of the card around it: the brand blue while it has the focus, the usual field border otherwise.
export const focusBorder = (focused) => (focused ? 'border-primary' : 'border-field');

// Whether a field has the focus. Chains the caller's own onFocus / onBlur, so the keyboard handling (useFormInput's onFocus) keeps working.
export function useFocusState({ onFocus, onBlur } = {}) {
  const [focused, setFocused] = useState(false);
  return {
    focused,
    onFocus: (e) => { setFocused(true); if (onFocus) onFocus(e); },
    onBlur: (e) => { setFocused(false); if (onBlur) onBlur(e); },
  };
}
