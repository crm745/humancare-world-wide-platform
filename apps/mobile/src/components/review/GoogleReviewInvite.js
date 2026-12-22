import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useApp } from '../../state/AppContext';
import { useOpenLink } from '../../lib/useOpenLink';
import { inviteMode, openReview, reviewUrlForRequest } from '../../lib/googleReview';
import { reviewInviteStore } from '../../lib/googleReviewDevice';
import { isSosOpen, onSosOpenChange } from '../../lib/sosOpen';
import { detailsView, statusCard } from '../../lib/requestDetailsView';
import { GoogleMark } from '../SocialMarks';
import { Button } from '../ui';
import { FONT, WRAP } from '../request/DetailsParts';
import { GoogleReviewSheet } from './GoogleReviewSheet';

const NAVY = '#0D2340';
const MUTED = '#5B6B84';

// The "Share your experience" card: shown at the very END of Tracking Details and Request Details once the bottom sheet was closed without
// opening Google (or when no account is known). Its only action is "Write a Google Review": "Maybe Later" lives in the sheet only.
export function GoogleReviewCardView({ t, onWrite }) {
  return (
    <View testID="google-review-card" style={{ backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E4E9F2', borderRadius: 16, padding: 16, gap: 12 }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
        <View accessible={false} importantForAccessibility="no-hide-descendants" style={{ width: 40, height: 40, borderRadius: 12, borderWidth: 1, borderColor: '#E4E9F2', backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <GoogleMark />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text accessibilityRole="header" style={[{ fontFamily: FONT[800], fontSize: 15, lineHeight: 20, color: NAVY }, WRAP]}>{t('gr_invite_title')}</Text>
          <Text style={[{ fontFamily: FONT[400], fontSize: 13.5, lineHeight: 19, color: MUTED }, WRAP]}>{t('gr_invite_text')}</Text>
        </View>
      </View>
      <Button title={t('gr_write')} onPress={onWrite} />
    </View>
  );
}

// The Google Review invitation of one request (lib/googleReview.js): the bottom sheet that opens by itself once, and afterwards the card.
// Placed LAST on Tracking Details (app/request-tracking.js) and on Request Details (app/request-details.js); the sheet is a Modal, so where
// the card sits does not matter to it. Both screens read the same saved answer and hear each other's changes (reviewInviteStore.subscribe).
// The sheet only opens on the screen in front (never from a screen underneath), never while an SOS dialog is open (lib/sosOpen.js), and at
// most once per request in an app session (claimSheet).
export function GoogleReviewInvite({ request, style }) {
  const { t, isRTL } = useApp();
  const open = useOpenLink();
  const url = reviewUrlForRequest(request);
  const requestId = request ? request.id : null;
  const [state, setState] = useState({ id: requestId, loaded: false, userId: null, record: null });
  const [focused, setFocused] = useState(false);
  const [sosOpen, setSosOpen] = useState(isSosOpen);
  const [sheetUp, setSheetUp] = useState(false);

  useEffect(() => {
    if (!url) return undefined;
    let alive = true;
    reviewInviteStore.read(requestId).then(({ userId, record }) => { if (alive) setState({ id: requestId, loaded: true, userId, record }); });
    const off = reviewInviteStore.subscribe((changedId, record) => {
      if (alive && changedId === String(requestId)) setState((s) => ({ ...s, id: requestId, record }));
    });
    return () => { alive = false; off(); };
  }, [url, requestId]);
  useEffect(() => onSosOpenChange(setSosOpen), []);
  useFocusEffect(useCallback(() => { setFocused(true); return () => setFocused(false); }, []));

  const current = state.id === requestId ? state : { loaded: false, userId: null, record: null };
  const mode = inviteMode({ url, loaded: current.loaded, userId: current.userId, record: current.record });

  // Open the sheet by itself once: on the screen in front, with no SOS dialog up. If this session already opened it elsewhere without an
  // answer being saved, the card stands in for it.
  const [claimFailed, setClaimFailed] = useState(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (mode !== 'sheet' || !focused || sosOpen || sheetUp || claimFailed) return;
    const claimed = reviewInviteStore.claimSheet(requestId);
    // Shown right after this render (the claim above is the one-time decision; the state follows it).
    Promise.resolve().then(() => { if (!mounted.current) return; if (claimed) setSheetUp(true); else setClaimFailed(true); });
  }, [mode, focused, sosOpen, sheetUp, claimFailed, requestId]);

  const head = useMemo(() => {
    if (!request || mode === 'none') return null;
    const h = detailsView(request, t).header;
    return { serviceKey: h.serviceKey, name: h.name, reference: h.reference, date: statusCard(request).date || '' };
  }, [request, mode, t]);

  const dismiss = async () => { setSheetUp(false); await reviewInviteStore.remember(requestId, 'dismissed'); };
  const write = async () => {
    const opened = await openReview({ url, requestId, open, store: reviewInviteStore });
    if (opened) setSheetUp(false); // could not open: the sheet stays, the usual message says why, nothing is recorded
  };

  const showCard = mode === 'card' || (mode === 'sheet' && claimFailed);
  return (
    <>
      {showCard ? <View style={style}><GoogleReviewCardView t={t} onWrite={write} /></View> : null}
      <GoogleReviewSheet visible={sheetUp && mode === 'sheet'} t={t} isRTL={isRTL} head={head} onWrite={write} onDismiss={dismiss} />
    </>
  );
}
