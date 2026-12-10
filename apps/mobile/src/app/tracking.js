import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Check } from 'lucide-react-native';
import { useApp } from '../state/AppContext';
import { errorText } from '../lib/errorText';
import { apiGet } from '../lib/api';
import { downloadDocument, downloadErrorInfo } from '../lib/download';
import { useNetwork } from '../state/NetworkContext';
import { useRetryOnRestore } from '../lib/useRetryOnRestore';
import { formatDisplayDate } from '../lib/requestShape';
import { baseServiceName } from '../lib/requestDetailsView';
import { isRequestFor, trackingItemFromCase, trackingItemFromRequest } from '../lib/trackingItem';
import { corporateText, programmeNames } from '../lib/corporateMedical';
import { stageTitleKey } from '../lib/requestTracking';
import { placeDisplay } from '../lib/cityNames';
import { Body, Screen, TopBar } from '../components/layout';
import { Card, InfoRow, Spacer, Text } from '../components/ui';
import { AppRefreshControl } from '../components/AppRefreshControl';
import { LoadFailure } from '../components/LoadFailure';
import { useSkeletonGate } from '../components/skeleton/hooks';
import { TrackingSkeleton } from '../components/skeleton/screens';
import { DocRow } from '../components/widgets';
import DocumentHistory from '../components/request/DocumentHistory';
import RequestStatusPill from '../components/request/RequestStatusPill';
import { PrivateCharterStatusChip, PrivateCharterTimelineSection } from '../components/tracking/PrivateCharterTracking';
import { buildPrivateCharterTracking } from '../lib/tracking/privateCharterTracking';
import { isPrivateCharterTracking } from '../lib/tracking/serviceFamily';
import { formatFileSizeText } from '../lib/fileSizeText';

function stageEventsToTimeline(stageEvents, status) {
  const rows = stageEvents.map((ev, i) => ({
    title: ev.stage,
    titleKey: stageTitleKey(ev.stage), // the stored stage key is shown in the person's language
    time: formatDisplayDate(ev.occurredAt),
    detail: ev.note,
    state: i < stageEvents.length - 1 ? 'done' : status === 'completed' || status === 'cancelled' ? 'done' : 'current',
  }));
  if (status !== 'completed' && status !== 'cancelled') {
    rows.push({ title: 'timeline_completed', time: 'timeline_pending', state: 'todo' });
  }
  return rows;
}

function Timeline({ rows }) {
  const { t } = useApp();
  return (
    <View>
      {rows.map((row, i) => {
        const last = i === rows.length - 1;
        return (
          <View key={`${row.title}-${i}`} className={`flex-row gap-3.5 ${last ? '' : 'pb-8'} ${row.state === 'todo' ? 'opacity-50' : ''}`}>
            {!last && <View className="absolute bottom-1 left-[12px] top-[26px] w-0.5 bg-line" />}
            <View className={`h-[26px] w-[26px] items-center justify-center rounded-full ${row.state === 'done' ? 'bg-success' : row.state === 'current' ? 'bg-primary' : 'bg-line'}`}>
              {row.state === 'done' && <Check size={13} color="#fff" strokeWidth={3} />}
              {row.state === 'current' && <Text className="font-inter-black text-[11.5px] text-white">●</Text>}
            </View>
            <View className="flex-1">
              <Text className={`font-inter-bold text-[14.5px] ${row.state === 'current' ? 'text-primary' : ''}`}>{row.state === 'todo' ? t(row.title) : row.titleKey ? t(row.titleKey) : row.title}</Text>
              <Text className="mt-[3px] text-[12.5px] text-faint">{row.state === 'todo' ? t(row.time) : row.time}</Text>
              {row.detail && <Text className="mt-1.5 text-[12.5px] leading-[19px] text-muted">{row.detail}</Text>}
            </View>
          </View>
        );
      })}
    </View>
  );
}

const TABS = [['overview', 'tab_overview'], ['timeline', 'tab_timeline'], ['docs', 'tab_documents']];

// A patient's ServiceRequest (with its linked Case nested inside) and a corporate's Case
// are different shapes from the backend — lib/trackingItem flattens either one into what the UI
// below actually needs, so the rest of the screen doesn't care which it's looking at.
export default function Tracking() {
  const { t, toast } = useApp();
  const params = useLocalSearchParams();
  const isCase = params.kind === 'case';
  const [tab, setTab] = useState(params.tab || 'overview');
  const [loadedItem, setLoadedItem] = useState(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // A patient item is shown only while it belongs to the id on the route: if the id changes while this screen
  // stays mounted, the previous request is not displayed as the new one. A corporate Case is as before.
  const item = isCase || !loadedItem || isRequestFor(loadedItem.rawRequest, params.id) ? loadedItem : null;

  // A corporate Case: fetched once, exactly as before.
  useEffect(() => {
    if (!params.id || !isCase) return;
    const path = isCase ? `/corporate/cases/${params.id}` : `/requests/me/${params.id}`;
    apiGet(path)
      .then((data) => setLoadedItem(isCase ? trackingItemFromCase(data.case) : trackingItemFromRequest(data.request)))
      .catch((err) => { setFailed(true); toast(errorText(err, t)); });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fetch once per id/kind
  }, [params.id, isCase]);

  // A patient's request: loaded on the first focus and again whenever the patient comes back to this screen.
  // What is on screen stays while it reloads (no spinner); a failed reload keeps it and only says so. The
  // failed state is for a screen that never loaded. A response that arrives after blur or unmount is ignored.
  const loaded = useRef(false);
  const loadedForId = useRef(null);
  useFocusEffect(
    useCallback(() => {
      if (!params.id || isCase) return undefined;
      // A different id starts over: nothing is loaded for it yet, and an old failure is not its failure.
      // The same id (coming back to the screen) keeps what is shown and refreshes in the background.
      if (loadedForId.current !== String(params.id)) {
        loadedForId.current = String(params.id);
        loaded.current = false;
        setFailed(false);
      }
      let active = true;
      apiGet(`/requests/me/${params.id}`)
        .then((data) => {
          if (!active) return;
          loaded.current = true;
          setFailed(false);
          setLoadedItem(trackingItemFromRequest(data.request));
        })
        .catch((err) => {
          if (!active) return;
          if (!loaded.current) setFailed(true);
          toast(errorText(err, t));
        });
      return () => { active = false; };
      // eslint-disable-next-line react-hooks/exhaustive-deps -- reload per id and focus; toast does not change what is fetched
    }, [params.id, isCase]),
  );

  // The Private Charter model is built from a patient's raw request only; a corporate Case never reaches it.
  const privateCharter = useMemo(
    () => (!isCase && item?.rawRequest && isPrivateCharterTracking(item.rawRequest) ? buildPrivateCharterTracking(item.rawRequest) : null),
    [isCase, item],
  );

  // Pull-to-refresh: the same request as the first load; the screen stays on screen, and a failed pull keeps it and says so.
  const onRefresh = async () => {
    if (refreshing || !params.id) return;
    setRefreshing(true);
    try {
      const data = await apiGet(isCase ? `/corporate/cases/${params.id}` : `/requests/me/${params.id}`);
      setLoadedItem(isCase ? trackingItemFromCase(data.case) : trackingItemFromRequest(data.request));
    } catch {
      toast(t('sk_refresh_failed'));
    } finally {
      setRefreshing(false);
    }
  };
  // "Try again" after a failed first load.
  const retry = () => {
    setFailed(false);
    apiGet(isCase ? `/corporate/cases/${params.id}` : `/requests/me/${params.id}`)
      .then((data) => setLoadedItem(isCase ? trackingItemFromCase(data.case) : trackingItemFromRequest(data.request)))
      .catch(() => setFailed(true));
  };
  // The connection came back after a first load that failed: it is read again once (lib/useRetryOnRestore.js).
  useRetryOnRestore({ failed, retry: params.id ? retry : null });
  const { isOffline } = useNetwork();
  // A case document goes through the app's authenticated download (it renews an expired session once and says in the person's language what went wrong). Offline the row is switched off, so this is only
  // the safety net for a state that changed since the screen drew.
  const downloadCaseDocument = async (d) => {
    if (isOffline) { toast(t('net_opens_online')); return; }
    try { await downloadDocument(`/documents/${d.id}/file`, d.name); } catch (err) { toast(t(downloadErrorInfo(err).key)); }
  };
  const gate = useSkeletonGate(!item && !failed && Boolean(params.id));
  const refreshControl = <AppRefreshControl refreshing={refreshing} onRefresh={onRefresh} />;

  if (!item) {
    return (
      <Screen>
        <TopBar title={t('tracking_details_title')} />
        {failed || !params.id ? <LoadFailure titleKey="lf_title_tracking" message={t('trk_load_failed')} onRetry={params.id ? retry : undefined} /> : null}
        {!failed && params.id && gate.visible ? <TrackingSkeleton label={t('sk_loading_tracking')} /> : null}
      </Screen>
    );
  }

  return (
    <Screen>
      <TopBar title={t('tracking_details_title')} />
      <View className="flex-row items-center justify-between bg-white px-[18px] py-3.5">
        <Text className="font-inter-black text-[14.5px] text-navy">{item.referenceNumber} · {baseServiceName(item, t)}</Text>
        {privateCharter ? <PrivateCharterStatusChip model={privateCharter} compact /> : <RequestStatusPill pill={item.reviewPill} status={item.status} />}
      </View>
      <View className="flex-row border-b border-line bg-white">
        {TABS.map(([id, key]) => (
          <Pressable key={id} onPress={() => setTab(id)} className={`flex-1 items-center border-b-2 py-3 ${tab === id ? 'border-primary' : 'border-transparent'}`}>
            <Text className={`font-inter-bold text-[13px] ${tab === id ? 'text-primary' : 'text-faint'}`}>{t(key)}</Text>
          </Pressable>
        ))}
      </View>

      {tab === 'overview' && (
        <Body contentClassName="p-[18px]" refreshControl={refreshControl}>
          <Card className="p-[18px]">
            <InfoRow className="py-[13px]" label={t('lbl_status')} valueNode={privateCharter ? <PrivateCharterStatusChip model={privateCharter} compact /> : <RequestStatusPill pill={item.reviewPill} status={item.status} />} />
            <InfoRow className="py-[13px]" label={t('lbl_service')} value={baseServiceName(item, t)} />
            {item.corporate ? (
              <>
                <InfoRow className="py-[13px]" label={corporateText(t, 'corp_company')} value={item.corporate.company} />
                <InfoRow className="py-[13px]" label={corporateText(t, 'corp_employees')} value={String(item.corporate.employees)} />
                <InfoRow className="py-[13px]" label={corporateText(t, 'corp_programmes')} value={programmeNames(item.corporate.programmes, t).join(', ')} />
                {item.corporate.preferredDate ? <InfoRow className="py-[13px]" label={corporateText(t, 'corp_preferred_date')} value={formatDisplayDate(item.corporate.preferredDate)} /> : null}
                {item.corporate.officeAddress ? <InfoRow className="py-[13px]" label={corporateText(t, 'corp_office_address')} value={item.corporate.officeAddress} /> : null}
                {item.corporate.officeCountry ? <InfoRow className="py-[13px]" label={corporateText(t, 'corp_office_country')} value={item.corporate.officeCountry} /> : null}
              </>
            ) : item.homeHealthcare ? (
              <InfoRow className="py-[13px]" label={t('field_home_address')} value={item.origin} />
            ) : item.teleConsultation ? (
              <InfoRow className="py-[13px]" label={t('field_current_address')} value={item.origin} />
            ) : (
              <>
                {/* the city, region and country in the person's language (display only, lib/cityNames.js) */}
                <InfoRow className="py-[13px]" label={t('lbl_from')} value={placeDisplay(item.origin)} />
                <InfoRow className="py-[13px]" label={t('lbl_to')} value={placeDisplay(item.destination)} />
              </>
            )}
            <InfoRow className="py-[13px]" label={item.corporate ? corporateText(t, 'corp_employee_name') : t(item.mortal ? 'lbl_deceased_name' : 'lbl_patient')} value={item.patientLabel} />
            <InfoRow className="py-[13px]" last label={t('lbl_reference_number')} value={item.referenceNumber} />
          </Card>
        </Body>
      )}
      {tab === 'timeline' && (
        <Body contentClassName="px-[18px] py-6" refreshControl={refreshControl}>
          {privateCharter ? <PrivateCharterTimelineSection model={privateCharter} /> : <Timeline rows={stageEventsToTimeline(item.stageEvents, item.status)} />}
        </Body>
      )}
      {tab === 'docs' && (
        <Body contentClassName="p-[18px]" refreshControl={refreshControl}>
          {item.workflow ? (
            // A request in the review workflow lists its own documents (every version, with how each stands).
            // Display only: these are not opened or downloaded from here.
            <DocumentHistory request={item.request} className="" />
          ) : (
            <>
              {item.documents.length === 0 && <Text className="py-6 text-center text-[13px] text-faint">{t('rd_no_documents')}</Text>}
              {item.documents.map((d) => (
                <DocRow key={d.id} label={d.name} meta={d.fileSizeBytes ? formatFileSizeText(d.fileSizeBytes) : ''} offline={isOffline} onPress={() => downloadCaseDocument(d)} />
              ))}
            </>
          )}
          <Spacer min={14} />
        </Body>
      )}
    </Screen>
  );
}
