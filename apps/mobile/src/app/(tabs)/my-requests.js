import { useRef, useState } from 'react';
import { ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useApp } from '../../state/AppContext';
import { SERVICE_LABELS } from '../../data/mock';
import { DEFAULT_FILTERS, applyFilters } from '../../lib/filters';
import { goBack } from '../../lib/nav';
import { MY_REQUESTS_FRESH_MS, MY_REQUESTS_KEY, fetchMyRequests, idsOfRequests } from '../../lib/myRequestsResource';
import { cardView, isActiveRequest, statusCounts } from '../../lib/myRequestsView';
import { emptyMessageOf, showRequestControls } from '../../lib/myRequestsControls';
import { cardSpec, scaleFor } from '../../lib/myRequestsLayout';
import { BottomNav, Screen, useScrollToTopOnTabTap } from '../../components/layout';
import { useFabScrollPad } from '../../components/sos/hooks';
import { FilterSheet } from '../../components/FilterSheet';
import { AppRefreshControl } from '../../components/AppRefreshControl';
import { LoadFailure } from '../../components/LoadFailure';
import { CachedNote } from '../../components/network/CachedNote';
import { Reveal } from '../../components/skeleton/Reveal';
import { useSkeletonGate } from '../../components/skeleton/hooks';
import { RequestsSkeleton } from '../../components/skeleton/screens';
import { useResource } from '../../lib/useResource';
import { useRefreshOnFocus } from '../../lib/useTabRefresh';
import { useFitScroll } from '../../lib/useFitScroll';
import { RequestCard } from '../../components/requests/RequestCard';
import { ActiveRequestCard } from '../../components/home/ActiveRequestCard';
import { RequestsHeader } from '../../components/requests/RequestsHeader';

const TAB_BAR = 64;
const CARD_GAP = 10; // between the cards of the list (the compact active card's 10)
const STATUSES = ['all', 'active', 'submitted', 'progress', 'completed', 'cancelled'];
const FILTER_SERVICES = Object.entries(SERVICE_LABELS).map(([value, labelKey]) => ({ value, labelKey }));

// The centred two-line message of an empty list (the screen's existing empty-state look): a bold title and a lighter line under it.
function EmptyMessage({ L, title, sub }) {
  return (
    <View style={{ alignItems: 'center', paddingHorizontal: 20, paddingVertical: 50 }}>
      <Text style={{ marginBottom: 6, fontFamily: 'Inter_700Bold', fontSize: L.emptyTitle, color: '#5B6B84', textAlign: 'center' }}>{title}</Text>
      <Text style={{ fontFamily: 'Inter_400Regular', fontSize: L.emptySub, color: '#97A4B8', textAlign: 'center' }}>{sub}</Text>
    </View>
  );
}

// `status` param comes from the Profile overview: all | active | completed.
// "active" (submitted + in progress: isActiveRequest) has its own chip, which Home's "All Active Requests" opens selected.
export default function MyRequests() {
  const { t, toast, isRTL } = useApp();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const L = cardSpec(scaleFor(width));
  // The scroll area ends above the tab bar; its bottom padding is its own or the room the floating SOS button needs, whichever is more.
  const { paddingBottom, scrollProps } = useFabScrollPad({ ownPad: L.listPadBottom, edge: TAB_BAR + insets.bottom });
  const params = useLocalSearchParams();
  const [status, setStatus] = useState(params.status || 'all');
  // The tab stays mounted, so a link that opens it with a status ("All Active Requests" on Home) reaches a screen that already exists: the status follows it (`at` makes every such link new).
  const linkKey = `${params.status || ''}|${params.at || ''}`;
  const [seenLink, setSeenLink] = useState(linkKey);
  if (seenLink !== linkKey) { setSeenLink(linkKey); if (params.status) setStatus(params.status); }
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [sheet, setSheet] = useState(false);
  const scrollRef = useRef(null);
  useScrollToTopOnTabTap(scrollRef);

  // The same request as before, loaded the way every data screen loads (lib/useResource.js): a shimmer skeleton on the first load only
  // (what an earlier visit loaded shows at once and refreshes quietly), "Try again" if the first load fails, and pull-to-refresh with the
  // list staying on screen. A request that was not in the list before the pull is highlighted for a moment.
  const { data: rows, loading, error, reload, onRefresh, refreshing, highlight } = useResource({
    key: MY_REQUESTS_KEY,
    fetcher: fetchMyRequests,
    freshMs: MY_REQUESTS_FRESH_MS,
    idsOf: idsOfRequests,
    onRefreshError: () => toast(t('sk_refresh_failed')),
  });
  useRefreshOnFocus(reload); // brought up to date quietly when the tab comes back into front (lib/useTabRefresh.js)
  const requests = rows || [];
  // The search bar, the filter button and the status chips: hidden only when the requests have loaded and there are none at all (the total,
  // not what the filters leave); shown while they are still loading (lib/myRequestsControls.js).
  const controls = showRequestControls({ rows, loading });
  const fit = useFitScroll(!!error && !rows); // the "Couldn't load" view does not scroll when it fits
  const gate = useSkeletonGate(loading);

  const today = new Date().toISOString().slice(0, 10);
  const q = query.trim().toLowerCase();
  // What the service and date filters leave. The chips count within THIS set, so with the Ground Ambulance filter and no such request,
  // "All" reads 0, not the total. (Typing in the search box does not change the numbers; it only narrows the list.)
  const filtered = applyFilters(requests, filters, today);
  const items = filtered.filter((r) => {
    const statusOk = status === 'all' || (status === 'active' ? isActiveRequest(r) : r.status === status);
    const searchOk = !q || r.id.toLowerCase().includes(q) || cardView(r, t).name.toLowerCase().includes(q) || r.serviceType.toLowerCase().includes(q);
    return statusOk && searchOk;
  });

  // The empty-list message, from the total loaded and what is left on screen (drawn only once the list has loaded: loading and errors are as before).
  const empty = emptyMessageOf(requests.length, items.length);
  const counts = statusCounts(filtered);
  const chips = STATUSES.map((s) => ({ value: s, count: counts[s], label: t(s === 'all' ? 'chip_all' : s === 'active' ? 'lbl_active' : s === 'progress' ? 'mr_chip_progress' : 'status_' + s) }));

  return (
    <Screen>
      <RequestsHeader
        width={width}
        title={t('my_requests_title')}
        backLabel={t('home_back')}
        searchPlaceholder={t('mr_search_ph')}
        filterLabel={t('filter_requests_title')}
        query={query}
        onQuery={setQuery}
        onBack={goBack}
        onFilters={() => setSheet(true)}
        chips={chips}
        value={status}
        onChange={setStatus}
        isRTL={isRTL}
        showControls={controls}
      />
      {/* The scroll area ends above the tab bar. The margin is on this wrapper, not the ScrollView: with a refresh control the web build applies a ScrollView's own margin twice. */}
      <View style={{ flex: 1, marginBottom: TAB_BAR + insets.bottom }}>
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        {...scrollProps}
        contentContainerStyle={{ flexGrow: 1, paddingTop: L.listPadTop, paddingHorizontal: L.listPadSide, paddingBottom, gap: CARD_GAP }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={<AppRefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        scrollEnabled={fit.scrollEnabled} onLayout={fit.onLayout} onContentSizeChange={fit.onContentSizeChange}
      >
        {loading && gate.visible && <RequestsSkeleton label={t('sk_loading_requests')} />}
        {error && !rows && <LoadFailure titleKey="lf_title_requests" error={error} onRetry={reload} />}
        {!loading && rows && (
        <Reveal animate={gate.wasShown} style={{ gap: CARD_GAP }}>
        {items.map((r) => (
          // An active request (submitted / in progress) is drawn with the Active Requests card, in All and in Active; completed and cancelled ones keep their own card.
          isActiveRequest(r)
            ? <ActiveRequestCard key={r.id} variant="compact" item={r} isNew={highlight.includes(r.rawId)} onOpen={() => router.push({ pathname: '/request-details', params: { id: r.rawId } })} onTrack={() => router.push({ pathname: '/request-tracking', params: { id: r.rawId } })} />
            : <RequestCard key={r.id} item={r} t={t} isRTL={isRTL} isNew={highlight.includes(r.rawId)} onPress={() => router.push({ pathname: '/request-details', params: { id: r.rawId } })} />
        ))}
        {/* No requests at all (the total): "No requests yet", with the search, the filter button and the chips hidden. Requests exist but the
            search, the filters or a chip leave none: "No requests match your filters", with the controls still there (lib/myRequestsControls.js). */}
        {empty ? <EmptyMessage L={L} title={t(empty.titleKey)} sub={t(empty.subKey)} /> : null}
        {requests.length > 0 ? <CachedNote /> : null}
        </Reveal>
        )}
      </ScrollView>
      </View>
      <BottomNav />
      <FilterSheet visible={sheet && controls} onClose={() => setSheet(false)} title={t('filter_requests_title')} services={FILTER_SERVICES} value={filters} onApply={setFilters} />
    </Screen>
  );
}
