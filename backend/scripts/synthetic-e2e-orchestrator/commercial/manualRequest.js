// The Commercial service request is filled in and submitted BY HAND, in the person's own browser, by the patient verified for this run. The harness opens no
// browser and types nothing. It finds the request in the database, read-only; what the request holds is checked by verify.js and its report's storage by
// reportStorage.js.
const crypto = require('crypto');
const fs = require('fs');
const { splitPhone } = require('../browserJourney');
const { TRAVEL_TYPES } = require('./sequence');

const UPLOAD_WAIT_MS = 2 * 60 * 1000;
const POLL_MS = 3000;

const fail = (code, message = code) => Object.assign(new Error(message), { code });
const digits = (value) => String(value || '').replace(/\D/g, '');
const sameNumber = (contact, phone) => digits(contact).endsWith(digits(phone).slice(-10));
const fileSha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const instructions = ({ patientName, phone, pdfPath, travelType, webUrl }) => [
  `FILL IN AND SUBMIT the service request YOURSELF in your own browser at ${webUrl}, signed in as the patient you just registered.`,
  `  Service:        Commercial Airlines, travel type ${TRAVEL_TYPES[travelType].chip}`,
  `  Patient name:   ${patientName}   (exactly, replacing anything pre-filled)`,
  `  Contact number: ${splitPhone(phone)}   (+91)`,
  '  Report:         ONLY this synthetic file. NEVER a real patient or medical document:',
  `                  ${pdfPath}`,
  '  Everything else: made-up test values only. Suggested: age 45, Male, country India, from Mumbai to Delhi, a date two weeks ahead,',
  '                  critical level ICU, urgency Planned, description "SYNTHETIC TEST - no real medical information."',
  'Submit it ONCE and wait for the "Thank You" screen, so the report has finished uploading.',
];

const requestsFor = (prisma, { userId, patientName }) => prisma.serviceRequest.findMany({ where: { OR: [{ userId }, { patientName }] } });

// The report is stored after its scan: the request exists first. This only waits; it does not repeat or send anything.
async function waitForReport(prisma, requestId, { waitMs, pollMs, now, sleep }) {
  const deadline = now().getTime() + waitMs;
  for (;;) {
    const record = await prisma.case.findUnique({ where: { serviceRequestId: requestId }, include: { documents: true } });
    if (record && record.documents.some((d) => d.scanStatus === 'clean')) return;
    if (now().getTime() >= deadline) throw fail('report_not_uploaded', 'no clean report was stored for the request');
    await sleep(pollMs);
  }
}

// Exactly one request, made by this run's patient, now.
function ownRequest(requests, { userId, patientName, phone, travelType, since }) {
  const refuse = (code, message) => { throw fail(code, message); };
  if (!requests.length) refuse('request_not_found', 'no request was submitted');
  if (requests.length !== 1) refuse('request_ambiguous', 'more than one request belongs to this patient or carries this name');
  const [request] = requests;
  if (request.userId !== userId) refuse('request_wrong_account', 'the request with this name belongs to another account');
  if (request.serviceKey !== TRAVEL_TYPES[travelType].serviceKey) refuse('request_wrong_service', 'the request is not this travel type');
  if (request.patientName !== patientName) refuse('request_patient_name_mismatch', 'the patient name is not exactly this run\'s');
  if (!sameNumber(request.patientContact, phone)) refuse('request_contact_mismatch', 'the contact number is not the reserved test number');
  if (!(request.createdAt && new Date(request.createdAt).getTime() >= since.getTime())) refuse('request_not_created_now', 'the request was not created during this step');
  return request;
}

// Shows what to enter, waits for "done" (no time limit), then finds the request. One attempt: anything else ends the run.
async function handoff({
  prisma, webUrl, userId, patientName, phone, pdfPath, travelType, ask, log = console, now = () => new Date(), checkWorkers = () => {},
  waitMs = UPLOAD_WAIT_MS, pollMs = POLL_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (!Number.isInteger(userId)) throw fail('registration_not_verified', 'no account was verified for this run');
  if ((await requestsFor(prisma, { userId, patientName })).length) throw fail('request_already_exists', 'a request for this patient or name already exists');
  const reportSha256 = fileSha256(pdfPath);
  const since = now();
  for (const line of instructions({ patientName, phone, pdfPath, travelType, webUrl })) log.log(`[request] ${line}`);
  checkWorkers('before the manual request');
  const answer = ask && await ask('Type "done" here when the "Thank You" screen is shown: ');
  checkWorkers('after the manual request');
  if (String(answer || '').trim() !== 'done') throw fail('request_not_confirmed');
  const request = ownRequest(await requestsFor(prisma, { userId, patientName }), { userId, patientName, phone, travelType, since });
  await waitForReport(prisma, request.id, { waitMs, pollMs, now, sleep });
  log.log(`[request] found: ${request.referenceNumber}, made by this run's patient`);
  return { requestId: request.id, referenceNumber: request.referenceNumber, reportSha256 };
}

module.exports = { instructions, ownRequest, handoff, fileSha256 };
