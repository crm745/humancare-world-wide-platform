// Bitrix24 pipeline PROFILES. The global test / actual profiles and fixed per-service HMR / HHC profiles:
//
//   test    the existing Test Pipeline (Category 38). Its ids live, unchanged, in bitrix-deal.js and bitrix-deal-stages.js; this
//           file only POINTS at them, it does not copy or alter them.
//   actual  the real "Air Ambulance" pipeline (Category 0), shared by Private Charter and Commercial Charter.
//   hmr     the fixed Human Mortal Remains pipeline (Category 16).
//   hhc     the fixed Home Healthcare pipeline (Category 22).
//
// Rules this file enforces:
//   * No implicit default. resolveProfile() returns the profile named by BITRIX_DEAL_PROFILE and NOTHING else: unset or unknown
//     gives null. No code path falls back from one profile to the other.
//   * An id of one profile is never valid in the other (assertDisjoint, and a test).
//   * Every outbox event is stamped with the profile it was queued for (payload.profile); a worker running a different profile
//     refuses it (eventProfileProblem). An event with no stamp is a legacy test-pipeline event: it is only ever accepted by the
//     test profile, never by the actual one.
//   * Option ids are the verified Bitrix enum ids. A value with no verified id is never guessed: mapping it fails closed with a
//     DealMappingError before anything is sent.
const { STAGES, STAGE_LOST } = require('./bitrix-deal-stages');
const { DEAL, FIELD, DOCUMENTS_FIELD } = require('./bitrix-deal');
const { QUOTATION_FIELD, quotationFieldsOf, quotationFieldsForProfile } = require('./quotation-outbox');

const PROFILE_TEST = 'test';
const PROFILE_ACTUAL = 'actual';

// ---- test profile (pointers only) ---------------------------------------------------------------------------------------------
const TEST_PROFILE = Object.freeze({
  name: PROFILE_TEST,
  categoryId: DEAL.CATEGORY_ID, // 38
  newStageId: DEAL.STAGE_ID, // C38:NEW
  documentsField: DOCUMENTS_FIELD,
  documentsMultiple: true, // the test pipeline's Documents field is a multiple file field
  referenceField: FIELD.REFERENCE, // the test Deal's Primary Deal Reference user field
  closedStageIds: Object.freeze(['C38:WON', 'C38:LOSE']),
  quotationFields: QUOTATION_FIELD,
  stageIds: Object.freeze([...Object.keys(STAGES), STAGE_LOST]),
});

// ---- actual profile: Air Ambulance, Category 0 --------------------------------------------------------------------------------
// The verified stage ids of the Air Ambulance pipeline, each with the HumanCare meaning it maps to:
//   key             the Private Charter stage written to cases.charter_stage (a free text column; "patient_details" is the one the review
//                   workflow already writes at approval, the others are new keys of the same kind)
//   status          the cases.status written with it, from the EXISTING vocabulary (submitted | scheduled | in_progress | completed |
//                   cancelled), or null = leave the Case status as it is (the stage is not one of those five)
//   mobileLabel     the patient-facing name of the stage (the app's tracking text for it is a separate, later step)
//   patientVisible  false for every actual stage: NO patient notification is sent for Activate or Case Completed (or any other) until separately approved
// "Activate" keeps its Bitrix label. Junk, Deal lost and Duplicate are NOT workflow stages: they carry no HumanCare meaning here and are
// quarantined by lookupActualStage (a lost Deal is not mapped to "cancelled": no lost-reason mapping has been approved for this pipeline).
// ACTUAL_STAGES is Private Charter's table. Commercial Airlines reads the same pipeline through COMMERCIAL_STAGES below.
const ACTUAL_STAGES = Object.freeze({
  NEW: Object.freeze({ label: 'Enquiry', workflow: true, key: 'patient_details', status: 'submitted', mobileLabel: 'Request Received', patientVisible: false }),
  UC_R55CKV: Object.freeze({ label: 'Quoted', workflow: true, key: 'quotation_ready', status: null, mobileLabel: 'Quotation Ready', patientVisible: false }),
  UC_9E9NRI: Object.freeze({ label: 'Confirmed', workflow: true, key: 'payment_confirmed', status: null, mobileLabel: 'Payment Confirmed', patientVisible: false }),
  UC_HS6O2F: Object.freeze({
    label: 'Activate', workflow: true, key: 'in_progress', status: 'in_progress', mobileLabel: 'Service In Progress', patientVisible: false,
  }),
  WON: Object.freeze({
    label: 'Case Completed', workflow: true, key: 'completed', status: 'completed', mobileLabel: 'Completed', patientVisible: false,
  }),
  UC_CFXC9U: Object.freeze({ label: 'Junk', workflow: false }),
  LOSE: Object.freeze({ label: 'Deal lost', workflow: false }),
  UC_ZSJGIL: Object.freeze({ label: 'Duplicate', workflow: false }),
});

// Commercial Airlines (Stretcher / Wheelchair). It differs from the table above in three ways:
//   rank       the order of the workflow stages: synchronization only moves forward (skipping ahead is allowed)
//   Confirmed  is NOT proof of payment: its stage key is deliberately not "payment_confirmed"
//   Invoice    an intermediate stage between Activate and completion: it neither confirms a payment nor completes the Case
const ranked = (id, rank, changes = {}) => Object.freeze({ ...ACTUAL_STAGES[id], ...changes, rank });
const COMMERCIAL_STAGES = Object.freeze({
  NEW: ranked('NEW', 0),
  UC_R55CKV: ranked('UC_R55CKV', 1),
  UC_9E9NRI: ranked('UC_9E9NRI', 2, { key: 'confirmed', mobileLabel: 'Confirmed' }),
  UC_HS6O2F: ranked('UC_HS6O2F', 3),
  UC_VVQPQB: Object.freeze({ label: 'Invoice', workflow: true, rank: 4, key: 'invoice', status: null, mobileLabel: 'Invoice', patientVisible: false }),
  WON: ranked('WON', 5),
  UC_CFXC9U: ACTUAL_STAGES.UC_CFXC9U,
  LOSE: ACTUAL_STAGES.LOSE,
  UC_ZSJGIL: ACTUAL_STAGES.UC_ZSJGIL,
});

const ACTUAL_STAGE_LOST = 'LOSE';

// Commercial only. The position of a Bitrix stage id, or of a stored Case stage key, in the workflow. -1 = not one of the workflow stages.
// "payment_confirmed" is the key earlier synchronizations wrote for "Confirmed".
const commercialStageRank = (stageId) => (Object.prototype.hasOwnProperty.call(COMMERCIAL_STAGES, stageId) && COMMERCIAL_STAGES[stageId].workflow ? COMMERCIAL_STAGES[stageId].rank : -1);
const commercialKeyRank = (key) => {
  if (key === 'payment_confirmed') return COMMERCIAL_STAGES.UC_9E9NRI.rank;
  const entry = Object.values(COMMERCIAL_STAGES).find((stage) => stage.workflow && stage.key === key);
  return entry ? entry.rank : -1;
};

// Private Charter application fields (Deal user fields) in the actual portal.
const ACTUAL_FIELD = Object.freeze({
  PATIENT_NAME: 'UF_CRM_1795169868',
  PATIENT_AGE: 'UF_CRM_1795169999',
  GENDER: 'UF_CRM_1795170359', // list
  TRAVEL_TYPE: 'UF_CRM_1795170598', // list
  ORIGIN_CITY: 'UF_CRM_1795170760',
  DESTINATION_CITY: 'UF_CRM_1795170810',
  MEDICAL_HISTORY: 'UF_CRM_1795170937',
  CRITICAL_LEVEL: 'UF_CRM_1795171046', // list, multi-select
  OXYGEN_REQUIRED: 'UF_CRM_1795171108', // list Yes / No
  OXYGEN_FLOW_LPM: 'UF_CRM_1795171175',
  MEDICAL_REPORT: 'UF_CRM_1795171237', // file, SINGLE (Multiple: No). Left untouched: never written or read by the document sharing any more
  MEDICAL_REPORTS: 'UF_CRM_1795447841', // "Medical Reports - Application": file, MULTIPLE (Multiple: Yes). The field the document sharing uses
  COUNTRY: 'UF_CRM_1795171275',
  CONTACT_NUMBER: 'UF_CRM_1795171315',
  PREFERRED_DATE: 'UF_CRM_1795171360',
  // HumanCare Case Reference: String, single line, not multiple, not required. Holds the exact Case reference; every lookup matches on it.
  CASE_REFERENCE: 'UF_CRM_1795176618',
});

// Enum option ids of the four List fields, VERIFIED against the live portal's field metadata (read-only). These are Bitrix enum ids,
// never the visible labels. A value with no entry here is refused before any write (see bitrix-deal-actual.js).
const ACTUAL_OPTIONS = Object.freeze({
  GENDER: Object.freeze({ male: 6038, female: 6040, other: 6042 }),
  TRAVEL_TYPE: Object.freeze({ patient_transfer: 6044, organ_transfer: 6046 }),
  CRITICAL_LEVEL: Object.freeze({ icu: 6048, ventilated: 6050, tracheostomy: 6052, ecmo: 6054 }),
  OXYGEN_REQUIRED: Object.freeze({ yes: 6056, no: 6058 }),
});

// Verified: Critical Level is USER_TYPE_ID=enumeration with MULTIPLE=Y, so it is sent as an array of option ids.
const ACTUAL_CRITICAL_LEVEL_MULTIPLE = true;

// The actual pipeline's quotation fields: the Quotation PDF - Application file field, and the Deal's STANDARD Amount and Currency (what Operations
// enter in Bitrix24's Amount and currency control). None of the test pipeline's quotation custom fields is used here.
const ACTUAL_QUOTATION_FIELD = Object.freeze({ FILE: 'UF_CRM_1795177914', AMOUNT: 'OPPORTUNITY', CURRENCY: 'CURRENCY_ID' });

const ACTUAL_PROFILE = Object.freeze({
  name: PROFILE_ACTUAL,
  categoryId: 0,
  newStageId: 'NEW',
  documentsField: ACTUAL_FIELD.MEDICAL_REPORTS,
  documentsMultiple: true, // Medical Reports - Application (UF_CRM_1795447841) is a File field, Multiple: Yes; the old single-file field UF_CRM_1795171237 is left alone
  // The dedicated HumanCare Case Reference field. Deal lookup, reconciliation, recovery and the inbound checks all match on it. There is NO
  // fallback to the Deal title: a profile whose reference field is missing or not a UF_CRM_ code is refused everywhere (see referenceFieldOf).
  referenceField: ACTUAL_FIELD.CASE_REFERENCE,
  closedStageIds: Object.freeze(['WON', 'LOSE']),
  quotationFields: ACTUAL_QUOTATION_FIELD,
  quotationFileMultiple: false, // verified: Quotation PDF - Application is a File field, Multiple: No, Required: No (exactly one file is read)
  stageIds: Object.freeze(Object.keys(ACTUAL_STAGES)),
  workflowStageIds: Object.freeze(Object.keys(ACTUAL_STAGES).filter((id) => ACTUAL_STAGES[id].workflow)),
  // Private Charter only. A Commercial Charter request is never built for this profile.
  services: Object.freeze(['privatecharter']),
});

// ---- HMR profile: Human Mortal Remains, Category 16 ---------------------------------------------------------------------------
// A THIRD, fixed profile that belongs to ONE service ("mortal"). It is NEVER selected by BITRIX_DEAL_PROFILE (resolveProfile below only knows test and
// actual): deal-services.js hands it to the HMR service directly, so HMR does not depend on, or change, the profile Private Charter and Commercial run with.
// Every id is the verified one supplied for the HMR pipeline. The Deal's "Required Service" option id is NOT here: it is unverified and comes from the
// environment (bitrix-config.js mortalRequiredServiceOption), failing closed when absent.
const PROFILE_HMR = 'hmr';
const HMR_STAGES = Object.freeze({
  'C16:NEW': Object.freeze({ label: 'Enquiry', workflow: true, rank: 0 }),
  'C16:UC_HE6L52': Object.freeze({ label: 'Quoted', workflow: true, rank: 1 }),
  'C16:PREPAYMENT_INVOIC': Object.freeze({ label: 'Confirmed', workflow: true, rank: 2 }),
  // Only two Category 16 stages move a Case (hmr-stage-sync.js): Activate = the service has started (in_progress) and Case Completed (WON) = the service is finished (completed).
  // Every other stage carries no status. Neither ever reopens, downgrades or overwrites a completed or cancelled Case.
  'C16:FINAL_INVOICE': Object.freeze({ label: 'Activate', workflow: true, rank: 3, key: 'in_progress', status: 'in_progress' }),
  'C16:UC_4S9GXU': Object.freeze({ label: 'Invoice', workflow: true, rank: 4 }),
  'C16:WON': Object.freeze({ label: 'Case Completed', workflow: true, rank: 5, key: 'completed', status: 'completed' }),
  'C16:APOLOGY': Object.freeze({ label: 'Junk', workflow: false }),
  'C16:LOSE': Object.freeze({ label: 'Deal lost', workflow: false }),
});
const HMR_FIELD = Object.freeze({
  DATE_OF_DEATH: 'UF_CRM_1796809189',
  HMR_DETAILS: 'UF_CRM_1796809262',
  SUPPORTING_DOCUMENTS: 'UF_CRM_1796809334', // file, MULTIPLE
  TRANSFER_SCOPE: 'UF_CRM_1796800831', // list
  TRANSPORT_MODE: 'UF_CRM_1796801008', // list
  RELATIONSHIP: 'UF_CRM_1796801238', // list
  PLACE_OF_DEATH: 'UF_CRM_1796801334',
  TREATMENT_URGENCY: 'UF_CRM_1796802319', // list
});
// Verified enum option ids of the four HMR list fields (keyed by the request's stored values). A value with no entry is not sent.
const HMR_OPTIONS = Object.freeze({
  TRANSFER_SCOPE: Object.freeze({ domestic: 7238, international: 7240 }),
  TRANSPORT_MODE: Object.freeze({ private_charter: 7242, commercial_air_cargo: 7244, ground_transportation: 7246 }),
  RELATIONSHIP: Object.freeze({ father: 7248, mother: 7250, spouse: 7252, son: 7254, daughter: 7256, brother: 7258, sister: 7260, other: 7262 }),
  // The STORED urgency values (request.constants URGENCY): critical_6h | urgent_24h | planned
  TREATMENT_URGENCY: Object.freeze({ critical_6h: 7264, urgent_24h: 7266, planned: 7268 }), // Critical within 6h | Urgent 24h | Planned
});
// HMR's Quoted stage: the one stage in which a quotation may be published (quotations/quotation-deal-check.js). Taken from HMR_STAGES' own key, never retyped.
const HMR_QUOTED_STAGE_ID = 'C16:UC_HE6L52';
// HMR's quotation fields. Category 16 REUSES the actual pipeline's three (the Quotation PDF - Application single-file field and the Deal's standard Amount and
// Currency), by reference to the same constants: no new Bitrix field exists for HMR. The sharing is approved only for these exact three ids, each in its own
// role (SHARED_ACTUAL_HMR below, enforced by assertDisjoint); a Deal is told apart by its category, profile, reference and Required Service, never by these fields.
const HMR_QUOTATION_FIELD = Object.freeze({ FILE: ACTUAL_QUOTATION_FIELD.FILE, AMOUNT: ACTUAL_QUOTATION_FIELD.AMOUNT, CURRENCY: ACTUAL_QUOTATION_FIELD.CURRENCY });
const HMR_PROFILE = Object.freeze({
  name: PROFILE_HMR,
  categoryId: 16,
  newStageId: 'C16:NEW',
  documentsField: HMR_FIELD.SUPPORTING_DOCUMENTS,
  documentsMultiple: true,
  // The shared HumanCare Case Reference Deal field (a plain string); the Deal lookup, reconciliation and the document checks match on it exactly.
  referenceField: ACTUAL_FIELD.CASE_REFERENCE,
  closedStageIds: Object.freeze(['C16:WON', 'C16:LOSE', 'C16:APOLOGY']),
  quotationFields: HMR_QUOTATION_FIELD,
  quotationFileMultiple: false, // verified: Quotation PDF - Application is a File field, Multiple: No (exactly one file is read); the Supporting Documents field is NOT this one
  stageIds: Object.freeze(Object.keys(HMR_STAGES)),
  workflowStageIds: Object.freeze(Object.keys(HMR_STAGES).filter((id) => HMR_STAGES[id].workflow)),
  services: Object.freeze(['mortal']),
});


// ---- HHC profile: Home Healthcare, Category 22 ---------------------------------------------------------------------
// A fourth fixed service profile. It is never selected through BITRIX_DEAL_PROFILE, so the existing
// Private Charter / Commercial and HMR routing remains isolated.
const PROFILE_HHC = 'hhc';
// Every id as the portal's Category 22 stage list returns it. Only a stage with a `milestone` advances the patient's tracking (hhc-stage-sync.js):
// Quoted and Confirmed = "Quote approved", Activate = "In Progress", Case Completed = "Completed". Enquiry is "Request Received", which every request
// already has. Invoice is deliberately unmapped; it, Junk, Deal lost, Duplicate and unknown ids carry none, so they change nothing.
const HOMECARE_STAGES = Object.freeze({
  'C22:NEW': Object.freeze({ label: 'Enquiry', workflow: true, rank: 0 }),
  'C22:UC_22I9Z8': Object.freeze({ label: 'Quoted', workflow: true, rank: 1, milestone: 'payment' }),
  'C22:EXECUTING': Object.freeze({ label: 'Confirmed', workflow: true, rank: 2, milestone: 'payment' }),
  'C22:PREPARATION': Object.freeze({ label: 'Activate', workflow: true, rank: 3, milestone: 'in_progress' }),
  'C22:UC_PHS7ZJ': Object.freeze({ label: 'Invoice', workflow: true, rank: 4 }),
  'C22:WON': Object.freeze({ label: 'Case Completed', workflow: true, rank: 5, milestone: 'completed' }),
  'C22:UC_YJ9S5H': Object.freeze({ label: 'Junk', workflow: false }),
  'C22:LOSE': Object.freeze({ label: 'Deal lost', workflow: false }),
  'C22:UC_RQ8STB': Object.freeze({ label: 'Duplicate', workflow: false }),
});
const HOMECARE_QUOTED_STAGE_ID = 'C22:UC_22I9Z8';
const HOMECARE_FIELD = Object.freeze({
  ADDRESS: 'UF_CRM_1796986980', // Home Healthcare Address - Application
  MEDICAL_HISTORY: ACTUAL_FIELD.MEDICAL_HISTORY, // Existing Medical History - Application field, intentionally reused for HHC
  CARE_REQUIREMENT: 'UF_CRM_1796987104',
  CARETAKER_TYPES: 'UF_CRM_1796987365',
  OXYGEN_REQUIRED: 'UF_CRM_1776769692349',
  CARE_LEVEL: FIELD.CARE_LEVEL, // Existing multiple-choice Care Level field, intentionally reused for HHC
});
const HOMECARE_OPTIONS = Object.freeze({
  CARE_REQUIREMENT: Object.freeze({ '12_hours': 7274, '24_hours': 7276 }),
  CARETAKER: Object.freeze({ nurse: 7282, caretaker: 7284 }),
  CARE_LEVEL: Object.freeze({ 'Full ICU': 5886, 'Semi ICU': 7286 }),
});
// HHC reuses the same verified quotation PDF, Amount and Currency fields as the other service pipelines.
const HOMECARE_QUOTATION_FIELD = Object.freeze({
  FILE: ACTUAL_QUOTATION_FIELD.FILE,
  AMOUNT: ACTUAL_QUOTATION_FIELD.AMOUNT,
  CURRENCY: ACTUAL_QUOTATION_FIELD.CURRENCY,
});
const HOMECARE_PROFILE = Object.freeze({
  name: PROFILE_HHC,
  categoryId: 22,
  newStageId: 'C22:NEW',
  documentsField: 'UF_CRM_1795447841',
  documentsMultiple: true,
  referenceField: 'TITLE', // correlation key only; the Bitrix-generated Case Reference field is never written
  closedStageIds: Object.freeze(['C22:WON', 'C22:LOSE', 'C22:APOLOGY']), // Bitrix24's standard closing stage ids; quotation-outbox.js also reads the Deal's own CLOSED flag
  quotationFields: HOMECARE_QUOTATION_FIELD,
  quotationFileMultiple: false,
  stageIds: Object.freeze(Object.keys(HOMECARE_STAGES)),
  workflowStageIds: Object.freeze(Object.keys(HOMECARE_STAGES).filter((id) => HOMECARE_STAGES[id].workflow)),
  services: Object.freeze(['homecare']),
});

// ---- GA profile: Ground Ambulance, Category 18 ----------------------------------------------------------------------
// A fifth fixed service profile. Never selected by BITRIX_DEAL_PROFILE, keeping Private Charter / Commercial, HMR and HHC isolated.
const PROFILE_GA = 'ga';
const GA_STAGES = Object.freeze({
  'C18:NEW': Object.freeze({ label: 'Enquiry', workflow: true, rank: 0 }),
  'C18:UC_OH5YIV': Object.freeze({ label: 'Quoted', workflow: true, rank: 1 }),
  'C18:PREPAYMENT_INVOIC': Object.freeze({ label: 'Confirmed', workflow: true, rank: 2 }),
  'C18:EXECUTING': Object.freeze({ label: 'Activate', workflow: true, rank: 3, key: 'in_progress', status: 'in_progress' }),
  'C18:UC_2IN57U': Object.freeze({ label: 'Invoice', workflow: true, rank: 4 }),
  'C18:WON': Object.freeze({ label: 'Case Completed', workflow: true, rank: 5, key: 'completed', status: 'completed' }),
  'C18:APOLOGY': Object.freeze({ label: 'Junk', workflow: false }),
  'C18:LOSE': Object.freeze({ label: 'Deal lost', workflow: false }),
  'C18:UC_DYNHBQ': Object.freeze({ label: 'Duplicate', workflow: false }),
});
const GA_QUOTED_STAGE_ID = 'C18:UC_OH5YIV';
const GA_REQUIRED_SERVICE_OPTION = 2854; // Ground Ambulance (GA) on UF_CRM_6A2FB92FE1881
const GA_FIELD = Object.freeze({
  CASE_REFERENCE: ACTUAL_FIELD.CASE_REFERENCE,
  PATIENT_NAME: ACTUAL_FIELD.PATIENT_NAME,
  PATIENT_AGE: ACTUAL_FIELD.PATIENT_AGE,
  GENDER: ACTUAL_FIELD.GENDER,
  TRAVEL_TYPE: ACTUAL_FIELD.TRAVEL_TYPE, // UF_CRM_1795170598
  CARE_LEVEL: FIELD.CARE_LEVEL, // UF_CRM_1794548015097 (multiple)
  CRITICAL_LEVEL: ACTUAL_FIELD.CRITICAL_LEVEL, // UF_CRM_1795171046 (multiple)
  ORIGIN_CITY: ACTUAL_FIELD.ORIGIN_CITY,
  DESTINATION_CITY: ACTUAL_FIELD.DESTINATION_CITY,
  COUNTRY: ACTUAL_FIELD.COUNTRY,
  CONTACT_NUMBER: ACTUAL_FIELD.CONTACT_NUMBER,
  PREFERRED_DATE: ACTUAL_FIELD.PREFERRED_DATE,
  MEDICAL_HISTORY: ACTUAL_FIELD.MEDICAL_HISTORY,
  OXYGEN_REQUIRED: ACTUAL_FIELD.OXYGEN_REQUIRED,
  OXYGEN_FLOW_LPM: ACTUAL_FIELD.OXYGEN_FLOW_LPM, // UF_CRM_1795171175 ("Oxygen Flow Rate (LPM) - Application", integer)
  URGENCY: HMR_FIELD.TREATMENT_URGENCY, // UF_CRM_1796802319
  MEDICAL_REPORT: ACTUAL_FIELD.MEDICAL_REPORTS, // UF_CRM_1795447841 ("Medical Reports - Application", file, Multiple: Yes)
});
const GA_OPTIONS = Object.freeze({
  GENDER: ACTUAL_OPTIONS.GENDER,
  TRAVEL_TYPE: Object.freeze({ acls: 7334, bsls: 7336 }),
  CARE_LEVEL: Object.freeze({ ga_home: 7344, ga_ward: 7346, ga_tracheostomy: 7340, ga_ventilator: 7338 }),
  CRITICAL_LEVEL: Object.freeze({ ga_home: 7330, ga_ward: 7332, ga_tracheostomy: 6052, ga_ventilator: 6050 }),
  OXYGEN_REQUIRED: ACTUAL_OPTIONS.OXYGEN_REQUIRED,
  URGENCY: HMR_OPTIONS.TREATMENT_URGENCY,
});
const GA_QUOTATION_CURRENCY = Object.freeze({
  3878: 'AED', 3880: 'USD', 3882: 'OMR', 3884: 'AUD', 3886: 'GBP',
  3888: 'INR', 3890: 'SGD', 3892: 'EUR', 3894: 'CNY', 3896: 'BRL', 6032: 'SAR',
});
// Category 18 quotation fields: multi-file Quotation field, Double amount, enumeration Currency; never UF_CRM_1795177914.
const GA_QUOTATION_FIELD = Object.freeze({
  FILE: 'UF_CRM_1776053038841',
  AMOUNT: 'UF_CRM_6A3399F56ECFF',
  CURRENCY: 'UF_CRM_6A327A6809106',
});
const GA_PROFILE = Object.freeze({
  name: PROFILE_GA,
  categoryId: 18,
  newStageId: 'C18:NEW',
  documentsField: GA_FIELD.MEDICAL_REPORT,
  documentsMultiple: true, // verified: UF_CRM_1795447841 is a multiple-file field (Multiple: Yes)
  referenceField: GA_FIELD.CASE_REFERENCE,
  closedStageIds: Object.freeze(['C18:WON', 'C18:LOSE', 'C18:APOLOGY']),
  quotationFields: GA_QUOTATION_FIELD,
  quotationFileMultiple: true, // verified: UF_CRM_1776053038841 is a multiple-file field (Multiple: Yes)
  quotationCurrencyOptions: GA_QUOTATION_CURRENCY,
  stageIds: Object.freeze(Object.keys(GA_STAGES)),
  workflowStageIds: Object.freeze(Object.keys(GA_STAGES).filter((id) => GA_STAGES[id].workflow)),
  services: Object.freeze(['ground']),
});

// ---- MVT profile: Medical Value Travel, SPA Entity Type 1042, Category 14 ------------------------------------------
const PROFILE_MVT = 'mvt';
const MVT_STAGES = Object.freeze({
  'DT1042_14:NEW': Object.freeze({ label: 'Enquiry', workflow: true, rank: 0, key: 'submitted', status: 'submitted', milestone: 'enquiry' }),
  'DT1042_14:PREPARATION': Object.freeze({ label: 'Quotation', workflow: true, rank: 1, key: 'scheduled', status: 'scheduled', milestone: 'quotation' }),
  'DT1042_14:UC_C4JUHW': Object.freeze({ label: 'In Progress', workflow: true, rank: 2, key: 'in_progress', status: 'in_progress', milestone: 'in_progress' }),
  'DT1042_14:CLIENT': Object.freeze({ label: 'Confirm', workflow: true, rank: 3, key: 'in_progress', status: 'in_progress', milestone: 'confirm' }),
  'DT1042_14:SUCCESS': Object.freeze({ label: 'Case Completed', workflow: true, rank: 4, key: 'completed', status: 'completed', milestone: 'completed' }),
});
const MVT_FIELD = Object.freeze({
  PATIENT_NAME: 'UF_CRM_1775637288921',
  PATIENT_AGE: 'UF_CRM_1768195253912',
  PATIENT_GENDER: 'UF_CRM_1775813710026',
  PATIENT_CONTACT: 'UF_CRM_PHONE_MOBILE',
  APP_PATIENT_NAME: 'UF_CRM_6_1790046283987',
  APP_PATIENT_AGE: 'UF_CRM_6_1790046389978',
  APP_PATIENT_GENDER: 'UF_CRM_6_1790046434490',
  PATIENT_LOCATION: 'UF_CRM_6_1790046665866',
  COUNTRY_CODE: 'UF_CRM_6_1790046349851',
  SERVICE_CODE: 'UF_CRM_6_1790046370331',
  APP_CONTACT_NUMBER: 'UF_CRM_6_1797512824',
  RELATIONSHIP: 'UF_CRM_6_1797512134',
  TREATMENT_SCOPE: 'UF_CRM_6_1797511072',
  DESTINATION_COUNTRY: 'UF_CRM_6_1797511628',
  DESTINATION_CITY: 'UF_CRM_6_1797602891',
  SPECIALTY_REQUIRED: 'UF_CRM_6_1797511850',
  OTHER_SPECIALTY: 'UF_CRM_6_1797512020',
  PREFERRED_TREATMENT_DATE: 'UF_CRM_6_1797512618',
  MEDICAL_HISTORY: 'UF_CRM_6A97C2BFDE2E9',
  MEDICAL_REPORTS: 'UF_CRM_6_1790046997770',
  FINAL_AMOUNT: 'UF_CRM_6_1790046609234',
  QUOTATION_PDF: 'UF_CRM_6_1790046633394',
});
const MVT_OPTIONS = Object.freeze({
  GENDER: Object.freeze({ female: 4850, male: 4852, other: 4854 }),
  LEGACY_GENDER: Object.freeze({ male: 5218, female: 5220, other: 5222 }),
  COUNTRY_CODE: Object.freeze({
    IN: 4834,
    AE: 4836,
    OM: 4838,
    GB: 4840,
    US: 4842,
    SA: 4844,
    BD: 4962,
  }),
  SERVICE_CODE: Object.freeze({ mvt: 4902 }),
  TREATMENT_SCOPE: Object.freeze({ domestic: 7546, international: 7548 }),
  SPECIALTY_REQUIRED: Object.freeze({
    'Cardiology and Cardiac Surgery': 7550,
    Oncology: 7552,
    'Orthopedics and Joint Replacement': 7554,
    'Neurology and Neurosurgery': 7556,
    'Transplant (Kidney, Liver, Bone Marrow)': 7558,
    Gastroenterology: 7560,
    Urology: 7562,
    Nephrology: 7564,
    'Gynecology and IVF': 7566,
    Pediatrics: 7568,
    Ophthalmology: 7570,
    ENT: 7572,
    Dermatology: 7574,
    Dental: 7576,
    'Bariatric and Weight Loss': 7578,
    Spine: 7580,
    Pulmonology: 7582,
    Endocrinology: 7584,
    'Plastic and Cosmetic Surgery': 7586,
    'General Surgery': 7588,
    'Internal Medicine': 7590,
    'Rehabilitation and Physiotherapy': 7592,
    'Ayurveda and Wellness': 7594,
    Other: 7596,
  }),
  RELATIONSHIP: Object.freeze({
    self: 7598,
    father: 7600,
    mother: 7602,
    brother: 7604,
    sister: 7606,
    spouse: 7608,
    son: 7610,
    daughter: 7612,
    friend: 7614,
    other: 7616,
  }),
});
const MVT_QUOTED_STAGE_ID = 'DT1042_14:PREPARATION';
const MVT_QUOTATION_FIELD = Object.freeze({
  FILE: MVT_FIELD.QUOTATION_PDF,
  AMOUNT: MVT_FIELD.FINAL_AMOUNT,
  CURRENCY: 'currencyId',
});
const MVT_PROFILE = Object.freeze({
  name: PROFILE_MVT,
  entityType: 'spa',
  entityTypeId: 1042,
  categoryId: 14,
  newStageId: 'DT1042_14:NEW',
  documentsField: MVT_FIELD.MEDICAL_REPORTS,
  documentsMultiple: true,
  referenceField: 'title',
  closedStageIds: Object.freeze(['DT1042_14:SUCCESS']),
  quotationFields: MVT_QUOTATION_FIELD,
  quotationFileMultiple: true,
  stageIds: Object.freeze(Object.keys(MVT_STAGES)),
  workflowStageIds: Object.freeze(Object.keys(MVT_STAGES).filter((id) => MVT_STAGES[id].workflow)),
  services: Object.freeze(['medvalue']),
});

// ---- Teleconsultation profile: Humancare Connect, SPA Entity Type 1066, Category 42 ----------------------------------
const PROFILE_TELE = 'tele';
const TELE_STAGES = Object.freeze({
  'DT1066_42:NEW': Object.freeze({ label: 'Enquiry', workflow: true, rank: 0, key: 'submitted', status: 'submitted', milestone: 'enquiry' }),
  'DT1066_42:PREPARATION': Object.freeze({ label: 'Quoted', workflow: true, rank: 1, key: 'scheduled', status: 'scheduled', milestone: 'quoted' }),
  'DT1066_42:CLIENT': Object.freeze({ label: 'Confirmed', workflow: true, rank: 2, key: 'in_progress', status: 'in_progress', milestone: 'confirm' }),
  'DT1066_42:UC_IHTE5U': Object.freeze({ label: 'Activate', workflow: true, rank: 3, key: 'in_progress', status: 'in_progress', milestone: 'in_progress' }),
  'DT1066_42:SUCCESS': Object.freeze({ label: 'Case Completed', workflow: true, rank: 4, key: 'completed', status: 'completed', milestone: 'completed' }),
});
const TELE_QUOTED_STAGE_ID = 'DT1066_42:PREPARATION';
const TELE_FIELD = Object.freeze({
  CONSULTATION_TYPE: 'UF_CRM_10_1796453897022',
  CONSULTATION_SCOPE: 'UF_CRM_10_1797767008',
  PATIENT_NAME: 'UF_CRM_10_1796453601922',
  PATIENT_AGE: 'UF_CRM_10_1796453626497',
  PATIENT_GENDER: 'UF_CRM_10_1796453664789',
  COUNTRY: 'UF_CRM_ADDRESS_COUNTRY',
  CONTACT_NUMBER: 'UF_CRM_1795171315',
  CURRENT_ADDRESS: 'UF_CRM_10_1796453917324',
  PRESENT_MEDICAL_ISSUE: 'UF_CRM_10_1796453723359',
  ALLERGY_DETAILS: 'UF_CRM_10_1797767099',
  PREFERRED_VISIT_DATE: 'UF_CRM_1795171360',
});
const TELE_OPTIONS = Object.freeze({
  CONSULTATION_TYPE: Object.freeze({ online: 6340, house_call: 7728, doctor_on_call: 6338 }),
  CONSULTATION_SCOPE: Object.freeze({ domestic: 7730, international: 7732 }),
  GENDER: Object.freeze({ male: 6332, female: 6334, other: 6336 }),
});
const TELE_QUOTATION_CURRENCY_OPTIONS = Object.freeze({
  6352: 'USD',
  7734: 'INR',
  7736: 'EUR',
  7738: 'GBP',
});
const TELE_QUOTATION_FIELD = Object.freeze({
  FILE: 'UF_CRM_10_1796454373618',
  AMOUNT: 'UF_CRM_10_1796454332307',
  CURRENCY: 'UF_CRM_10_1796455049166',
});
const TELE_PROFILE = Object.freeze({
  name: PROFILE_TELE,
  entityType: 'spa',
  entityTypeId: 1066,
  categoryId: 42,
  newStageId: 'DT1066_42:NEW',
  referenceField: 'title',
  closedStageIds: Object.freeze(['DT1066_42:SUCCESS', 'DT1066_42:FAIL', 'DT1066_42:UC_0MMKGK']),
  quotationFields: TELE_QUOTATION_FIELD,
  quotationFileMultiple: false,
  quotationCurrencyOptions: TELE_QUOTATION_CURRENCY_OPTIONS,
  stageIds: Object.freeze(Object.keys(TELE_STAGES)),
  workflowStageIds: Object.freeze(Object.keys(TELE_STAGES).filter((id) => TELE_STAGES[id].workflow)),
  services: Object.freeze(['tele']),
});

// ---- Marine Medical Safety profile: Deal Category 42 ------------------------------------------------------------------
// A sixth fixed service profile (Deal entity). Never selected by BITRIX_DEAL_PROFILE.
// Note: Teleconsultation SPA (entityType: 'spa', entityTypeId: 1066) also uses categoryId 42;
// profileForCategory(categoryId, entityType) distinguishes them by entityType.
const PROFILE_MARINE = 'marine';
const MARINE_STAGES = Object.freeze({
  'C42:NEW': Object.freeze({ label: 'Enquiry', workflow: true, rank: 0 }),
  'C42:PREPARATION': Object.freeze({ label: 'Quoted', workflow: true, rank: 1, milestone: 'payment' }),
  'C42:PREPAYMENT_INVOIC': Object.freeze({ label: 'Confirmed', workflow: true, rank: 2 }),
  'C42:EXECUTING': Object.freeze({ label: 'Activate', workflow: true, rank: 3, key: 'in_progress', status: 'in_progress', milestone: 'in_progress' }),
  'C42:FINAL_INVOICE': Object.freeze({ label: 'Invoice', workflow: true, rank: 4 }),
  'C42:WON': Object.freeze({ label: 'Case Completed', workflow: true, rank: 5, key: 'completed', status: 'completed', milestone: 'completed' }),
  'C42:UC_M0BI8N': Object.freeze({ label: 'Junk', workflow: false }),
  'C42:LOSE': Object.freeze({ label: 'Deal lost', workflow: false }),
  'C42:APOLOGY': Object.freeze({ label: 'Duplicate', workflow: false }),
});
const MARINE_FIELD = Object.freeze({
  PATIENT_NAME: ACTUAL_FIELD.PATIENT_NAME,
  PATIENT_AGE: ACTUAL_FIELD.PATIENT_AGE,
  GENDER: ACTUAL_FIELD.GENDER,
  ORIGIN_CITY: ACTUAL_FIELD.ORIGIN_CITY,
  DESTINATION_CITY: ACTUAL_FIELD.DESTINATION_CITY,
  MEDICAL_HISTORY: ACTUAL_FIELD.MEDICAL_HISTORY,
  CRITICAL_LEVEL: ACTUAL_FIELD.CRITICAL_LEVEL,
  OXYGEN_REQUIRED: ACTUAL_FIELD.OXYGEN_REQUIRED,
  OXYGEN_FLOW_LPM: ACTUAL_FIELD.OXYGEN_FLOW_LPM, // integer field in Bitrix
  ORIGIN_COUNTRY: ACTUAL_FIELD.COUNTRY,
  DESTINATION_COUNTRY: 'UF_CRM_1797505507',
  DATE_OF_SERVICE: FIELD.DATE_OF_SERVICE,
  PATIENT_RELATIONSHIP: 'UF_CRM_1778922549836',
  MEDICAL_SUMMARY: 'UF_CRM_1779179080',
  SERVICE_CODE: 'UF_CRM_1797937937396',
  SERVICE_SCOPE: HMR_FIELD.TRANSFER_SCOPE,
  MEDICAL_REPORTS: ACTUAL_FIELD.MEDICAL_REPORTS, // file, MULTIPLE
});
const MARINE_OPTIONS = Object.freeze({
  GENDER: ACTUAL_OPTIONS.GENDER,
  CRITICAL_LEVEL: Object.freeze({
    crit_icu: 6048,
    crit_ventilated: 6050,
    crit_tracheostomy: 6052,
    crit_ecmo: 6054,
  }),
  OXYGEN_REQUIRED: ACTUAL_OPTIONS.OXYGEN_REQUIRED,
  PATIENT_RELATIONSHIP: Object.freeze({
    employer: 8208,
    family: 8210,
  }),
  SERVICE_CODE: Object.freeze({ mms: 8200 }),
  SERVICE_SCOPE: HMR_OPTIONS.TRANSFER_SCOPE, // domestic: 7238, international: 7240
});
const MARINE_FAMILY_RELATIONSHIPS = new Set(['father', 'mother', 'brother', 'sister', 'spouse', 'son', 'daughter']);
const MARINE_OMITTED_RELATIONSHIPS = new Set(['self', 'friend', 'other']);
// Maps the mobile/backend patientRelationship value to the confirmed Bitrix enum (Employer = 8208, Family = 8210).
// Self, Friend and Other have no Bitrix enum option on UF_CRM_1778922549836 and are omitted; any other non-empty
// value is rejected as unsupported rather than guessing an enum.
function mapMarinePatientRelationship(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return { enumId: undefined, summaryText: undefined };
  if (typeof value !== 'string') return { enumId: undefined, unsupported: true, summaryText: undefined };
  const original = value.trim();
  const key = original.toLowerCase();
  if (key === 'employer') return { enumId: MARINE_OPTIONS.PATIENT_RELATIONSHIP.employer, summaryText: original };
  if (MARINE_FAMILY_RELATIONSHIPS.has(key)) return { enumId: MARINE_OPTIONS.PATIENT_RELATIONSHIP.family, summaryText: original };
  if (MARINE_OMITTED_RELATIONSHIPS.has(key)) return { enumId: undefined, omitted: true, summaryText: original };
  return { enumId: undefined, unsupported: true, summaryText: original };
}
const MARINE_QUOTED_STAGE_ID = 'C42:PREPARATION';
const MARINE_QUOTATION_FIELD = Object.freeze({
  FILE: GA_QUOTATION_FIELD.FILE, // UF_CRM_1776053038841 (multiple file field; never UF_CRM_1795177914)
  AMOUNT: ACTUAL_QUOTATION_FIELD.AMOUNT, // OPPORTUNITY
  CURRENCY: ACTUAL_QUOTATION_FIELD.CURRENCY, // CURRENCY_ID
});
const MARINE_PROFILE = Object.freeze({
  name: PROFILE_MARINE,
  entityType: 'deal',
  categoryId: 42,
  newStageId: 'C42:NEW',
  documentsField: MARINE_FIELD.MEDICAL_REPORTS,
  documentsMultiple: true,
  referenceField: 'TITLE',
  closedStageIds: Object.freeze(['C42:WON', 'C42:LOSE', 'C42:UC_M0BI8N', 'C42:APOLOGY']),
  quotationFields: MARINE_QUOTATION_FIELD,
  quotationFileMultiple: true,
  stageIds: Object.freeze(Object.keys(MARINE_STAGES)),
  workflowStageIds: Object.freeze(Object.keys(MARINE_STAGES).filter((id) => MARINE_STAGES[id].workflow)),
  services: Object.freeze(['marine']),
});

// PROFILES is what BITRIX_DEAL_PROFILE may name (test and actual). ALL_PROFILES also holds fixed service profiles (HMR, HHC, GA, MVT, TELE and MARINE); it is what a stored stamp
// (an outbox event's payload.profile, a Deal link's profile) is read against.
const PROFILES = Object.freeze({ [PROFILE_TEST]: TEST_PROFILE, [PROFILE_ACTUAL]: ACTUAL_PROFILE });
const ALL_PROFILES = Object.freeze({ ...PROFILES, [PROFILE_HMR]: HMR_PROFILE, [PROFILE_HHC]: HOMECARE_PROFILE, [PROFILE_GA]: GA_PROFILE, [PROFILE_MVT]: MVT_PROFILE, [PROFILE_TELE]: TELE_PROFILE, [PROFILE_MARINE]: MARINE_PROFILE });

// The profile named by BITRIX_DEAL_PROFILE, or null. There is deliberately no default, and "hmr" is not accepted here (it is not in PROFILES).
function resolveProfile(env = process.env) {
  const name = typeof env.BITRIX_DEAL_PROFILE === 'string' ? env.BITRIX_DEAL_PROFILE.trim() : '';
  return Object.prototype.hasOwnProperty.call(PROFILES, name) ? PROFILES[name] : null;
}

// The profile's correlation field, or null when it is not explicitly configured. HHC uses TITLE only as its internal Case correlation key because Bitrix
// generates its own Case Reference field; all other profiles require their configured UF_CRM_ field. There is no implicit title fallback.
const REFERENCE_FIELD = /^UF_CRM_[A-Za-z0-9_]{1,60}$/;
const referenceFieldOf = (profile) => {
  if (profile && profile.name === PROFILE_HHC && profile.referenceField === 'TITLE') return 'TITLE';
  if (profile && profile.name === PROFILE_MARINE && profile.referenceField === 'TITLE') return 'TITLE';
  if (profile && profile.name === PROFILE_MVT && (profile.referenceField === 'title' || profile.referenceField === 'TITLE')) return profile.referenceField;
  if (profile && profile.name === PROFILE_TELE && (profile.referenceField === 'title' || profile.referenceField === 'TITLE')) return profile.referenceField;
  return profile && typeof profile.referenceField === 'string' && REFERENCE_FIELD.test(profile.referenceField) ? profile.referenceField : null;
};

// The profile named by BITRIX_DEAL_PROFILE as a bare name, or null.
const activeProfileName = (env = process.env) => { const profile = resolveProfile(env); return profile ? profile.name : null; };

// The profile a stored Bitrix category belongs to (BitrixDealLink.categoryId + entityType), or null when it is neither.
// Category 42 is shared by Marine Medical Safety (Deal) and Teleconsultation (SPA 1066): when entityType is 'deal',
// Category 42 resolves to MARINE_PROFILE; when 'spa' (or omitted for legacy Tele callers), it resolves to TELE_PROFILE.
function profileForCategory(categoryId, entityType) {
  if (categoryId == null) return null;
  const text = String(categoryId);
  const type = typeof entityType === 'string' ? entityType.trim().toLowerCase() : null;
  if (text === String(TEST_PROFILE.categoryId) && (!type || type === 'deal')) return TEST_PROFILE;
  if (text === String(ACTUAL_PROFILE.categoryId) && (!type || type === 'deal')) return ACTUAL_PROFILE;
  if (text === String(HMR_PROFILE.categoryId) && (!type || type === 'deal')) return HMR_PROFILE;
  if (text === String(HOMECARE_PROFILE.categoryId) && (!type || type === 'deal')) return HOMECARE_PROFILE;
  if (text === String(GA_PROFILE.categoryId) && (!type || type === 'deal')) return GA_PROFILE;
  if (text === String(MARINE_PROFILE.categoryId) && type === 'deal') return MARINE_PROFILE;
  if (text === String(MVT_PROFILE.categoryId) && (!type || type === 'spa')) return MVT_PROFILE;
  if (text === String(TELE_PROFILE.categoryId) && (!type || type === 'spa')) return TELE_PROFILE;
  return null;
}

// The stamp written onto a new outbox event: the profile the event is queued for. Throws when none is configured, so an event is
// never written without one when Bitrix is going to be used; callers that run with Bitrix off pass nothing (see stampProfile).
function stampProfile(payload, env = process.env) {
  const profile = resolveProfile(env);
  return profile ? { ...payload, profile: profile.name } : { ...payload };
}

// null when `payload` may be processed by `active` (a profile object), otherwise a short code. A missing stamp is a legacy event: it
// belongs to the test pipeline only.
function eventProfileProblem(payload, active) {
  if (!active) return 'profile_not_configured';
  const stamped = payload && typeof payload === 'object' && typeof payload.profile === 'string' ? payload.profile : null;
  const eventProfile = stamped === null ? PROFILE_TEST : stamped;
  if (!Object.prototype.hasOwnProperty.call(ALL_PROFILES, eventProfile)) return 'event_profile_unknown';
  return eventProfile === active.name ? null : 'event_profile_mismatch';
}

// -> { ok: true, entry } for the five workflow stages, otherwise { ok: false, code } (the caller quarantines; nothing is guessed).
//   stage_missing  no stage id at all
//   non_workflow_stage  Junk, Deal lost or Duplicate
//   unknown_stage  any other id (including every test-pipeline id such as "C38:NEW")
function lookupActualStage(stageId, stages = ACTUAL_STAGES) {
  if (typeof stageId !== 'string' || stageId === '') return { ok: false, code: 'stage_missing' };
  if (!Object.prototype.hasOwnProperty.call(stages, stageId)) return { ok: false, code: 'unknown_stage' };
  const entry = stages[stageId];
  if (!entry.workflow) return { ok: false, code: 'non_workflow_stage' };
  return { ok: true, entry };
}

// What a Deal-file call needs for a profile: the Documents field and whether it holds one file or several. null when the profile's
// metadata is missing or invalid (the caller then refuses; nothing is assumed).
function documentsConfig(profile) {
  if (!profile || typeof profile.documentsField !== 'string' || !/^UF_CRM_[A-Za-z0-9_]{1,60}$/.test(profile.documentsField)) return null;
  if (typeof profile.documentsMultiple !== 'boolean') return null;
  return { documentsField: profile.documentsField, documentsMultiple: profile.documentsMultiple };
}

// The ONLY ids the actual and HMR profiles may both use, each bound to the ROLE it plays. Anything else shared between them is refused at load. An id here
// is valid only in its own role on BOTH sides (a quotation PDF id as a documents field, an amount as a reference field, ... is refused). Every entry is built from
// the existing constants, so it cannot drift from the profiles; do not add an entry without an explicit approval.
const SHARED_ACTUAL_HMR = Object.freeze([
  Object.freeze({ role: 'case_reference', id: ACTUAL_FIELD.CASE_REFERENCE }),
  Object.freeze({ role: 'quotation_file', id: ACTUAL_QUOTATION_FIELD.FILE }),
  Object.freeze({ role: 'quotation_amount', id: ACTUAL_QUOTATION_FIELD.AMOUNT }),
  Object.freeze({ role: 'quotation_currency', id: ACTUAL_QUOTATION_FIELD.CURRENCY }),
]);
const SHARED_ACTUAL_HHC = Object.freeze([
  Object.freeze({ role: 'documents_field', id: ACTUAL_FIELD.MEDICAL_REPORTS }),
  Object.freeze({ role: 'quotation_file', id: ACTUAL_QUOTATION_FIELD.FILE }),
  Object.freeze({ role: 'quotation_amount', id: ACTUAL_QUOTATION_FIELD.AMOUNT }),
  Object.freeze({ role: 'quotation_currency', id: ACTUAL_QUOTATION_FIELD.CURRENCY }),
]);

// The ONLY id HHC may share with the test pipeline's fields (bitrix-deal.js), bound to its role.
const SHARED_TEST_HHC = Object.freeze([Object.freeze({ role: 'care_level', id: FIELD.CARE_LEVEL })]);

// GA (Category 18) intentionally shares these exact fields with actual (in their exact roles) and care_level + quotation_amount with test.
const SHARED_ACTUAL_GA = Object.freeze([
  Object.freeze({ role: 'case_reference', id: ACTUAL_FIELD.CASE_REFERENCE }),
  Object.freeze({ role: 'travel_type', id: ACTUAL_FIELD.TRAVEL_TYPE }),
  Object.freeze({ role: 'critical_level', id: ACTUAL_FIELD.CRITICAL_LEVEL }),
  Object.freeze({ role: 'patient_name', id: ACTUAL_FIELD.PATIENT_NAME }),
  Object.freeze({ role: 'patient_age', id: ACTUAL_FIELD.PATIENT_AGE }),
  Object.freeze({ role: 'gender', id: ACTUAL_FIELD.GENDER }),
  Object.freeze({ role: 'origin_city', id: ACTUAL_FIELD.ORIGIN_CITY }),
  Object.freeze({ role: 'destination_city', id: ACTUAL_FIELD.DESTINATION_CITY }),
  Object.freeze({ role: 'country', id: ACTUAL_FIELD.COUNTRY }),
  Object.freeze({ role: 'contact_number', id: ACTUAL_FIELD.CONTACT_NUMBER }),
  Object.freeze({ role: 'preferred_date', id: ACTUAL_FIELD.PREFERRED_DATE }),
  Object.freeze({ role: 'medical_history', id: ACTUAL_FIELD.MEDICAL_HISTORY }),
  Object.freeze({ role: 'oxygen_required', id: ACTUAL_FIELD.OXYGEN_REQUIRED }),
  Object.freeze({ role: 'oxygen_flow_lpm', id: ACTUAL_FIELD.OXYGEN_FLOW_LPM }),
  Object.freeze({ role: 'documents_field', id: ACTUAL_FIELD.MEDICAL_REPORTS }),
  Object.freeze({ role: 'quotation_amount', id: ACTUAL_QUOTATION_FIELD.AMOUNT }),
  Object.freeze({ role: 'quotation_currency', id: ACTUAL_QUOTATION_FIELD.CURRENCY }),
]);
const SHARED_TEST_GA = Object.freeze([
  Object.freeze({ role: 'care_level', id: FIELD.CARE_LEVEL }),
  Object.freeze({ role: 'quotation_amount', id: QUOTATION_FIELD.AMOUNT }),
]);

const SHARED_ACTUAL_MARINE = Object.freeze([
  Object.freeze({ role: 'patient_name', id: ACTUAL_FIELD.PATIENT_NAME }),
  Object.freeze({ role: 'patient_age', id: ACTUAL_FIELD.PATIENT_AGE }),
  Object.freeze({ role: 'gender', id: ACTUAL_FIELD.GENDER }),
  Object.freeze({ role: 'origin_city', id: ACTUAL_FIELD.ORIGIN_CITY }),
  Object.freeze({ role: 'destination_city', id: ACTUAL_FIELD.DESTINATION_CITY }),
  Object.freeze({ role: 'medical_history', id: ACTUAL_FIELD.MEDICAL_HISTORY }),
  Object.freeze({ role: 'critical_level', id: ACTUAL_FIELD.CRITICAL_LEVEL }),
  Object.freeze({ role: 'oxygen_required', id: ACTUAL_FIELD.OXYGEN_REQUIRED }),
  Object.freeze({ role: 'oxygen_flow_lpm', id: ACTUAL_FIELD.OXYGEN_FLOW_LPM }),
  Object.freeze({ role: 'country', id: ACTUAL_FIELD.COUNTRY }),
  Object.freeze({ role: 'documents_field', id: ACTUAL_FIELD.MEDICAL_REPORTS }),
  Object.freeze({ role: 'quotation_amount', id: ACTUAL_QUOTATION_FIELD.AMOUNT }),
  Object.freeze({ role: 'quotation_currency', id: ACTUAL_QUOTATION_FIELD.CURRENCY }),
]);
const SHARED_HMR_MARINE = Object.freeze([
  Object.freeze({ role: 'service_scope', id: HMR_FIELD.TRANSFER_SCOPE }),
]);
const SHARED_TEST_MARINE = Object.freeze([
  Object.freeze({ role: 'date_of_service', id: FIELD.DATE_OF_SERVICE }),
]);

// [{ id, role }] for every id a profile uses. `named` are the roles that may be shared; everything else carries the role 'own'.
const quotationRolesOf = (fields) => (fields ? [['quotation_file', fields.FILE], ['quotation_amount', fields.AMOUNT], ['quotation_currency', fields.CURRENCY]] : []);
function idsOf(profile, own, extra = []) {
  return [
    ['own', String(profile.categoryId)], ['own', profile.newStageId], ['documents_field', profile.documentsField], ...profile.stageIds.map((id) => ['own', id]),
    ...own.map((id) => ['own', id]), ['case_reference', profile.referenceField], ...quotationRolesOf(profile.quotationFields), ...extra,
  ].filter(([, id]) => typeof id === 'string').map(([role, id]) => ({ role, id }));
}

// The problems between the three profiles, as readable lines (empty = none). Pure, so a test can hand it tampered profiles.
function disjointProblems({ test = TEST_PROFILE, actual = ACTUAL_PROFILE, hmr = HMR_PROFILE, shared = SHARED_ACTUAL_HMR, sharedHhc = SHARED_ACTUAL_HHC, sharedTestHhc = SHARED_TEST_HHC } = {}) {
  const problems = [];
  const testIds = new Set([String(test.categoryId), test.newStageId, test.documentsField, ...test.stageIds, ...Object.values(FIELD), ...Object.values(QUOTATION_FIELD)]);
  const actualEntries = idsOf(actual, [...Object.values(ACTUAL_FIELD).filter((id) => id !== ACTUAL_FIELD.CASE_REFERENCE && id !== ACTUAL_FIELD.MEDICAL_REPORTS)]);
  const actualSet = new Set(actualEntries.map((e) => e.id));
  const actualIds = [String(actual.categoryId), actual.newStageId, actual.documentsField, ...actual.stageIds, ...Object.values(ACTUAL_FIELD), ...Object.values(actual.quotationFields)];
  const sharedWithTest = actualIds.filter((id) => testIds.has(id));
  if (sharedWithTest.length) problems.push(`Bitrix profiles share ids: ${sharedWithTest.join(', ')}`);

  // The allow-list is exact: each entry names the very id both profiles use in that role, so a profile edited alone is caught here.
  const roleIdOf = (profile, role) => { const hit = idsOf(profile, []).find((e) => e.role === role); return hit ? hit.id : undefined; };
  for (const { role, id } of shared) {
    if (roleIdOf(actual, role) !== id) problems.push(`the shared ${role} is not the actual profile's own ${role}`);
    if (roleIdOf(hmr, role) !== id) problems.push(`the shared ${role} is not the HMR profile's own ${role}`);
    if (testIds.has(id)) problems.push(`the shared ${role} is also a test-profile id`);
  }
  // Every id HMR uses: never a test id; an actual id only when it is an allow-list entry used by HMR in that same role.
  const hmrShared = [];
  for (const { role, id } of idsOf(hmr, Object.values(HMR_FIELD))) {
    if (testIds.has(id)) { hmrShared.push(id); continue; }
    if (!actualSet.has(id) && !actualIds.includes(id)) continue;
    if (!shared.some((entry) => entry.id === id && entry.role === role)) hmrShared.push(id);
  }
  if (hmrShared.length) problems.push(`The HMR profile shares ids: ${[...new Set(hmrShared)].join(', ')}`);
  // HHC may share only the explicitly approved Documents field and three quotation fields with the actual profile, each in its exact role.
  for (const { role, id } of sharedHhc) {
    if (roleIdOf(actual, role) !== id) problems.push(`the shared HHC ${role} is not the actual profile's own ${role}`);
    if (roleIdOf(HOMECARE_PROFILE, role) !== id) problems.push(`the shared HHC ${role} is not the HHC profile's own ${role}`);
    if (testIds.has(id)) problems.push(`the shared HHC ${role} is also a test-profile id`);
  }
  const hhcShared = [];
  // Medical History is the one explicitly approved cross-pipeline application field. Keep it out of the generic HHC-own-id
  // collision check; its exact identity is pinned to ACTUAL_FIELD.MEDICAL_HISTORY below.
  if (HOMECARE_FIELD.MEDICAL_HISTORY !== ACTUAL_FIELD.MEDICAL_HISTORY) problems.push('the shared HHC Medical History field does not match the approved application field');
  // Care Level is shared with the test pipeline's field, so it carries its own role instead of 'own'.
  if (HOMECARE_FIELD.CARE_LEVEL !== FIELD.CARE_LEVEL) problems.push('the shared HHC Care Level field does not match the approved field');
  const hhcOwn = Object.entries(HOMECARE_FIELD).filter(([key]) => key !== 'MEDICAL_HISTORY' && key !== 'CARE_LEVEL').map(([, id]) => id);
  for (const { role, id } of idsOf(HOMECARE_PROFILE, hhcOwn, [['care_level', HOMECARE_FIELD.CARE_LEVEL]])) {
    if (testIds.has(id)) {
      if (!sharedTestHhc.some((entry) => entry.id === id && entry.role === role)) hhcShared.push(id);
      continue;
    }
    if (!actualSet.has(id) && !actualIds.includes(id)) continue;
    if (!sharedHhc.some((entry) => entry.id === id && entry.role === role)) hhcShared.push(id);
  }
  if (hhcShared.length) problems.push(`The HHC profile shares ids: ${[...new Set(hhcShared)].join(', ')}`);
  // GA (Category 18): may share only its explicitly allow-listed ACTUAL_FIELD roles and care_level / quotation_amount (with test).
  const gaAllowedActual = new Set(SHARED_ACTUAL_GA.map((e) => e.id));
  const gaAllowedTest = new Set(SHARED_TEST_GA.map((e) => e.id));
  for (const [role, id] of [
    ['own', String(GA_PROFILE.categoryId)], ['own', GA_PROFILE.newStageId], ['documents_field', GA_PROFILE.documentsField],
    ...GA_PROFILE.stageIds.map((stageId) => ['own', stageId]), ['case_reference', GA_PROFILE.referenceField],
    ...quotationRolesOf(GA_PROFILE.quotationFields), ['travel_type', GA_FIELD.TRAVEL_TYPE], ['critical_level', GA_FIELD.CRITICAL_LEVEL],
    ['care_level', GA_FIELD.CARE_LEVEL], ['oxygen_flow_lpm', GA_FIELD.OXYGEN_FLOW_LPM], ['urgency', GA_FIELD.URGENCY],
  ]) {
    if (testIds.has(id) && !gaAllowedTest.has(id)) problems.push(`The GA profile shares test id: ${id}`);
    if ((actualSet.has(id) || actualIds.includes(id)) && !gaAllowedActual.has(id)) problems.push(`The GA profile shares actual id: ${id}`);
    if (role === 'quotation_file' && id === ACTUAL_QUOTATION_FIELD.FILE) problems.push('GA quotation file must not use UF_CRM_1795177914');
  }
  // Marine (Deal Category 42): may share only its explicitly allow-listed ACTUAL_FIELD roles, HMR_FIELD.TRANSFER_SCOPE, and FIELD.DATE_OF_SERVICE.
  // Category 42 is shared with Teleconsultation SPA (entityType: 'spa'), which is distinct by entityType.
  const marineAllowedActual = new Set(SHARED_ACTUAL_MARINE.map((e) => e.id));
  const marineAllowedHmr = new Set(SHARED_HMR_MARINE.map((e) => e.id));
  const marineAllowedTest = new Set(SHARED_TEST_MARINE.map((e) => e.id));
  const hmrFieldSet = new Set(Object.values(HMR_FIELD));
  for (const [role, id] of [
    ['own', MARINE_PROFILE.newStageId],
    ...MARINE_PROFILE.stageIds.map((stageId) => ['own', stageId]),
    ['patient_name', MARINE_FIELD.PATIENT_NAME],
    ['patient_age', MARINE_FIELD.PATIENT_AGE],
    ['gender', MARINE_FIELD.GENDER],
    ['origin_city', MARINE_FIELD.ORIGIN_CITY],
    ['destination_city', MARINE_FIELD.DESTINATION_CITY],
    ['medical_history', MARINE_FIELD.MEDICAL_HISTORY],
    ['critical_level', MARINE_FIELD.CRITICAL_LEVEL],
    ['oxygen_required', MARINE_FIELD.OXYGEN_REQUIRED],
    ['oxygen_flow_lpm', MARINE_FIELD.OXYGEN_FLOW_LPM],
    ['country', MARINE_FIELD.ORIGIN_COUNTRY],
    ['own', MARINE_FIELD.DESTINATION_COUNTRY],
    ['documents_field', MARINE_FIELD.MEDICAL_REPORTS],
    ['service_scope', MARINE_FIELD.SERVICE_SCOPE],
    ['date_of_service', MARINE_FIELD.DATE_OF_SERVICE],
    ['own', MARINE_FIELD.PATIENT_RELATIONSHIP],
    ['own', MARINE_FIELD.MEDICAL_SUMMARY],
    ['own', MARINE_FIELD.SERVICE_CODE],
    ...quotationRolesOf(MARINE_PROFILE.quotationFields),
  ]) {
    if (testIds.has(id) && !marineAllowedTest.has(id)) problems.push(`The Marine profile shares test id: ${id}`);
    if (role === 'date_of_service' && id !== FIELD.DATE_OF_SERVICE) problems.push('Marine date_of_service must match FIELD.DATE_OF_SERVICE');
    if ((actualSet.has(id) || actualIds.includes(id)) && !marineAllowedActual.has(id)) problems.push(`The Marine profile shares actual id: ${id}`);
    if (hmrFieldSet.has(id) && !marineAllowedHmr.has(id)) problems.push(`The Marine profile shares HMR id: ${id}`);
    if (role === 'service_scope' && id !== HMR_FIELD.TRANSFER_SCOPE) problems.push('Marine service_scope must match HMR TRANSFER_SCOPE');
    if (role === 'quotation_file' && id === ACTUAL_QUOTATION_FIELD.FILE) problems.push('Marine quotation file must not use UF_CRM_1795177914');
  }
  return problems;
}

// Self-check used by tests and at load: pipeline-owned ids stay disjoint. HMR and HHC may share only their explicit allow-lists with actual, and HHC only Care Level with the test fields.
function assertDisjoint(models) {
  const problems = disjointProblems(models);
  if (problems.length) throw new Error(problems[0]);
}
assertDisjoint();

module.exports = {
  PROFILE_HMR, HMR_PROFILE, HMR_STAGES, HMR_FIELD, HMR_OPTIONS, HMR_QUOTED_STAGE_ID, HMR_QUOTATION_FIELD, SHARED_ACTUAL_HMR,
  PROFILE_HHC, HOMECARE_PROFILE, HOMECARE_STAGES, HOMECARE_FIELD, HOMECARE_OPTIONS, HOMECARE_QUOTED_STAGE_ID, HOMECARE_QUOTATION_FIELD, SHARED_ACTUAL_HHC,
  PROFILE_GA, GA_PROFILE, GA_STAGES, GA_FIELD, GA_OPTIONS, GA_QUOTED_STAGE_ID, GA_QUOTATION_FIELD, GA_QUOTATION_CURRENCY, GA_REQUIRED_SERVICE_OPTION, SHARED_ACTUAL_GA, SHARED_TEST_GA,
  PROFILE_MVT, MVT_PROFILE, MVT_STAGES, MVT_FIELD, MVT_OPTIONS, MVT_QUOTED_STAGE_ID, MVT_QUOTATION_FIELD,
  PROFILE_TELE, TELE_PROFILE, TELE_STAGES, TELE_FIELD, TELE_OPTIONS, TELE_QUOTED_STAGE_ID, TELE_QUOTATION_FIELD, TELE_QUOTATION_CURRENCY_OPTIONS,
  PROFILE_MARINE, MARINE_PROFILE, MARINE_STAGES, MARINE_FIELD, MARINE_OPTIONS, MARINE_QUOTED_STAGE_ID, MARINE_QUOTATION_FIELD, SHARED_ACTUAL_MARINE, SHARED_HMR_MARINE, SHARED_TEST_MARINE, mapMarinePatientRelationship,
  disjointProblems, ALL_PROFILES,
  PROFILE_TEST, PROFILE_ACTUAL, PROFILES, TEST_PROFILE, ACTUAL_PROFILE, ACTUAL_STAGES, COMMERCIAL_STAGES, ACTUAL_FIELD, ACTUAL_QUOTATION_FIELD, quotationFieldsOf, quotationFieldsForProfile, ACTUAL_OPTIONS,
  ACTUAL_CRITICAL_LEVEL_MULTIPLE,
  lookupActualStage, ACTUAL_STAGE_LOST, commercialStageRank, commercialKeyRank, documentsConfig, referenceFieldOf, activeProfileName, resolveProfile, profileForCategory, stampProfile, eventProfileProblem, assertDisjoint,
};
