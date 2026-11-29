// The approved Commercial E2E execution sequence (G2), as data. Pure: no I/O.
// kind:   check    read-only check by the harness (database / files)
//         browser  the harness drives the patient or Admin browser
//         deal     the safeguarded Deal creation step (dealStep.js)
//         stage    one of the four one-time runners, one pass
//         manual   the operator acts (Bitrix24, Razorpay, passkey sign-in)
// external: the step reaches a service outside this machine, so it needs its own explicit approval for the named target.
const TRAVEL_TYPES = Object.freeze({
  stretcher: Object.freeze({ chip: 'Stretcher', serviceKey: 'commercialair_stretcher', requiredService: '2848', dealFlag: 'BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED', rejectFirst: false }),
  wheelchair: Object.freeze({ chip: 'Wheelchair', serviceKey: 'commercialair_wheelchair', requiredService: '2850', dealFlag: 'BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED', rejectFirst: true }),
});

const step = (id, kind, title, extra = {}) => Object.freeze({ id, kind, title, external: false, ...extra });
const external = (id, kind, title, extra = {}) => step(id, kind, title, { ...extra, external: true });

// One quotation cycle: Operations upload the real PDF, then detect -> download -> scan -> content check -> the application publishes it AUTOMATICALLY.
// Nobody confirms or publishes by hand: the publish step runs the existing one-time automatic-publication runner for this Case only.
function quotationCycle(round) {
  const n = (id) => `${id}-${round}`;
  return [
    step(n('quotation-upload'), 'manual', round === 1
      ? 'Operations: on the SAME Deal, upload the quotation PDF made for this Case to "Quotation PDF - Application", set the amount and currency, move the Deal to Quoted; then download a copy of that file from the Deal'
      : 'Operations: on the SAME Deal, replace "Quotation PDF - Application" with the revised quotation PDF (amount and currency to match); then download a copy of that file from the Deal', { round }),
    external(n('detect'), 'stage', 'Detect the Quoted stage and the quotation', { stage: 'detect', round }),
    external(n('quotation-sync'), 'stage', 'Download the quotation PDF to the test bucket', { stage: 'sync', round }),
    step(n('verify-synced'), 'check', 'The stored file is byte-identical to your copy of the Deal\'s PDF, with a positive amount and a currency', { round }),
    external(n('quotation-scan'), 'stage', 'Malware scan the quotation', { stage: 'scan', round }),
    step(n('verify-content'), 'check', 'Clean, and the stored file is still your copy of the Deal\'s PDF', { round }),
    step(n('quotation-settle'), 'check', 'Wait until the scanned version has been unchanged long enough to be published', { round }),
    external(n('quotation-publish'), 'stage', 'Run the application\'s automatic publication once for this Case (no confirmation by anyone)', { stage: 'publish', round }),
    step(n('verify-published'), 'check', 'Exactly this version was published automatically, with its audit evidence and one notification', { round }),
    step(n('patient-sees'), 'browser', 'The patient sees the quotation and opens the PDF', { round }),
  ];
}

function buildSequence(travelType) {
  const type = TRAVEL_TYPES[travelType];
  if (!type) throw new Error(`unknown travel type ${travelType}`);
  const quotation = type.rejectFirst
    ? [
      ...quotationCycle(1),
      step('patient-reject-1', 'browser', 'The patient rejects the first quotation', { round: 1 }),
      step('verify-rejected-1', 'check', 'Version 1 is rejected; record it for the immutability check; no invoice', { round: 1 }),
      ...quotationCycle(2),
      step('patient-accept', 'browser', 'The patient accepts the replacement quotation', { round: 2 }),
      step('verify-versions', 'check', 'Version 1 is unchanged and still rejected; the accepted replacement is a new version', { round: 2 }),
    ]
    : [...quotationCycle(1), step('patient-accept', 'browser', 'The patient accepts the quotation', { round: 1 })];

  return Object.freeze([
    step('preflight', 'check', 'Backup, ClamAV, test bucket, Razorpay test mode, tunnel, no other worker'),
    external('submit', 'browser', 'You fill in and submit the Commercial request by hand, with the run\'s synthetic report only (S3 test bucket)'),
    step('verify-submitted', 'check', 'One request, Case, Deal link and pending creation event; no Lead; clean report'),
    external('create-deal', 'deal', 'Create the one Deal (pre-create lookup, then one crm.deal.add) and read it back'),
    step('verify-deal', 'check', `Deal linked, Category 0, Required Service ${type.requiredService}`),
    external('attach', 'stage', 'Attach the medical report to the Deal', { stage: 'attach' }),
    step('verify-attached', 'check', 'Exactly one attached share'),
    step('admin-sign-in', 'manual', 'In your browser: sign in to the harness Admin Portal with your passkey and open the Case'),
    ...quotation,
    step('verify-invoice', 'check', 'Exactly one invoice for the accepted quotation'),
    step('early-completion', 'manual', 'Admin Portal: try to complete the Case now (it must be refused)'),
    step('verify-not-completed', 'check', 'The Case is not completed'),
    // Payment failure first, then success (mandatory).
    external('pay-fail', 'browser', 'Pay in Razorpay Test Mode and make the payment FAIL', { outcome: 'failed' }),
    step('await-failed-webhook', 'check', 'The failure webhook has arrived through the tunnel and is stored', { outcome: 'failed' }),
    external('webhook-failed', 'stage', 'Apply the failure webhook', { stage: 'webhook', outcome: 'failed' }),
    step('verify-unpaid', 'check', 'The invoice is unpaid and the Case is not completed'),
    external('pay-success', 'browser', 'Pay again in Razorpay Test Mode, successfully', { outcome: 'captured' }),
    step('await-captured-webhook', 'check', 'The success webhook has arrived and is stored', { outcome: 'captured' }),
    external('webhook-captured', 'stage', 'Apply the success webhook', { stage: 'webhook', outcome: 'captured' }),
    step('verify-settled', 'check', 'Fully settled: one completed payment, one invoice, the Case not yet completed'),
    step('replay-webhook', 'check', 'Replay the captured webhook to the local API: nothing changes'),
    step('complete-case', 'manual', 'Admin Portal: complete the Case'),
    step('verify-completed', 'check', 'The Case is completed'),
    step('final-checks', 'check', 'No unrelated record changed; no event of this Case is left unfinished'),
  ]);
}

module.exports = { TRAVEL_TYPES, buildSequence };
