import { useRef, useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { router } from 'expo-router';
import Constants from 'expo-constants';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BookOpen, Bell, Check, ChevronRight, CircleHelp, CreditCard, FileText, Globe, Info, LogOut, ShieldCheck, User, UserX } from 'lucide-react-native';
import { initialsOf, useApp } from '../../state/AppContext';
import { LANGUAGES } from '../../data/mock';
import I18N from '../../data/i18n.json';
import { translate } from '../../lib/translate';
import { navReplace } from '../../lib/nav';
import { signOutSession } from '../../lib/signOut';
import { BottomNav, Screen, TopBar, useScrollToTopOnTabTap } from '../../components/layout';
import { useFabScrollPad } from '../../components/sos/hooks';
import { SectionLabel, Text } from '../../components/ui';
import { Sheet } from '../../components/widgets';
import { COLORS } from '../../theme/colors';
import { PressBox } from '../../components/PressBox';
import { AppRefreshControl } from '../../components/AppRefreshControl';

const TAB_BAR = 64;
const MAX_WIDTH = 720;

function LanguageSheet({ visible, onClose }) {
  const { t, lang, setLang, toast } = useApp();
  const choose = (l) => {
    setLang(l.code);
    toast(translate(I18N, l.code, 'lang_set_toast', { name: l.name }));
    setTimeout(onClose, 350);
  };
  return (
    <Sheet visible={visible} onClose={onClose} title={t('choose_language')}>
      <View className="mb-1.5 gap-2">
        {LANGUAGES.map((l) => {
          const on = l.code === lang;
          return (
            <Pressable key={l.code} onPress={() => choose(l)} className={`flex-row items-center justify-between rounded-xl border-[1.5px] px-3.5 py-[13px] ${on ? 'border-primary bg-primary-soft' : 'border-line bg-white'}`}>
              <Text className="font-inter-bold text-[14px] text-navy">{l.name}</Text>
              {on && <Check size={18} color={COLORS.primary} strokeWidth={2.5} />}
            </Pressable>
          );
        })}
      </View>
    </Sheet>
  );
}

// One tappable row: icon tile, label, chevron, and nothing else.
function Row({ Icon, label, onPress, first }) {
  const { isRTL } = useApp();
  return (
    <PressBox
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 64, paddingVertical: 10, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 12,
        borderTopWidth: first ? 0 : 1, borderTopColor: '#EEF1F6', backgroundColor: pressed ? '#F7F9FC' : '#FFFFFF',
      })}
    >
      <View style={{ width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: '#EEF3FB' }}>
        <Icon size={20} strokeWidth={1.8} color={COLORS.primary} />
      </View>
      <Text className="font-inter-semibold" style={{ flex: 1, fontSize: 15.5, lineHeight: 21, color: '#17233D' }}>{label}</Text>
      <View style={isRTL ? { transform: [{ scaleX: -1 }] } : null}>
        <ChevronRight size={18} strokeWidth={2} color="#8A97AB" />
      </View>
    </PressBox>
  );
}

function Section({ label, rows }) {
  return (
    <View>
      <SectionLabel>{label}</SectionLabel>
      <View style={{ backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E4E9F2', borderRadius: 16, overflow: 'hidden' }}>
        {rows.map((row, i) => <Row key={row.label} first={i === 0} {...row} />)}
      </View>
    </View>
  );
}

export default function Profile() {
  const { t, isCorporate, profile, toast, refreshProfile, clearDraftEverywhere } = useApp();
  const [refreshing, setRefreshing] = useState(false);
  const insets = useSafeAreaInsets();
  // The scroll area ends above the tab bar; its bottom padding is its own (24) or the room the floating SOS button needs, whichever is more.
  const { paddingBottom, scrollProps } = useFabScrollPad({ ownPad: 24, edge: TAB_BAR + insets.bottom });
  const [langSheet, setLangSheet] = useState(false);
  const scrollRef = useRef(null);
  useScrollToTopOnTabTap(scrollRef);

  // Signed-out people already have an account, so they land on their login screen.
  // The destination is shown first, then the tokens are cleared: clearing them while this screen is still open
  // would let the auth gate send the person to Login before Getting Started opens.
  // Logging out on purpose also deletes the saved request draft and its key (an expired session does not: the same account finds its draft when it signs in again).
  // Log out: the saved draft goes first (the account is read from the tokens), a patient's phone is removed from their notifications (bounded, and it never blocks signing out), the server is told in the
  // background (a patient's refresh token stops working), then the tokens are cleared. If the server did not confirm the phone's removal, the person is signed out anyway and told. Corporate sign-out is unchanged.
  const signingOut = useRef(false);
  const signOut = async () => {
    if (signingOut.current) return;
    signingOut.current = true;
    try {
      navReplace(isCorporate ? '/corporate-login' : '/login');
      const { push } = await signOutSession({ isCorporate, beforeClear: clearDraftEverywhere });
      if (!push.ok) toast(t('prof_logout_push_failed'));
    } finally {
      signingOut.current = false;
    }
  };
  const soon = () => toast(t('prof_soon'));

  // Pull-to-refresh: the account details come from the server (GET /auth/me). The profile stays on screen while it loads (no skeleton: it
  // is already here); a failed pull keeps it and says so. A corporate account has no such call, so it is not pulled.
  const onRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try { await refreshProfile(); } catch { toast(t('sk_refresh_failed')); } finally { setRefreshing(false); }
  };

  const account = [
    // Personal details opens the patient's own account; a corporate account has no such screen yet.
    { Icon: User, label: t('prof_personal'), onPress: isCorporate ? soon : () => router.push('/personal-details') },
    { Icon: FileText, label: t('prof_documents'), onPress: () => router.push('/my-documents') },
    { Icon: CreditCard, label: t('prof_payment'), onPress: soon },
  ];
  const preferences = [
    { Icon: Globe, label: t('prof_language'), onPress: () => setLangSheet(true) },
    { Icon: Bell, label: t('prof_notifications'), onPress: () => router.push('/notifications') },
    { Icon: ShieldCheck, label: t('prof_privacy'), onPress: () => router.push('/privacy') },
  ];
  const support = [
    { Icon: CircleHelp, label: t('prof_help'), onPress: () => router.push('/help-support') },
    { Icon: BookOpen, label: t('prof_terms'), onPress: () => router.push('/terms') },
    // About HumanCare: the company, its services, its contacts and legal pages (about.js). Directly above Delete account.
    { Icon: Info, label: t('prof_about'), onPress: () => router.push('/about') },
  ];

  const email = profile.email || '';
  const place = [profile.city, profile.country].filter(Boolean).join(', ');
  const version = Constants.expoConfig?.version || '1.0.0';

  return (
    <Screen>
      <TopBar title={t('prof_title')} />
      {/* The scroll area ends above the tab bar. The margin is on this wrapper, not the ScrollView: with a refresh control the web build applies a ScrollView's own margin twice (an empty band above the tab bar). */}
      <View style={{ flex: 1, marginBottom: TAB_BAR + insets.bottom }}>
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom }}
        {...scrollProps}
        showsVerticalScrollIndicator={false}
        refreshControl={isCorporate ? undefined : <AppRefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <View style={{ width: '100%', maxWidth: MAX_WIDTH, alignSelf: 'center', paddingHorizontal: 18, paddingTop: 16, gap: 16 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
            <View style={{ width: 68, height: 68, borderRadius: 20, backgroundColor: COLORS.primarySoft, alignItems: 'center', justifyContent: 'center' }}>
              <Text className="font-inter-black" style={{ fontSize: 24, color: COLORS.primary }}>{initialsOf(profile.name || '')}</Text>
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text className="font-inter-black" style={{ fontSize: 21, lineHeight: 26, color: '#0D2340' }}>{profile.name}</Text>
              <Text style={{ marginTop: 4, fontSize: 13.5, lineHeight: 19, color: '#5B6B84' }}>{place ? `${email} · ${place}` : email}</Text>
            </View>
          </View>

          <Section label={t('prof_account')} rows={account} />
          <Section label={t('prof_preferences')} rows={preferences} />
          <Section label={t('prof_support')} rows={support} />

          {/* Delete account: patients only (a corporate account is managed by Admin, and the server refuses it too). It opens a screen that explains what
              happens and re-authenticates: it never deletes anything by itself. Directly above Log out. */}
          {isCorporate ? null : (
            <PressBox
              accessibilityRole="button"
              accessibilityLabel={t('prof_delete')}
              onPress={() => router.push('/delete-account')}
              style={({ pressed }) => ({
                minHeight: 56, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
                backgroundColor: pressed ? '#FFF1F1' : '#FFF6F6', borderWidth: 1, borderColor: '#F3C4C4', borderRadius: 18,
              })}
            >
              <UserX size={20} strokeWidth={1.9} color="#C53030" />
              <Text className="font-inter-bold" style={{ fontSize: 15.5, color: '#C53030' }}>{t('prof_delete')}</Text>
            </PressBox>
          )}

          <PressBox
            accessibilityRole="button"
            accessibilityLabel={t('prof_logout')}
            onPress={signOut}
            style={({ pressed }) => ({
              minHeight: 56, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
              backgroundColor: pressed ? '#F7F9FC' : '#FFFFFF', borderWidth: 1, borderColor: '#E4E9F2', borderRadius: 18,
            })}
          >
            <LogOut size={20} strokeWidth={1.9} color="#C53030" />
            <Text className="font-inter-bold" style={{ fontSize: 15.5, color: '#C53030' }}>{t('prof_logout')}</Text>
          </PressBox>

          <Text style={{ fontSize: 12, lineHeight: 16, color: '#5B6B84', textAlign: 'center' }}>{t('prof_footer').replace('{v}', version)}</Text>
        </View>
      </ScrollView>
      </View>
      <BottomNav />
      <LanguageSheet visible={langSheet} onClose={() => setLangSheet(false)} />
    </Screen>
  );
}
