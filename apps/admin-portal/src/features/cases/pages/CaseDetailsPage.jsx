import { useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Download, Eye, FileQuestion, FileText, RefreshCw } from 'lucide-react';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { PageLoader } from '@/components/ui/Loading';
import { usePageTitle } from '@/hooks/usePageTitle';
import { DetailSection, Field, FieldList } from '../../requests/components/DetailSection';
import { documentActions } from '../../requests/documentActions.mjs';
import { RevokeShareDialog } from '../../requests/components/ShareDialogs';
import { formatCalendarDay, formatDateTime } from '../../requests/format';
import { capitalise, careLevelLabel, criticalLevelLabel, equipmentList, mobilityLabel, oxygenLabel, travelTypeLabel, tripCountries } from '../../requests/requestDetails.mjs';
import { useDocumentActions } from '../../requests/useDocumentActions';
import { saveBlob } from '../../requests/saveBlob';
import { useRequestDetails } from '../../requests/useRequestDetails';
import { downloadCaseDocument, getGroundShareStatus } from '../api';
import { formatBytes } from '../../requests/requestDetails.mjs';
import { careRequirementLabel, caretakerTypesLabel, caseSource, caseStatusLabel, caseStatusTone, caseUrgencyLabel, commercialOxygenLabel, commercialSource, consultationTypeLabel, corporateProgrammesLabel, descriptionFieldLabel, documentView, formatCaseDescription, groundSource, homecareSource, isMortalServiceKey, linkedRequest, locationLabels, marineSource, mergeCaseDocuments, mortalSource, mvtSource, mvtSpecialtyLabel, reviewRequestId, sortStageEvents, sourceDocumentFor, transferScopeLabel, transportModeLabel, validCaseId } from '../caseView.mjs';
import QuotationSection from '../../quotations/components/QuotationSection';
import { useQuotations } from '../../quotations/useQuotations';
import { useCaseDetails } from '../useCaseDetails';
import { useMortalShares } from '../useMortalShares';
import { mortalDocumentSharing } from '../mortalShares.mjs';
import { useHomecareShares } from '../useHomecareShares';
import { homecareDocumentSharing } from '../homecareShares.mjs';
import { HomecareSharing } from '../components/HomecareSharing';
import CaseActions from '../components/CaseActions';
import TeleMedicalReview from '../components/TeleMedicalReview';

// One operational Case (GET /admin/cases/:id). The only change offered here is Cancel / Complete (CaseActions). Case documents are downloaded through the
// request they came from, with the same rules as on the request page (clean and current). Commercial Stretcher / Wheelchair requests are not in that workflow:
// their Case carries `commercialSource` and has its own download, and the request API is not called. Human Mortal Remains is the same: its Case carries `mortalSource`,
// its documents are downloaded from the Case, and its Bitrix sharing (explicit Admin authorize / revoke / retry, one document at a time) is asked through the request id it supplies.
// Home Healthcare carries `homecareSource`: its sharing is automatic, so the page shows its status and offers only Retry and Revoke (no Authorize, no download).
export default function CaseDetailsPage() {
  const { id } = useParams();
  const validId = validCaseId(id);
  const { caseRecord, loading, error, notFound, reload } = useCaseDetails(validId);
  usePageTitle(caseRecord ? caseRecord.referenceNumber : 'Case');

  const request = linkedRequest(caseRecord);
  const commercial = commercialSource(caseRecord);
  const mortal = mortalSource(caseRecord);
  const homecare = homecareSource(caseRecord);
  const ground = groundSource(caseRecord);
  const mvt = mvtSource(caseRecord);
  const marine = marineSource(caseRecord);
  // The source request carries the scan and review state of each document; without it nothing is offered.
  const source = useRequestDetails(reviewRequestId(caseRecord));
  const qs = useQuotations(request ? caseRecord.id : null);
  const docs = useDocumentActions(request?.id ?? null, { onChanged: source.reload });
  const [caseDownload, setCaseDownload] = useState({ id: null, error: null });
  const caseDownloading = useRef(false);
  // Human Mortal Remains share status (requestId null for every other Case: nothing is fetched). Always called, so hook order never changes.
  const shares = useMortalShares(mortal ? mortal.requestId : null, { onChanged: reload });
  // Home Healthcare and Ground Ambulance automatic sharing status.
  const hhc = useHomecareShares(homecare ? homecare.requestId : null, { onChanged: reload });
  const ga = useHomecareShares(ground ? ground.requestId : null, { onChanged: reload, fetcher: getGroundShareStatus, statusKey: 'ground' });

  const downloadFromCase = async (d) => {
    if (caseDownloading.current) return;
    caseDownloading.current = true;
    setCaseDownload({ id: d.id, error: null });
    try {
      const { blob, filename } = await downloadCaseDocument(caseRecord.id, d);
      saveBlob(blob, filename);
      setCaseDownload({ id: null, error: null });
    } catch (err) {
      setCaseDownload({ id: null, error: `"${d.name}" could not be downloaded. ${err.message}` });
      if (err.status === 404 || err.status === 409) reload(); // the document is no longer what the page showed
    } finally {
      caseDownloading.current = false;
    }
  };

  const backLink = (
    <Link to="/cases" className="inline-flex items-center gap-1.5 text-sm font-semibold text-brand-700 hover:underline focus:outline-none focus-visible:ring-4 focus-visible:ring-brand-100">
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      Back to Cases
    </Link>
  );

  if (!validId || notFound) {
    return (
      <div className="space-y-6">
        {backLink}
        <EmptyState icon={FileQuestion} title="Case not found" description="This Case does not exist." />
      </div>
    );
  }
  if (!caseRecord) {
    if (error) {
      return (
        <div className="space-y-6">
          {backLink}
          <Alert tone="error">{error}</Alert>
          <Button variant="secondary" onClick={reload} loading={loading}>
            <RefreshCw className="h-4 w-4" />
            Try again
          </Button>
        </div>
      );
    }
    return <PageLoader />;
  }

  const c = caseRecord;
  const events = sortStageEvents(c.stageEvents);
  const baseDocuments = (c.documents ?? []).map(documentView);
  const documents = mergeCaseDocuments(baseDocuments, qs.notFound ? [] : qs.data?.quotations, c.referenceNumber);
  // Merge safe requestDetails from GET /admin/cases/:id with any service-specific source and (for review-workflow Cases) GET /admin/requests/:id.
  const requestDetails = c.requestDetails ?? null;
  const sourceRequest = commercial ?? mortal ?? homecare ?? ground ?? mvt ?? marine ?? source.request ?? requestDetails;
  const mergedRequest = { ...(source.request ?? {}), ...(sourceRequest ?? {}), ...(requestDetails ?? {}) };
  const serviceKey = mergedRequest.serviceKey ?? null;
  const places = locationLabels(serviceKey);
  const oxygenValue = mergedRequest.oxygenRequired != null
    ? oxygenLabel(mergedRequest)
    : mergedRequest.equipOxygen != null
      ? commercialOxygenLabel(mergedRequest)
      : null;
  const otherEquipment = equipmentList({
    equipCardiacMonitor: mergedRequest.equipCardiacMonitor,
    equipVentilator: mergedRequest.equipVentilator,
  });
  const preferredDateValue = mergedRequest.preferredDate ?? null;
  const rawDescription = mergedRequest.description ?? c.description;
  const descriptionValue = formatCaseDescription(rawDescription);
  const bitrixLink = ground?.bitrixDealLink ?? mvt?.bitrixDealLink ?? marine?.bitrixDealLink ?? null;
  const caseDocuments = Boolean(commercial || mortal || homecare || ground || mvt || marine); // Case documents, never taken from the request review API
  const hhcViews = homecare
    ? Object.fromEntries(baseDocuments.map((d) => [d.id, homecareDocumentSharing(d, hhc.shares[d.id], { note: hhc.notes[d.id], sharing: hhc.sharing, loaded: hhc.loaded })]))
    : {};
  const hhcAttention = Object.values(hhcViews).filter((view) => view?.attention).length;
  const gaViews = ground
    ? Object.fromEntries(baseDocuments.map((d) => [d.id, homecareDocumentSharing(d, ga.shares[d.id], { note: ga.notes[d.id], sharing: ga.sharing, loaded: ga.loaded, service: 'ground' })]))
    : {};
  const gaAttention = Object.values(gaViews).filter((view) => view?.attention).length;
  const requestDocuments = caseDocuments ? [] : source.request?.requestDocuments ?? [];
  // A Commercial request has no review page to link to.
  const reference = request && (caseDocuments
    ? <span className="font-semibold text-ink">{request.referenceNumber}</span>
    : (
      <Link to={`/requests/${request.id}`} className="font-semibold text-brand-700 hover:underline focus:outline-none focus-visible:ring-4 focus-visible:ring-brand-100">
        {request.referenceNumber}
      </Link>
    ));

  return (
    <div className="space-y-6">
      {backLink}

      <header className="rounded-xl border border-slate-200 bg-white p-5 shadow-card">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-2xl font-bold tracking-tight text-ink">{c.referenceNumber}</h1>
              <Badge tone={caseStatusTone(c.status)}>{caseStatusLabel(c.status)}</Badge>
            </div>
            <p className="mt-1 text-base font-medium text-slate-800">{c.patientName}</p>
            <p className="mt-0.5 text-sm text-slate-500">
              Opened {formatDateTime(c.createdAt)} · {caseSource(c)}
            </p>
            {request && (
              <p className="mt-2 text-sm text-slate-600">
                From request{' '}
                {reference}
              </p>
            )}
          </div>
          <Button variant="secondary" onClick={() => { reload(); if (homecare) hhc.reload(); }} disabled={loading}>
            <RefreshCw className={loading ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
            Refresh
          </Button>
        </div>
        {error && <Alert tone="error" className="mt-4">{error}</Alert>}
      </header>

      {docs.notice && <Alert tone={docs.notice.tone}>{docs.notice.text}</Alert>}
      {caseDownload.error && <Alert tone="error">{caseDownload.error}</Alert>}
      {mortal && shares.notice && <Alert tone={shares.notice.tone}>{shares.notice.text}</Alert>}
      {mortal && shares.error && <Alert tone="warning">The Bitrix sharing status could not be loaded, so sharing cannot be changed right now. {shares.error}</Alert>}

      {homecare && hhc.notice && <Alert tone={hhc.notice.tone}>{hhc.notice.text}</Alert>}
      {homecare && hhc.error && <Alert tone="warning">The Bitrix sharing status could not be loaded, so sharing cannot be changed right now. {hhc.error}</Alert>}
      {hhcAttention > 0 && (
        <Alert tone="error">
          {hhcAttention === 1 ? '1 report needs attention' : `${hhcAttention} reports need attention`} in Bitrix Deal sharing. See each report below.
        </Alert>
      )}
      {ground && ga.notice && <Alert tone={ga.notice.tone}>{ga.notice.text}</Alert>}
      {ground && ga.error && <Alert tone="warning">The Bitrix sharing status could not be loaded, so sharing cannot be changed right now. {ga.error}</Alert>}
      {gaAttention > 0 && (
        <Alert tone="error">
          {gaAttention === 1 ? '1 report needs attention' : `${gaAttention} reports need attention`} in Bitrix Deal sharing. See each report below.
        </Alert>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          {/* Private Charter, Commercial, HMR, Homecare, Ground Ambulance and MVT Cases: the section hides itself when the server says this Case has no quotations. */}
          {request && <QuotationSection caseId={c.id} caseReference={c.referenceNumber} quotationsState={qs} />}

          <DetailSection title="Service">
            <FieldList>
              <Field label="Service type" value={c.serviceType} />
              <Field label="Patient relationship" value={mergedRequest.patientRelationship} optional />
              <Field label="Urgency" value={caseUrgencyLabel(c.urgency)} optional />
              <Field label={places.origin} value={c.origin} />
              <Field label="Origin country" value={tripCountries(sourceRequest).origin} optional />
              <Field label={places.destination} value={c.destination || null} optional />
              <Field label="Destination country" value={tripCountries(sourceRequest).destination ?? mergedRequest.destinationCountry} optional />
              {serviceKey !== 'privatecharter' && <Field label="Country" value={c.country} optional />}
              <Field label="Consultation type" value={consultationTypeLabel(mergedRequest.consultationType)} optional />
              <Field label="Scope" value={transferScopeLabel(mergedRequest.transferScope)} optional />
              <Field label="Transport mode" value={transportModeLabel(mergedRequest.transportMode)} optional />
              <Field label="Travel type" value={travelTypeLabel(mergedRequest.travelType)} optional />
              <Field label="Specialty" value={mvtSpecialtyLabel(mergedRequest)} optional />
              <Field label="Caretaker types" value={caretakerTypesLabel(mergedRequest.caretakerTypes)} optional />
              <Field label="Care requirement" value={careRequirementLabel(mergedRequest.careRequirement)} optional />
              <Field label="Care level" value={careLevelLabel(mergedRequest.careLevel ?? c.careLevel)} optional />
              <Field label="Critical level" value={criticalLevelLabel(mergedRequest.criticalLevel)} optional />
              <Field label="Mobility" value={mobilityLabel(mergedRequest.mobility)} optional />
              <Field label="Oxygen required" value={oxygenValue} optional />
              <Field label="Equipment" value={otherEquipment.length ? otherEquipment.join(', ') : null} optional />
              <Field label={serviceKey === 'medvalue' ? 'Preferred treatment date' : 'Preferred date'} value={preferredDateValue ? formatCalendarDay(preferredDateValue) : null} optional />
              <Field label="Place of death" value={mergedRequest.placeOfDeath} optional />
              <Field label="Date of death" value={mergedRequest.dateOfDeath ? formatCalendarDay(mergedRequest.dateOfDeath) : null} optional />
              <Field label="Company name" value={mergedRequest.companyName} optional />
              <Field label="Employees" value={mergedRequest.employeeCount} optional />
              <Field label="Programmes" value={corporateProgrammesLabel(mergedRequest.selectedProgrammes)} wide optional />
              <Field label="Policy reference" value={c.policyReference} optional />
              <Field label={descriptionFieldLabel(serviceKey)} value={descriptionValue} wide optional />
              <Field label="Additional information" value={c.additionalInfo} wide optional />
              <Field label="Special requirements" value={c.specialRequirements} wide optional />
            </FieldList>
          </DetailSection>

          <DetailSection title={`Documents (${documents.length})`}>
            {documents.length === 0 ? (
              <p className="text-sm text-slate-500">No documents are attached to this Case.</p>
            ) : (
              <ul className="space-y-3" aria-label="Case documents">
                {documents.map((d) => {
                  const original = d.isQuotation ? null : sourceDocumentFor(d, requestDocuments);
                  const sharing = mortal && !d.isQuotation
                    ? mortalDocumentSharing(d, shares.shares[d.id], { sharesLoaded: shares.loaded })
                    : null;
                  const canDownload = d.isQuotation
                    ? d.downloadable === true
                    : caseDocuments
                      ? d.downloadable === true
                      : original
                        ? documentActions(original, source.request).download
                        : false;
                  const downloading = d.isQuotation
                    ? qs.fileBusyId === d.quotation.id
                    : caseDocuments
                      ? caseDownload.id === d.id
                      : docs.downloadingId === original?.id;
                  const busy = d.isQuotation
                    ? qs.fileBusyId != null
                    : caseDocuments
                      ? caseDownload.id != null
                      : docs.downloadingId != null;
                  const download = () => (d.isQuotation ? qs.openFile(d.quotation, c.referenceNumber, 'download') : caseDocuments ? downloadFromCase(d) : docs.download(original));
                  return (
                    <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 p-4">
                      <div className="flex min-w-0 items-start gap-3">
                        <FileText className="mt-0.5 h-5 w-5 shrink-0 text-slate-400" aria-hidden="true" />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="break-words text-sm font-semibold text-ink">{d.name}</p>
                            {d.pendingScan && <Badge tone="warning">Virus scan pending</Badge>}
                            {d.scanFailed && <Badge tone="danger">Scan failed</Badge>}
                          </div>
                          <p className="text-xs text-slate-500">
                            {[d.type, formatBytes(d.sizeBytes), d.uploadedAt ? `Added ${formatDateTime(d.uploadedAt)}` : null].filter(Boolean).join(' · ')}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {d.isQuotation && canDownload && (
                          <Button variant="secondary" size="sm" aria-label={`View ${d.name}`} loading={downloading} disabled={busy} onClick={() => qs.openFile(d.quotation, c.referenceNumber, 'view')}>
                            {!downloading && <Eye className="h-4 w-4" />}
                            View PDF
                          </Button>
                        )}
                        {canDownload && (
                          <Button variant="secondary" size="sm" aria-label={`Download ${d.name}`} loading={downloading} disabled={busy} onClick={download}>
                            {!downloading && <Download className="h-4 w-4" />}
                            Download
                          </Button>
                        )}
                      </div>
                      {hhcViews[d.id] && <HomecareSharing doc={d} view={hhcViews[d.id]} share={hhc.shares[d.id]} actions={hhc} />}
                      {gaViews[d.id] && <HomecareSharing doc={d} view={gaViews[d.id]} share={ga.shares[d.id]} actions={ga} />}
                      {sharing?.visible && (
                        <div className="w-full border-t border-slate-100 pt-3" aria-label={`Bitrix sharing of ${d.name}`}>
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="min-w-0">
                              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Bitrix Deal sharing</p>
                              {sharing.view ? (
                                <div className="mt-1 flex flex-wrap items-center gap-2">
                                  <Badge tone={sharing.view.tone}>{sharing.view.label}</Badge>
                                  {sharing.view.tryText && <span className="text-xs text-slate-500">{sharing.view.tryText}</span>}
                                </div>
                              ) : (
                                <p className="mt-1 text-sm text-slate-600">Not shared. Nothing is sent to the Deal unless you authorize this document.</p>
                              )}
                            </div>
                            <div className="flex flex-wrap gap-2">
                              {sharing.canAuthorize && (
                                <Button size="sm" aria-label={`Authorize ${d.name} for the Bitrix Deal`} loading={shares.busyId === d.id} disabled={shares.busyId != null || shares.revoke != null} onClick={() => shares.authorize(d)}>
                                  Authorize sharing
                                </Button>
                              )}
                              {sharing.view?.canRetry && (
                                <Button variant="secondary" size="sm" aria-label={`Retry sharing of ${d.name}`} loading={shares.busyId === d.id} disabled={shares.busyId != null || shares.revoke != null} onClick={() => shares.retry(shares.shares[d.id], d)}>
                                  Retry
                                </Button>
                              )}
                              {sharing.view?.canRevoke && (
                                <Button variant="secondary" size="sm" aria-label={`Revoke sharing of ${d.name}`} disabled={shares.busyId != null || shares.revoke != null} onClick={() => shares.openRevoke(shares.shares[d.id], d)}>
                                  Revoke
                                </Button>
                              )}
                            </div>
                          </div>
                          {sharing.view?.error && sharing.view.attention && <p className="mt-2 break-words text-xs text-slate-500">Last problem: {sharing.view.error}</p>}
                          {sharing.view?.detail && <p className="mt-2 break-words text-xs text-slate-500">{sharing.view.detail}</p>}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {mortal && baseDocuments.length > 0 && !shares.error && !shares.loaded && <p className="mt-3 text-xs text-slate-500">Loading the Bitrix sharing status…</p>}
            {mortal && shares.loaded && baseDocuments.length > 0 && !baseDocuments.some((d) => d.shareable === true || shares.shares[d.id]) && (
              <p className="mt-3 text-xs text-slate-500">None of these documents can be shared with the Bitrix Deal (only a clean, verified Supporting Document can).</p>
            )}
            {homecare && baseDocuments.length > 0 && hhc.loading && <p className="mt-3 text-xs text-slate-500">Loading the Bitrix sharing status…</p>}
            {homecare && baseDocuments.length > 0 && (
              <p className="mt-3 text-xs text-slate-500">
                {/* Says nothing about sharing until the server's status is loaded: the page must not claim either way. */}
                {hhc.loaded && hhc.sharing?.active === false && 'Automatic sharing is currently disabled. HHC medical reports are not being sent to Bitrix. '}
                {hhc.loaded && hhc.sharing?.active === true && 'Home Healthcare reports are shared automatically. '}
                Home Healthcare reports cannot be downloaded from the Admin Portal.
              </p>
            )}
            {ground && baseDocuments.length > 0 && ga.loading && <p className="mt-3 text-xs text-slate-500">Loading the Bitrix sharing status…</p>}
            {ground && baseDocuments.length > 0 && (
              <p className="mt-3 text-xs text-slate-500">
                {ga.loaded && ga.sharing?.active === false && 'Automatic sharing is currently disabled. Ground Ambulance medical reports are not being sent to Bitrix. '}
                {ga.loaded && ga.sharing?.active === true && 'Ground Ambulance reports are shared automatically.'}
              </p>
            )}
            {baseDocuments.length > 0 && !request && <p className="mt-3 text-xs text-slate-500">Documents of Cases submitted by a corporate cannot be downloaded from the Admin Portal.</p>}
            {request && !caseDocuments && source.error && !source.request && <p className="mt-3 text-xs text-slate-500">Download is unavailable because the source request could not be loaded.</p>}
          </DetailSection>

          <DetailSection title="Stage timeline">
            {events.length === 0 ? (
              <p className="text-sm text-slate-500">No stage changes recorded.</p>
            ) : (
              <ol className="relative space-y-5 border-l border-slate-200 pl-6" aria-label="Stage timeline">
                {events.map((e) => (
                  <li key={e.id} className="relative">
                    <span className="absolute -left-[1.9rem] top-1.5 h-3 w-3 rounded-full bg-brand-600 ring-4 ring-white" aria-hidden="true" />
                    <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                      <p className="text-sm font-semibold text-ink">{caseStatusLabel(e.stage)}</p>
                      <time dateTime={e.occurredAt} className="text-xs text-slate-500">{formatDateTime(e.occurredAt)}</time>
                    </div>
                    {e.note && <p className="break-words text-sm text-slate-600">{e.note}</p>}
                  </li>
                ))}
              </ol>
            )}
          </DetailSection>
        </div>

        <div className="space-y-6">
          <DetailSection title="Current stage">
            <Badge tone={caseStatusTone(c.status)}>{caseStatusLabel(c.status)}</Badge>
            {c.updatedAt && <p className="mt-2 text-xs text-slate-500">Last updated {formatDateTime(c.updatedAt)}</p>}
          </DetailSection>

          <CaseActions key={c.id} caseRecord={c} serviceKey={sourceRequest?.serviceKey} onChanged={reload} />
          <TeleMedicalReview key={`tele-mr-${c.id}`} caseRecord={c} serviceKey={serviceKey} onChanged={reload} />

          <DetailSection title="Patient information">
            <FieldList>
              <Field label={isMortalServiceKey(serviceKey) ? 'Deceased name' : 'Patient name'} value={c.patientName} wide />
              <Field label="Age" value={c.patientAge} />
              <Field label="Gender" value={capitalise(c.patientGender)} />
              <Field label="Patient contact" value={c.patientContact} wide optional />
              <Field label="Current location" value={mergedRequest.patientLocation} wide optional />
              <Field label="Relationship" value={mergedRequest.relationship} optional />
              <Field label="Relationship to patient" value={mergedRequest.patientRelationship} optional />
              <Field label="Relationship to deceased" value={mergedRequest.deceasedRelation} optional />
            </FieldList>
          </DetailSection>

          <DetailSection title="Linked request">
            {request ? (
              reference
            ) : (
              <p className="text-sm text-slate-500">This Case was not opened from a patient request.</p>
            )}
          </DetailSection>

          {bitrixLink && (
            <DetailSection title="Bitrix Deal">
              <FieldList>
                <Field label={bitrixLink.entityType === 'spa' ? 'SPA Item ID' : 'Deal ID'} value={bitrixLink.bitrixDealId || 'Pending'} />
                <Field label="Category" value={bitrixLink.categoryId != null ? String(bitrixLink.categoryId) : '18'} />
                <Field label="Sync status" value={capitalise(bitrixLink.syncStatus)} />
                <Field label="Bitrix stage" value={bitrixLink.stageId} optional />
                <Field label="Last synced" value={bitrixLink.lastSyncedAt ? formatDateTime(bitrixLink.lastSyncedAt) : null} optional />
                <Field label="Last error" value={bitrixLink.lastError} wide optional />
              </FieldList>
            </DetailSection>
          )}
        </div>
      </div>
      {mortal && shares.revoke && (
        <RevokeShareDialog
          key={shares.revoke.share.id}
          doc={{ originalName: shares.revoke.doc.name }}
          busy={shares.revoke.busy}
          error={shares.revoke.error}
          onConfirm={shares.submitRevoke}
          onCancel={shares.closeRevoke}
        />
      )}
      {homecare && hhc.revoke && (
        <RevokeShareDialog
          key={hhc.revoke.share.id}
          permanent
          doc={{ originalName: hhc.revoke.doc.name }}
          busy={hhc.revoke.busy}
          error={hhc.revoke.error}
          onConfirm={hhc.submitRevoke}
          onCancel={hhc.closeRevoke}
        />
      )}
      {homecare && hhc.confirm && (
        <ConfirmDialog
          open
          title="Have you checked the Deal in Bitrix24?"
          description={hhc.confirm.doc.name}
          confirmLabel="It is not there: retry"
          onConfirm={hhc.confirmRetry}
          onCancel={hhc.closeRetry}
        >
          <Alert tone="warning">The earlier upload could not be confirmed. Retry only if this report is not on the Deal, otherwise it may be attached twice.</Alert>
        </ConfirmDialog>
      )}
      {ground && ga.revoke && (
        <RevokeShareDialog
          key={ga.revoke.share.id}
          permanent
          doc={{ originalName: ga.revoke.doc.name }}
          busy={ga.revoke.busy}
          error={ga.revoke.error}
          onConfirm={ga.submitRevoke}
          onCancel={ga.closeRevoke}
        />
      )}
      {ground && ga.confirm && (
        <ConfirmDialog
          open
          title="Have you checked the Deal in Bitrix24?"
          description={ga.confirm.doc.name}
          confirmLabel="It is not there: retry"
          onConfirm={ga.confirmRetry}
          onCancel={ga.closeRetry}
        >
          <Alert tone="warning">The earlier upload could not be confirmed. Retry only if this report is not on the Deal, otherwise it may be attached twice.</Alert>
        </ConfirmDialog>
      )}
    </div>
  );
}
