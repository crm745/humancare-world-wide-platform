// What the Request Details screen shows, worked out from the request the API returns (GET /requests/me/:id).
// Pure (no React, no native modules), so it can be unit-tested. The screen only draws what this returns.
//
// Rules in one place:
//   - a row whose value is empty (null, undefined, blank, or the text "null" / "undefined") is never returned;
//   - every stored key or English word is shown through i18n (gender, relation, travel and transfer type,
//     mobility, urgency, equipment, care level), and a value we do not know is shown as it was stored;
//   - a date-only value (preferredDate, dateOfDeath) is read in UTC, so it never moves to the day before;
//   - the step and stage name of a live case come from trackingPosition, the Tracking screen's own function.
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import SERVICES from '../data/services.json';
import { URGENCY_FALLBACK_LABELS } from '../data/mock';
import { getDateLocale, formatDate, formatDayMonth, formatTime } from './dateFormat';
import { displayNameOf } from './countryNames';
import { careLevelText, storedServiceName, toUiStatus } from './requestShape';
import { TRACKING_STEPS, isCommercialAirRequest, isMvtRequest, stepsFor, trackingPosition } from './requestTracking';
import { documentHistory, reviewBanner, reviewState } from './requestDocuments';
import { formatSize } from './documentHistoryView';
import { badgeFor, serviceKeyOf, serviceTitleKey } from './myRequestsView';
import { isNewTeleRequest, TELE_SCOPE_LABEL_KEYS, TELE_TYPE_LABEL_KEYS } from './teleConsultation';
import { corporateFromRequest, corporateText, isNewCorporateRequest } from './corporateMedical';
import { isEmptyValue } from './emptyValue';
import { MORTAL_MODE_LABEL_KEYS, MORTAL_SCOPE_LABEL_KEYS, hasScopeAndMode, userDetailsOf } from './mortalRemains';
import { homeCareFromRequest, homeText, parseHomeDescription } from './homeHealthcare';
import { isNewMvtRequest, mvtFromRequest, mvtText } from './medicalValueTravel';
import { isNewMarineRequest, marineFromRequest, marineText } from './marineMedicalSafety';
import { parseOrganDescription } from './privateCharter';

export const STEP_COUNT = TRACKING_STEPS.length;

// ---- small helpers -------------------------------------------------------------------------------------------------

// The text of a value, or '' when there is nothing worth showing (lib/emptyValue.js: never "null", "undefined" or a lone dash).
export function textOf(value) {
  return isEmptyValue(value) ? '' : String(value).trim();
}

const baseKeyOf = (request) => String((request && request.serviceKey) || '').split('_')[0];
const suffixOf = (request) => String((request && request.serviceKey) || '').split('_').slice(1).join('_');

// ---- the status badge (the colours are the shared mapping of lib/myRequestsView.js STATUS_BADGE: the same on Home, My Requests, Request Details and the Tracking banner) --------------

const STATUS_I18N = { submitted: 'status_submitted', in_progress: 'status_progress', completed: 'status_completed', cancelled: 'status_cancelled' };

// HMR only: the Case status (what the Bitrix stage sync and the admins write) leads a request status that lags behind it; a cancelled request or Case is never overridden.
function effectiveStatus(request) {
  const status = request && request.status;
  const caseStatus = request && request.case && request.case.status;
  if (!isMortalKey(request) || status === 'cancelled' || caseStatus === 'cancelled') return status;
  if (caseStatus === 'completed') return 'completed';
  if (caseStatus === 'in_progress' && status !== 'completed') return 'in_progress';
  return status;
}

export function statusBadge(request, t) {
  const status = effectiveStatus(request);
  const { bg, fg } = badgeFor(toUiStatus(status)); // an unknown status is neutral grey
  // Commercial Airlines and MVT: an accepted quotation on a request that is still "submitted" (or "scheduled" for MVT) reads "Quote approved". Display only: the request's status is untouched.
  const commercialQuote = status === 'submitted' && isCommercialAirRequest(request) && request.quotationAccepted === true;
  const mvtQuote = (status === 'submitted' || status === 'scheduled') && isMvtRequest(request) && request.mvtTracking?.quotationAccepted === true;
  // HMR only: while request status stays "submitted", surface verified payment confirmation or quotation acceptance without changing request status.
  const hmr = isMortalKey(request) && request && request.hmrTracking;
  const hmrPaid = status === 'submitted' && Boolean(hmr && hmr.paymentConfirmed === true);
  const hmrQuote = status === 'submitted' && !hmrPaid && Boolean(hmr && hmr.quotationAccepted === true);
  const key = hmrPaid ? 'acs_payment_confirmed' : (commercialQuote || mvtQuote || hmrQuote) ? 'trk_chip_quote' : STATUS_I18N[status];
  return { bg, fg, label: key ? t(key) : textOf(status) };
}

// ---- the service ------------------------------------------------------------------------------------------------------

// The service's name without the "— Stretcher (CAS)" / "— Within India" suffix, in the app's language.
export function baseServiceName(request, t) {
  const key = serviceKeyOf(request);
  const titleKey = key === 'privatecharter' ? 'air_opt_charter_title' : key === 'commercialair' ? 'air_opt_commercial_title' : serviceTitleKey(key);
  if (titleKey) return t(titleKey);
  if (SERVICES[key] && SERVICES[key].title) return SERVICES[key].title;
  return textOf(storedServiceName(request && request.serviceType));
}

export const isMortalKey = (request) => /^mortal(_|$)/.test((request && request.serviceKey) || '');
// Patient transport: the services that ask for care level, mobility and equipment.
export const isTransportRequest = (request) => ['air', 'privatecharter', 'commercialair', 'ground'].includes(baseKeyOf(request));

// "stretcher" / "wheelchair" from "commercialair_stretcher"; "domestic" / "international" from "mortal_domestic".
export function travelTypeKey(request) {
  if (baseKeyOf(request) !== 'commercialair') return null;
  const s = suffixOf(request);
  return s === 'stretcher' || s === 'wheelchair' ? `rd_travel_${s}` : null;
}
export function transferTypeKey(request) {
  if (baseKeyOf(request) !== 'mortal') return null;
  const s = suffixOf(request);
  return s === 'domestic' || s === 'international' ? `rd_transfer_${s}` : null;
}

// ---- values ----------------------------------------------------------------------------------------------------------

// Male / male / MALE -> the language's word; anything else as stored.
export function genderLabel(value, t) {
  const v = textOf(value).toLowerCase();
  if (['male', 'female', 'other', 'prefer_not_to_say'].includes(v)) return t(`gender_${v}`);
  return textOf(value);
}

// A country name as stored (non-Charter), or an ISO code ("AE", Charter) as its name.
export function countryLabel(value) {
  const v = textOf(value);
  if (/^[A-Za-z]{2}$/.test(v)) return displayNameOf(v.toUpperCase()) || v;
  return v;
}

// "+91 98765 43210" from "+919876543210" or "+91 9876543210"; the stored text when it cannot be read as a number.
export function phoneLabel(value) {
  const v = textOf(value);
  if (!v) return '';
  try {
    const parsed = parsePhoneNumberFromString(v.startsWith('+') ? v : `+${v.replace(/\D/g, '')}`);
    if (parsed && parsed.isValid()) return parsed.formatInternational();
  } catch {
    // not a phone number we can read: show it as stored
  }
  return v;
}

const RELATIONS = ['Father', 'Mother', 'Brother', 'Sister', 'Spouse', 'Son', 'Daughter', 'Friend', 'Other'];
export const relationLabel = (value, t) => {
  const v = textOf(value);
  return RELATIONS.includes(v) ? t(`rd_rel_${v.toLowerCase()}`) : v;
};

// A date with no time of day (preferredDate, dateOfDeath): read in UTC so it is the day that was picked.
export function formatDateOnly(value, locale) {
  if (value === null || value === undefined || value === '') return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const options = { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' };
  try {
    return new Intl.DateTimeFormat(locale || getDateLocale(), options).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-GB', options).format(date);
  }
}

// How urgent: the chip's colours and words. null for an older request that has none.
const URGENCY = {
  within_24h: { bg: '#FDECEC', fg: '#C53030', alert: true },
  within_48h: { bg: '#FDF0DA', fg: '#8F4C08', alert: false },
  planned: { bg: '#EEF1F6', fg: '#5B6B84', alert: false },
  critical_6h: { bg: '#FDECEC', fg: '#C53030', alert: true },
  urgent_24h: { bg: '#FDF0DA', fg: '#8F4C08', alert: false },
};
export function urgencyView(value, t) {
  const v = textOf(value);
  if (!Object.prototype.hasOwnProperty.call(URGENCY, v)) return null;
  const translated = typeof t === 'function' ? t(`urgency_${v}`) : '';
  const label = translated && translated !== `urgency_${v}` ? translated : (URGENCY_FALLBACK_LABELS[v] || v);
  return { ...URGENCY[v], label };
}

// Private Charter allows several choices, stored (and drafted) as a list or as keys joined with commas; each known key is translated.
export const mobilityLabel = (value, t) => {
  const keys = (Array.isArray(value) ? value : [value]).flatMap((item) => textOf(item).split(',')).map((key) => key.trim()).filter(Boolean);
  return keys.map((v) => (['bedridden', 'wheelchair', 'walking'].includes(v) ? t(`mobility_${v}`) : v)).join(', ');
};

// Private Charter (revised form): the answers read in the app's language. A value we do not know is shown as stored; nothing is invented.
const TRAVEL_TYPE_KEYS = ['patient_transfer', 'organ_transfer'];
const GROUND_TRAVEL_TYPE_KEYS = ['acls', 'bsls'];
const CRITICAL_LEVEL_KEYS = ['icu', 'ventilated', 'tracheostomy', 'ecmo'];
export const charterTravelLabel = (value, t) => { const v = textOf(value); return TRAVEL_TYPE_KEYS.includes(v) ? t(`travel_${v}`) : v; };
export const groundTravelLabel = (value, t) => { const v = textOf(value); return GROUND_TRAVEL_TYPE_KEYS.includes(v) ? t(`rd_travel_${v}`) : v; };
// Critical Level is a multi-select: a list of keys (the server sends a list; one stored before the multi-select is a list of one), or keys joined with commas.
// Each known key is translated, in the order of the form; a value we do not know is shown as stored.
export const criticalLevelLabel = (value, t) => {
  const keys = (Array.isArray(value) ? value : [value]).flatMap((item) => textOf(item).split(',')).map((key) => key.trim()).filter(Boolean);
  const known = CRITICAL_LEVEL_KEYS.filter((key) => keys.includes(key));
  const other = keys.filter((key) => !CRITICAL_LEVEL_KEYS.includes(key));
  return [...known.map((key) => t(`critical_${key}`)), ...other].join(', ');
};
// "No", "Yes, 4 LPM" ("Yes" without a rate); '' when the question was not asked (older requests).
export function oxygenLabel(required, lpm, t) {
  if (required === true) return Number.isFinite(Number(lpm)) && Number(lpm) > 0 ? `${t('req_yes')}, ${Number(lpm)} LPM` : t('req_yes');
  return required === false ? t('req_no') : '';
}

// One chip per care level (careLevelText translates known keys and leaves older labels as stored).
export function careChips(value, t) {
  const text = careLevelText(textOf(value), t);
  return textOf(text) ? text.split(',').map((piece) => piece.trim()).filter(Boolean) : [];
}

const EQUIPMENT = [['equipOxygen', 'equip_oxygen'], ['equipCardiacMonitor', 'equip_cardiac_monitor'], ['equipVentilator', 'equip_ventilator']];
// What is needed on board: the labels of the true ones; none:true when all three are false; null (hide the row) when
// none of them was asked, as on older requests.
export function equipmentView(request, t) {
  const values = EQUIPMENT.map(([field]) => request && request[field]);
  if (values.every((v) => v === null || v === undefined)) return null;
  // Commercial Air: the saved oxygen flow rate follows Oxygen ("Oxygen (4 LPM)"); a request without one shows plain Oxygen.
  const lpm = Number(request.equipOxygenLpm);
  const items = EQUIPMENT.filter(([field]) => request[field] === true)
    .map(([field, key]) => (field === 'equipOxygen' && request.equipOxygenLpm != null && Number.isFinite(lpm) && lpm > 0 ? t('equip_oxygen_lpm', { n: lpm }) : t(key)));
  return { items, none: items.length === 0 };
}

// The condition text is clamped to four lines; the "Show more" button appears only when it is longer than that.
export const CLAMP_LINES = 4;
export const needsClamp = (fullHeight, lineHeight = 21, lines = CLAMP_LINES) => Number.isFinite(fullHeight) && fullHeight > lineHeight * lines + 1;

// ---- the status card ----------------------------------------------------------------------------------------------------

// A live case: the Case exists and the team has started (scheduled or in progress).
export const isCaseActive = (request) => !!(request && request.case != null && ['scheduled', 'in_progress'].includes(request.case.status));

const events = (request) => (request && request.case && Array.isArray(request.case.stageEvents) ? request.case.stageEvents : []);
const time = (e) => { const ms = Date.parse(e && e.occurredAt); return Number.isNaN(ms) ? -Infinity : ms; };
const latest = (list) => list.reduce((best, e) => (best === null || time(e) >= time(best) ? e : best), null);

const dayAndTime = (iso) => {
  const day = formatDayMonth(iso);
  return day ? `${day}, ${formatTime(iso)}` : '';
};

// Exactly one of:
//   cancelled | completed | active | review (Charter banner) | approved | none
// 'none' is a request whose case has not started: nothing is shown until there is something to say.
// `step` and `stageKey` of an active case come from trackingPosition, as the Tracking screen's do.
export function statusCard(request) {
  if (!request) return { kind: 'none' };
  if (request.status === 'cancelled') return { kind: 'cancelled' };
  if (request.status === 'completed' || (request.case && request.case.status === 'completed')) {
    const done = latest(events(request).filter((e) => e.stage === 'completed'));
    return { kind: 'completed', date: done ? formatDate(done.occurredAt) : '' };
  }
  if (isCaseActive(request)) {
    const { index } = trackingPosition(request);
    const last = latest(events(request));
    const steps = stepsFor(request);
    return { kind: 'active', step: index + 1, total: steps.length, stageKey: steps[index].title, updated: last ? dayAndTime(last.occurredAt) : '' };
  }
  const banner = reviewBanner(request);
  if (banner && banner.key !== 'approved') return { kind: 'review', banner };
  if (request.reviewStatus === 'approved') return { kind: 'approved' };
  return { kind: 'none' };
}

// ---- documents ---------------------------------------------------------------------------------------------------------

const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp'];
export const extOf = (name) => {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(textOf(name));
  return m ? m[1].toLowerCase() : '';
};

const typeLabel = (type, t) => {
  const v = textOf(type);
  if (!v || v === 'Medical Report') return t('lbl_medical_report');
  if (v === 'Death Certificate') return t('lbl_death_certificate');
  // Mortal Remains' one upload section: the app cannot tell the certificate from the other documents, so each is a neutral "Supporting document".
  if (v === 'Supporting Document') return t('lbl_supporting_document');
  return v;
};

// Every file of the request, one row each. A review-workflow request lists its CURRENT documents (replaced versions
// stay in Document history) and they are display-only; any other request lists its Case documents, which open.
export function documentRows(request, t) {
  const workflow = reviewState(request) !== null;
  const rows = workflow
    ? documentHistory(request.requestDocuments).filter((d) => d.isCurrent).map((d) => ({
      id: d.id, name: d.name, type: typeLabel('Medical Report', t), size: d.sizeBytes, at: d.uploadedAt, openable: false,
      status: d.status, statusLabel: d.statusLabel, reason: d.rejectionReason || d.guidance || null,
    }))
    : ((request && request.case && request.case.documents) || []).map((d) => ({
      id: d.id, name: textOf(d.name) || 'Document', type: typeLabel(d.type, t), size: d.fileSizeBytes, at: d.uploadedAt, openable: true, status: null, statusLabel: null, reason: null,
    }));
  return rows.map((r) => {
    const ext = extOf(r.name);
    return {
      ...r,
      ext: ext.toUpperCase(),
      isImage: IMAGE_EXT.includes(ext),
      meta: [r.type, ext.toUpperCase(), Number.isFinite(r.size) && r.size > 0 ? formatSize(r.size) : '', r.at ? formatDayMonth(r.at) : ''].filter(Boolean).join(' · '),
    };
  });
}

// ---- the whole screen ---------------------------------------------------------------------------------------------------

const field = (key, label, value, full) => (textOf(value) ? { key, label, value: textOf(value), full: !!full } : null);
const compact = (list) => list.filter(Boolean);
// A value shown EXACTLY as stored (Home Healthcare's address and Medical History): no trimming, and no "looks empty" rule except a truly empty text.
const exactField = (key, label, value, full = true) => (typeof value === 'string' && value !== '' ? { key, label, value, full } : null);

// Everything the screen draws, in order. `t` is the app's translate function.
export function detailsView(request, t) {
  const mortal = isMortalKey(request);
  // A Teleconsultation made in the new format (empty destination): its address, no Trip, no urgency, its description as the consultation details.
  // An older Teleconsultation has a destination and reads exactly as it always did.
  const tele = isNewTeleRequest(request);
  const teleType = tele && request && Object.hasOwn(TELE_TYPE_LABEL_KEYS, request.consultationType || '') ? request.consultationType : null;
  const transport = isTransportRequest(request);
  const travel = travelTypeKey(request);
  const transfer = transferTypeKey(request);
  const newMortal = mortal && hasScopeAndMode(request);
  // A NEW-format Home Healthcare request: its key is homecare and its whole description parses as the v1 format (lib/homeHealthcare.js). Anything else,
  // an older Home Healthcare request included, keeps the legacy display below. The destination is never consulted.
  const homeParsed = request && request.serviceKey === 'homecare' ? parseHomeDescription(request.description) : null;
  const home = !!homeParsed && homeParsed.ok;
  const homeCare = home ? homeCareFromRequest(request, t) : null;
  // A NEW-format Medical Value Travel request: its key is medvalue, its transfer_scope is a real scope and its whole description parses (lib/medicalValueTravel.js).
  // Every earlier medvalue request (no scope, free-text description) keeps the generic display below.
  const mvt = isNewMvtRequest(request) ? mvtFromRequest(request, t) : null;
  // A NEW-format Marine Medical Safety request: its key is marine, its transfer_scope is a real scope and its whole description parses (lib/marineMedicalSafety.js).
  // Every earlier marine request (no scope, free-text description) keeps the generic display below.
  const marine = isNewMarineRequest(request) ? marineFromRequest(request, t) : null;
  // A NEW-format Corporate Medical Solutions request: its key is corporate, its company, employee count and programmes are valid and its description is empty or parses
  // (lib/corporateMedical.js). Every earlier corporate request (free-text description, none of those columns) keeps the generic display below.
  const corporate = isNewCorporateRequest(request) ? corporateFromRequest(request, t) : null;
  const charterOrgan = request && request.serviceKey === 'privatecharter' ? parseOrganDescription(request.description, request.travelType) : null;
  const equipment = transport ? equipmentView(request, t) : null;
  const urgency = home || corporate ? null : urgencyView(request.urgency, t);
  const care = transport ? careChips(request.careLevel, t) : [];
  const mobility = transport ? mobilityLabel(request.mobility, t) : '';
  const docs = documentRows(request, t);

  return {
    header: {
      reference: textOf(request.referenceNumber),
      serviceKey: serviceKeyOf(request),
      name: baseServiceName(request, t),
      badge: statusBadge(request, t),
      requested: formatDate(request.createdAt),
    },
    status: statusCard(request),
    patient: {
      titleKey: mortal ? 'rd_deceased' : 'rd_patient',
      fields: compact([
        // Medical Value Travel (new format): the Treatment Scope comes first (it is the column Mortal Remains calls Transfer Scope; each shows its own label).
        ...(mvt ? [field('scope', mvtText(t, 'mvt_scope'), mvt.scope, true)] : []),
        // Marine Medical Safety (new format): the Service Scope comes first.
        ...(marine ? [field('scope', marineText(t, 'marine_scope'), marine.scope, true)] : []),
        // Corporate Medical Solutions (new format): the Company Name and No. of Employees come first; the employee's name is its own field ("Name of Employee"). Its contact is
        // "Patient Contact", and its country is the "Office Country" (the company office's, not the patient's), so neither takes the generic "Contact" / "Country" labels.
        ...(corporate ? [
          exactField('company', corporateText(t, 'corp_company'), corporate.company),
          ...(corporate.employees ? [field('employees', corporateText(t, 'corp_employees'), corporate.employees, true)] : []),
        ] : []),
        field('name', corporate ? corporateText(t, 'corp_employee_name') : t(mortal ? 'lbl_deceased_name' : 'lbl_name'), request.patientName, true),
        field('age', t('rd_age'), request.patientAge),
        field('gender', t('field_gender'), genderLabel(request.patientGender, t)),
        ...(corporate ? [] : [field('country', marine ? marineText(t, 'marine_current_country') : t('field_country'), countryLabel(request.country))]),
        ...(home && request.originCityName ? [field('city', homeText(t, 'home_city'), request.originCityName, true)] : []),
        ...(baseKeyOf(request) === 'ground' && request.originCityName ? [field('pickupLocation', "Patient's Pickup Location", request.originCityName, true)] : []),
        ...(marine && request.destinationCountryCode ? [field('destCountry', marineText(t, 'marine_dest_country'), countryLabel(request.destinationCountryCode), true)] : []),
        field('contact', corporate ? corporateText(t, 'corp_patient_contact') : t('rd_contact'), phoneLabel(request.patientContact)),
        // The Preferred Date, the Office Address (as stored, line breaks kept: it is NOT a route) and the Office Country: only when the request has them (a request saved before
        // they existed shows none of them).
        ...(corporate ? [
          field('serviceDate', corporateText(t, 'corp_preferred_date'), formatDateOnly(request.preferredDate), true),
          exactField('officeAddress', corporateText(t, 'corp_office_address'), corporate.officeAddress),
          ...(corporate.officeCountry ? [field('officeCountry', corporateText(t, 'corp_office_country'), countryLabel(corporate.officeCountry), true)] : []),
        ] : []),
        // A Teleconsultation saved with the consultation_type column: the type and (House Call) scope are their own fields. An older one carries them as
        // "Consultation type:" / "Scope:" lines inside its description, which is still shown as it was.
        ...(tele && teleType ? [field('consultType', t('field_consult_type'), t(TELE_TYPE_LABEL_KEYS[teleType]), true)] : []),
        ...(tele && teleType && TELE_SCOPE_LABEL_KEYS[request.transferScope] ? [field('consultScope', t('field_consult_scope'), t(TELE_SCOPE_LABEL_KEYS[request.transferScope]), true)] : []),
        ...(tele ? [field('address', t('field_current_address'), request.origin, true)] : []),
        // Home Healthcare (new format): the exact Complete Home Address and the Service Date, both from Step 1.
        ...(home ? [exactField('address', t('field_home_address'), homeParsed.address), field('serviceDate', t('field_service_date'), formatDateOnly(request.preferredDate), true)] : []),
        ...(mortal ? [
          field('relation', t('rd_relation'), relationLabel(request.deceasedRelation, t), true),
          // A request made in the new format has its Transfer Scope and Transport Mode in their own fields; an older one has its scope only in
          // the service key (shown on the Trip, below).
          ...(newMortal ? [
            field('scope', t('field_mortal_scope'), MORTAL_SCOPE_LABEL_KEYS[request.transferScope] ? t(MORTAL_SCOPE_LABEL_KEYS[request.transferScope]) : ''),
            field('mode', t('field_mortal_mode'), MORTAL_MODE_LABEL_KEYS[request.transportMode] ? t(MORTAL_MODE_LABEL_KEYS[request.transportMode]) : ''),
          ] : []),
          field('deathPlace', t('field_place_of_death'), request.placeOfDeath, true),
          field('deathDate', t('field_date_of_death'), formatDateOnly(request.dateOfDeath), true),
        ] : []),
      ]),
    },
    // Medical Value Travel (new format): the two cities; its date is a medical detail below.
    trip: mvt || marine ? { from: textOf(request.origin), to: textOf(request.destination), rows: [] } : tele || home || corporate ? { from: '', to: '', rows: [] } : {
      charter: textOf(request.serviceKey) === 'privatecharter', // Private Charter names them Origin City / Destination City
      mortal,
      from: textOf(request.origin),
      to: textOf(request.destination),
      rows: compact([
        field('date', t(mortal ? 'rd_date_transfer' : 'rd_date_service'), formatDateOnly(request.preferredDate)),
        field('travelType', t('field_travel_type'), baseKeyOf(request) === 'ground' ? groundTravelLabel(request.travelType, t) : charterTravelLabel(request.travelType, t)),
        ...(charterOrgan && charterOrgan.organ ? [field('organType', 'Type of Organ', charterOrgan.organ, true)] : []),
        field('travel', t('field_airline_mode'), travel ? t(travel) : ''),
        newMortal ? null : field('transfer', t('field_mortal_transfer'), transfer ? t(transfer) : ''),
      ]),
    },
    medical: {
      urgency,
      conditionLabel: baseKeyOf(request) === 'commercialair' ? 'Medical Condition' : marine ? marineText(t, 'marine_history') : mvt ? mvtText(t, 'mvt_history') : tele ? t('rd_consultation_details') : home ? homeText(t, 'home_medical_history') : t(mortal ? 'req_details' : request.serviceKey === 'privatecharter' ? 'req_medical_history' : baseKeyOf(request) === 'ground' ? 'field_present_issue' : 'req_condition'),
      // Mortal Remains (new format): the stored description starts with the scope and mode lines (written for Bitrix), which are shown as their own rows
      // above; only the person's own Details are shown here. An older request's description is shown as it is.
      // Home Healthcare (new format): the Medical History exactly as typed, read from the parsed description (the care lines are shown as rows below).
      // Corporate Medical Solutions (new format): the description only holds the two requirements, shown as their own rows below, so there is no condition text.
      condition: corporate ? '' : marine ? marine.history : mvt ? mvt.history : home ? homeParsed.history : textOf(mortal ? userDetailsOf(request.description) : (charterOrgan ? charterOrgan.history : request.description)),
      details: corporate ? compact([
        // each programme by its own name, comma-separated (never a JSON string)
        field('programmes', corporateText(t, 'corp_programmes'), corporate.programmes.join(', '), true),
        exactField('anyRequirement', corporateText(t, 'corp_any'), corporate.anyRequirement, true),
        exactField('specialRequirement', corporateText(t, 'corp_special'), corporate.specialRequirement, true),
      ]) : marine ? compact([
        field('serviceDate', marineText(t, 'marine_date'), formatDateOnly(request.preferredDate), true),
        exactField('criticalLevel', marineText(t, 'marine_critical'), marine.levels, true),
        exactField('oxygen', marineText(t, 'marine_oxygen'), marine.oxygen, true),
      ]) : mvt ? compact([
        exactField('specialty', mvtText(t, 'mvt_specialty'), mvt.specialty, true),
        field('treatmentDate', mvtText(t, 'mvt_treatment_date'), formatDateOnly(request.preferredDate), true),
      ]) : tele ? compact([field('visitDate', 'Preferred Time of Service', formatDateOnly(request.preferredDate), true)]) : home ? compact([
        field('caretaker', t('field_caretaker'), homeCare.caretakers, true),
        field('hours', t('field_care_requirement'), homeCare.hours, true),
        field('careLevel', t('field_home_care_level'), homeCare.level, true),
        field('duration', homeText(t, 'home_duration_label'), homeCare.duration, true),
        field('oxygen', t('equip_oxygen'), homeCare.oxygen, true),
      ]) : [],
      care,
      mobility,
      equipment,
      criticalLevel: criticalLevelLabel(request.criticalLevel, t),
      oxygen: oxygenLabel(request.oxygenRequired, request.oxygenFlowLpm, t),
    },
    documents: docs,
    // A Teleconsultation made in the new format takes no documents, so the whole Documents area (heading, empty message, list, history, upload) is
    // not drawn for it. An older Teleconsultation, and every other service, keeps it as it was (an older one's documents still open).
    // A Corporate Medical Solutions request made in the new format takes no documents either.
    showDocuments: !tele && !corporate,
    // The bottom bar (and only it) opens live tracking.
    showTrackingBar: isCaseActive(request) && request.status !== 'cancelled' && request.status !== 'completed',
  };
}
