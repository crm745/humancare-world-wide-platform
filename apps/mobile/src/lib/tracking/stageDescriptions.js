// The short, service-specific line under the "In Progress" and "Completed" steps of the tracking timeline (the approved wording). Every other step,
// and any service without its own wording (Hospitalisation Assistance, an unknown or missing service key), keeps the generic line it always had.
//
// Which service a request is comes from its own serviceKey (never its name), plus, for Teleconsultation, its consultationType: a "house_call"
// is the Doctor on Call visit.
//   air         privatecharter, and the older "air" (Air Ambulance)
//   commercial  commercialair, commercialair_stretcher, commercialair_wheelchair (Commercial Airlines)
//   ground      ground
//   mortal      mortal, mortal_domestic, mortal_international
//   homecare    homecare
//   tele        tele (online, or no type)
//   doctor      tele with consultationType "house_call" (Doctor on Call)
//   medvalue    medvalue (Medical Value Travel)
//   corporate   corporate (Corporate Medical Solutions)
//   marine      marine (Marine Medical Safety)
const GROUP_BY_KEY = Object.freeze({
  privatecharter: 'air', air: 'air',
  commercialair: 'commercial', commercialair_stretcher: 'commercial', commercialair_wheelchair: 'commercial',
  ground: 'ground',
  mortal: 'mortal', mortal_domestic: 'mortal', mortal_international: 'mortal',
  homecare: 'homecare',
  tele: 'tele',
  medvalue: 'medvalue',
  corporate: 'corporate',
  marine: 'marine',
});
export const STAGE_TEXT_GROUPS = Object.freeze(['air', 'commercial', 'ground', 'mortal', 'homecare', 'tele', 'doctor', 'medvalue', 'corporate', 'marine']);
export const STAGES = Object.freeze(['progress', 'completed']);

// The wording group of a request, or null when it has none.
export function stageTextGroupOf(request) {
  if (!request || typeof request !== 'object' || typeof request.serviceKey !== 'string') return null;
  const group = Object.prototype.hasOwnProperty.call(GROUP_BY_KEY, request.serviceKey) ? GROUP_BY_KEY[request.serviceKey] : null;
  if (group === 'tele' && request.consultationType === 'house_call') return 'doctor';
  return group;
}

export const stageTextKey = (group, stage) => `trk_svc_${group}_${stage}_sub`;

// The dictionary key of the line under a step: the service's own wording for In Progress / Completed, otherwise `fallback` (the generic key).
// `stage` is 'progress' or 'completed'; anything else returns the fallback.
export function stageDescriptionKey(request, stage, fallback) {
  const group = stageTextGroupOf(request);
  return group && STAGES.includes(stage) ? stageTextKey(group, stage) : fallback;
}

// Which tracking step is which stage, in each of the app's step lists (the generic five steps, Private Charter's five-stage journey and its milestones).
const STAGE_OF_STEP = Object.freeze({ in_progress: 'progress', service_in_progress: 'progress', mission_in_progress: 'progress', completed: 'completed' });
export const stageOfStep = (stepKey) => (Object.prototype.hasOwnProperty.call(STAGE_OF_STEP, stepKey) ? STAGE_OF_STEP[stepKey] : null);
