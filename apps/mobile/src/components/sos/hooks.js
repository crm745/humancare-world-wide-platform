import { useState } from 'react';
import { usePathname } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useApp } from '../../state/AppContext';
import { fabClearance, scrollPadFor, sosFabVisible } from '../../lib/sos';
import { useKeyboardOpen } from '../keyboard';

export { useKeyboardOpen };

// Whether the floating SOS button shows on the screen in front (see lib/sos.js): a signed-in patient, on a screen that has it.
export function useSosFabVisible({ ignoreKeyboard = true } = {}) {
  const pathname = usePathname();
  const { authStatus, isCorporate } = useApp();
  const keyboardOpen = useKeyboardOpen(!ignoreKeyboard);
  return sosFabVisible({ pathname, authStatus, isCorporate, keyboardOpen });
}

// The bottom padding of a scrolling screen: max(ownPad, clearance) when the floating SOS button is visible and the content
// reaches into the button's zone, so the last item (and its actions) can scroll cleanly above the button.
export function useFabScrollPad({ ownPad = 0, edge = 0 } = {}) {
  const visible = useSosFabVisible();
  const insets = useSafeAreaInsets();
  const [viewHeight, setViewHeight] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const clearance = fabClearance({ edge, insetBottom: insets.bottom });
  const paddingBottom = scrollPadFor({ ownPad, visible, clearance });
  const itemsHeight = contentHeight > 0 ? Math.max(0, contentHeight - paddingBottom) : 0;
  const resolvedPad = scrollPadFor({ ownPad, visible, clearance, itemsHeight, viewHeight });

  return {
    paddingBottom: resolvedPad,
    scrollProps: {
      onLayout: (e) => setViewHeight(e.nativeEvent.layout.height),
      onContentSizeChange: (_w, h) => setContentHeight(h),
    },
  };
}
