// Private Charter E2E and continuation driver.
// Executes and verifies the full Private Charter lifecycle against persistent fake Bitrix and fake Razorpay services,
// writes a step-by-step manifest after every transition, supports safe resume without duplicate Deals/invoices/payments,
// and NEVER automatically retries an ambiguous financial operation.
const fs = require('fs');
const path = require('path');
const { PRIVATE_CHARTER_KEY } = require('../../../src/common/constants/request.constants');
const { readRunBinding, privateCharterDealProblem, canonicalName } = require('../../../src/modules/bitrix/private-charter-identity');
const { resolveProfile } = require('../../../src/modules/bitrix/bitrix-profiles');
const { deterministicPdfBytes } = require('../fakes/fakeBitrix');
const { verifyFakeEndpointsReachable } = require('../fakes/fakeServiceBridge');
const { assertOrdinaryPatientName } = require('./identity');

const WORKFLOW_STEPS = Object.freeze([
  'submit',
  'upload',
  'scan',
  'bind-run',
  'approve',
  'verify-case',
  'create-deal',
  'verify-deal-readback',
  'attach-document',
  'quotation-sync',
  'auto-publish',
  'patient-accept',
  'invoice-create',
  'payment-order',
  'payment-webhook',
  'payment-process',
  'case-complete',
  'final-verify',
]);

const FINANCIAL_STEPS = new Set(['payment-order', 'payment-webhook', 'payment-process']);

class DriverError extends Error {
  constructor(step, code, message = code) {
    super(`step ${step}: ${message}`);
    this.name = 'DriverError';
    this.step = step;
    this.code = code;
  }
}

function manifestPath(runDir) {
  return path.join(runDir, 'manifest.json');
}

function writeManifest(runDir, manifest) {
  fs.mkdirSync(runDir, { recursive: true });
  const target = manifestPath(runDir);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmp, target);
}

function readManifest(runDir) {
  return JSON.parse(fs.readFileSync(manifestPath(runDir), 'utf8'));
}

function createInitialManifest({ runId, mode, patientName, fakes, target = {} }) {
  return {
    runId,
    mode,
    startedAt: new Date().toISOString(),
    patientName: patientName || null,
    target: { ...target },
    fakes: { ...fakes },
    steps: {},
    outcome: 'running',
  };
}

// Fail closed before any financial step runs if an earlier attempt left an ambiguous financial state.
async function assertNoAmbiguousFinancialState(prisma, manifest, stepId) {
  const prev = manifest.steps[stepId];
  if (prev && (prev.status === 'failed_after_start' || prev.status === 'ambiguous')) {
    throw new DriverError(
      stepId,
      'ambiguous_financial_operation',
      `Refusing to automatically retry "${stepId}" after status "${prev.status}". Inspect payment & gateway state manually.`,
    );
  }
  if (stepId === 'payment-order' && manifest.target.invoiceId) {
    const payments = await prisma.payment.findMany({
      where: { invoiceId: manifest.target.invoiceId, kind: 'payment' },
      orderBy: { id: 'asc' },
    });
    const unattachedPending = payments.find((p) => p.status === 'pending' && !p.razorpayOrderId);
    if (unattachedPending) {
      throw new DriverError(
        stepId,
        'ambiguous_pending_payment_exists',
        `Pending payment ${unattachedPending.id} has no Razorpay order ID; refusing automatic retry.`,
      );
    }
  }
}

async function runPrivateCharterWorkflow({
  runDir,
  manifest,
  prisma,
  env,
  apiUrl,
  fakeBitrix,
  fakeRazorpay,
  services,
  isolationCheck = () => ({ ok: true, problems: [] }),
  fetchImpl = (...args) => fetch(...args),
  log = console,
  now = () => new Date(),
  quotationAmount = '250000',
  quotationCurrency = 'INR',
  patientInput = {},
  adminId,
  pdfBytes = null,
  stopAfter = null,
}) {
  const profile = resolveProfile(env);
  if (!profile) throw new DriverError('preflight', 'profile_not_configured', 'BITRIX_DEAL_PROFILE must be configured');
  const quotedStageId = profile.name === 'actual' ? 'UC_R55CKV' : 'C38:PREPAYMENT_INVOIC';
  const wonStageId = profile.name === 'actual' ? 'WON' : 'C38:WON';

  const save = () => writeManifest(runDir, manifest);
  const recordStep = (id, entry) => {
    manifest.steps[id] = { ...entry, at: now().toISOString() };
    save();
  };

  const ensureFakesAlive = async (stepId) => {
    try {
      await verifyFakeEndpointsReachable({
        fakeBitrixOrigin: fakeBitrix.origin,
        fakeRazorpayOrigin: fakeRazorpay.origin,
        fetchImpl,
      });
    } catch (err) {
      throw new DriverError(stepId, err.code || 'fake_service_unavailable', err.message);
    }
    const iso = isolationCheck();
    if (!iso.ok) {
      throw new DriverError(stepId, 'isolation_lost', `Isolation check failed: ${(iso.problems || []).join(', ')}`);
    }
  };

  const handlers = {
    submit: async () => {
      const patientName = assertOrdinaryPatientName(patientInput.patientName || manifest.patientName);
      manifest.patientName = patientName;
      const req = await services.createReviewRequest(patientInput.userId, {
        serviceKey: PRIVATE_CHARTER_KEY,
        patientName,
        patientAge: patientInput.patientAge || 45,
        patientGender: patientInput.patientGender || 'male',
        travelType: patientInput.travelType || 'patient_transfer',
        origin: patientInput.origin || { name: 'Mumbai', countryCode: 'IN' },
        destination: patientInput.destination || { name: 'Delhi', countryCode: 'IN' },
        country: patientInput.country || 'IN',
        patientContact: patientInput.patientContact || '+917000000001',
        preferredDate: patientInput.preferredDate || new Date(now().getTime() + 14 * 86400000).toISOString().slice(0, 10),
        description: patientInput.description || 'Private Charter air ambulance transfer request.',
        criticalLevel: patientInput.criticalLevel || ['icu'],
        oxygenRequired: patientInput.oxygenRequired ?? false,
      }, { clientRequestId: patientInput.clientRequestId || `pc-${manifest.runId}` });
      if (canonicalName(req.patientName) !== canonicalName(patientName)) {
        throw new DriverError('submit', 'patient_name_not_preserved', `Expected "${patientName}", got "${req.patientName}"`);
      }
      manifest.target.userId = req.userId;
      manifest.target.requestId = req.id;
      manifest.target.requestReference = req.referenceNumber;
      return { requestId: req.id, requestReference: req.referenceNumber, patientName: req.patientName };
    },

    upload: async () => {
      const doc = await services.uploadRequestDocument({
        userId: manifest.target.userId,
        requestId: manifest.target.requestId,
        bytes: pdfBytes || deterministicPdfBytes(`medical-report-${manifest.runId}`),
        originalName: 'medical-report.pdf',
        clientUploadId: `doc-${manifest.runId}`,
      });
      manifest.target.documentId = doc.id;
      return { documentId: doc.id, sha256: doc.sha256 };
    },

    scan: async () => {
      const scanResult = await services.scanRequestDocuments({ requestId: manifest.target.requestId });
      if (scanResult && scanResult.scannerUnavailable) {
        throw new DriverError('scan', 'clamav_unavailable', 'ClamAV is unavailable; cannot mark document clean');
      }
      const doc = await prisma.requestDocument.findUnique({ where: { id: manifest.target.documentId } });
      if (!doc || doc.scanStatus !== 'clean') {
        throw new DriverError('scan', 'scan_not_clean', `Expected clean scan, got "${doc ? doc.scanStatus : 'missing'}"`);
      }
      return { documentId: doc.id, scanStatus: doc.scanStatus };
    },

    'bind-run': async () => {
      const req = await prisma.serviceRequest.findUnique({ where: { id: manifest.target.requestId } });
      const existing = await readRunBinding(prisma, req, env);
      if (existing.status === 'bound') {
        manifest.target.boundRunId = existing.runId;
        return { reused: true, runId: existing.runId };
      }
      if (existing.status === 'invalid') {
        throw new DriverError('bind-run', existing.code, `Existing run binding invalid: ${existing.code}`);
      }
      const res = await services.bindRunId({
        requestId: manifest.target.requestId,
        ownerId: req.userId,
        runId: manifest.runId,
        env,
        prisma,
      });
      if (!res || !res.ok) throw new DriverError('bind-run', (res && res.code) || 'bind_failed', 'Run ID binding failed');
      manifest.target.boundRunId = manifest.runId;
      return { reused: false, runId: manifest.runId };
    },

    approve: async () => {
      const existingReq = await prisma.serviceRequest.findUnique({ where: { id: manifest.target.requestId } });
      if (!existingReq) throw new DriverError('approve', 'request_not_found', 'ServiceRequest not found');
      if (existingReq.reviewStatus !== 'approved') {
        const res = await services.autoApprove({ requestId: manifest.target.requestId });
        if (!res || res.outcome !== 'approved') {
          const reason = (res && (res.code || (res.reasons ? res.reasons.join(',') : '') || res.reason || res.outcome)) || 'auto_approve_declined';
          throw new DriverError('approve', 'auto_approve_not_approved', `Auto-approval did not approve request: ${reason}`);
        }
      }
      const caseRecord = await prisma.case.findUnique({ where: { serviceRequestId: manifest.target.requestId } });
      if (!caseRecord) throw new DriverError('approve', 'case_missing', 'Approved request has no Case');
      manifest.target.caseId = caseRecord.id;
      manifest.target.caseReference = caseRecord.referenceNumber;
      return { approved: true, automatic: true, caseId: caseRecord.id, caseReference: caseRecord.referenceNumber };
    },

    'verify-case': async () => {
      const req = await prisma.serviceRequest.findUnique({ where: { id: manifest.target.requestId } });
      if (!req || req.serviceKey !== PRIVATE_CHARTER_KEY) {
        throw new DriverError('verify-case', 'not_private_charter', 'Request must be privatecharter');
      }
      if (req.reviewStatus !== 'approved') {
        throw new DriverError('verify-case', 'request_not_approved', `Request reviewStatus is ${req.reviewStatus}`);
      }
      const binding = await readRunBinding(prisma, req, env);
      if (binding.status !== 'bound') {
        throw new DriverError('verify-case', binding.code || 'run_binding_missing', 'Valid Run ID binding is required');
      }
      const caseRecord = await prisma.case.findUnique({
        where: { serviceRequestId: req.id },
        include: { bitrixDealLink: true },
      });
      if (!caseRecord) throw new DriverError('verify-case', 'case_missing', 'Approved request has no Case');
      if (!caseRecord.bitrixDealLink) throw new DriverError('verify-case', 'deal_link_missing', 'Case has no BitrixDealLink');
      if (manifest.patientName && canonicalName(req.patientName) !== canonicalName(manifest.patientName)) {
        throw new DriverError('verify-case', 'patient_name_mismatch', 'Patient name altered');
      }
      manifest.patientName = req.patientName;
      manifest.target.userId = req.userId;
      manifest.target.requestId = req.id;
      manifest.target.requestReference = req.referenceNumber;
      manifest.target.caseId = caseRecord.id;
      manifest.target.caseReference = caseRecord.referenceNumber;
      manifest.target.boundRunId = binding.runId;
      return {
        caseId: caseRecord.id,
        caseReference: caseRecord.referenceNumber,
        boundRunId: binding.runId,
        patientName: req.patientName,
      };
    },

    'create-deal': async () => {
      await ensureFakesAlive('create-deal');
      const linkBefore = await prisma.bitrixDealLink.findUnique({ where: { caseId: manifest.target.caseId } });
      if (linkBefore && linkBefore.bitrixDealId) {
        manifest.target.dealId = String(linkBefore.bitrixDealId);
        return { dealId: manifest.target.dealId, reused: true };
      }
      const pass = await services.runDealWorker({
        prisma,
        env,
        scope: { caseIds: [manifest.target.caseId] },
        log,
      });
      const linkAfter = await prisma.bitrixDealLink.findUnique({ where: { caseId: manifest.target.caseId } });
      if (!linkAfter || !linkAfter.bitrixDealId) {
        throw new DriverError('create-deal', 'deal_not_created', `Deal worker did not link Deal (claimed=${pass.claimed})`);
      }
      manifest.target.dealId = String(linkAfter.bitrixDealId);
      return { dealId: manifest.target.dealId, reused: false, syncStatus: linkAfter.syncStatus };
    },

    'verify-deal-readback': async () => {
      await ensureFakesAlive('verify-deal-readback');
      const dealId = manifest.target.dealId;
      const caseRecord = await prisma.case.findUnique({
        where: { id: manifest.target.caseId },
        include: { serviceRequest: true },
      });
      const readBack = fakeBitrix.store.readBackDeal(dealId);
      if (!readBack || !readBack.deal) {
        throw new DriverError('verify-deal-readback', 'deal_missing_in_fake_bitrix', `Deal ${dealId} missing in fake Bitrix`);
      }
      const run = await readRunBinding(prisma, caseRecord.serviceRequest, env);
      const problem = privateCharterDealProblem({
        profile,
        caseRecord,
        dealId,
        deal: readBack.deal,
        run,
      });
      if (problem) {
        throw new DriverError('verify-deal-readback', `identity_${problem}`, `Read-back identity mismatch: ${problem}`);
      }
      return {
        dealId,
        caseReference: caseRecord.referenceNumber,
        patientName: caseRecord.serviceRequest.patientName,
        originatorId: readBack.deal.ORIGINATOR_ID,
      };
    },

    'attach-document': async () => {
      await ensureFakesAlive('attach-document');
      const docs = await prisma.requestDocument.findMany({
        where: { serviceRequestId: manifest.target.requestId, supersededAt: null, scanStatus: 'clean', reviewStatus: 'approved' },
        orderBy: { id: 'asc' },
      });
      if (!docs.length) return { skipped: true, reason: 'no_clean_approved_document' };
      const doc = docs[0];
      const existing = await prisma.bitrixDealDocument.findFirst({
        where: { dealLink: { caseId: manifest.target.caseId }, requestDocumentId: doc.id, status: { not: 'revoked' } },
      });
      let share = existing;
      if (!share) {
        const authRes = await services.authorizeShare({
          requestId: manifest.target.requestId,
          documentId: doc.id,
          adminId,
        });
        share = authRes.share;
      }
      if (share.status !== 'attached') {
        await services.runDocumentWorker({
          prisma,
          env,
          scope: { caseIds: [manifest.target.caseId] },
          log,
        });
      }
      const updatedShare = await prisma.bitrixDealDocument.findUnique({ where: { id: share.id } });
      if (!updatedShare || updatedShare.status !== 'attached' || !updatedShare.bitrixFileId) {
        throw new DriverError('attach-document', 'document_not_attached', `Share status: ${updatedShare ? updatedShare.status : 'missing'}`);
      }
      const readBack = fakeBitrix.store.readBackDeal(manifest.target.dealId);
      if (!readBack || !readBack.documentFileIds.includes(String(updatedShare.bitrixFileId))) {
        throw new DriverError('attach-document', 'file_missing_on_fake_deal', 'Attached file missing on fake Bitrix Deal');
      }
      manifest.target.shareId = updatedShare.id;
      manifest.target.attachedBitrixFileId = updatedShare.bitrixFileId;
      return { shareId: updatedShare.id, bitrixFileId: updatedShare.bitrixFileId };
    },

    'quotation-sync': async () => {
      await ensureFakesAlive('quotation-sync');
      const existingQ = await prisma.caseQuotation.findFirst({
        where: { caseId: manifest.target.caseId },
        orderBy: { versionNumber: 'desc' },
      });
      if (!existingQ) {
        const quotePdf = deterministicPdfBytes(`quotation-${manifest.target.caseReference}-v1`);
        fakeBitrix.store.setQuotation(manifest.target.dealId, {
          profile: profile.name,
          pdfBytes: quotePdf,
          fileName: `${manifest.target.caseReference}-quotation-v1.pdf`,
          amount: quotationAmount,
          currency: quotationCurrency,
          stageId: quotedStageId,
        });
        const whRes = await fakeBitrix.store.deliverWebhook({
          targetUrl: `${apiUrl}/integrations/bitrix/deal-stage`,
          dealId: manifest.target.dealId,
          applicationToken: env.BITRIX_INBOUND_APPLICATION_TOKEN,
          fetchImpl,
        });
        if (whRes.status !== 200) {
          throw new DriverError('quotation-sync', 'bitrix_webhook_rejected', `Bitrix inbound returned ${whRes.status}`);
        }
        await services.runInboxWorker({ prisma, env, log, scope: { dealIds: [manifest.target.dealId] } });
        await services.runQuotationSync({ prisma, env, log, scope: { caseIds: [manifest.target.caseId] } });
      }
      const q = await prisma.caseQuotation.findFirst({
        where: { caseId: manifest.target.caseId },
        orderBy: { versionNumber: 'desc' },
      });
      if (!q) throw new DriverError('quotation-sync', 'quotation_not_synced', 'No CaseQuotation created');
      if (q.scanStatus !== 'clean') {
        const scan = await services.scanQuotation({ caseIds: [manifest.target.caseId], quotationIds: [q.id], env, prisma });
        if (scan && scan.scannerUnavailable) {
          throw new DriverError('quotation-sync', 'clamav_unavailable', 'ClamAV is unavailable for quotation scan');
        }
      }
      const fresh = await prisma.caseQuotation.findUnique({ where: { id: q.id } });
      if (!fresh || fresh.scanStatus !== 'clean') {
        throw new DriverError('quotation-sync', 'quotation_scan_not_clean', `Quotation scanStatus is ${fresh ? fresh.scanStatus : 'missing'}`);
      }
      manifest.target.quotationId = fresh.id;
      manifest.target.quotationVersion = fresh.versionNumber;
      return { quotationId: fresh.id, versionNumber: fresh.versionNumber, amount: String(fresh.amount), currency: fresh.currency };
    },

    'auto-publish': async () => {
      await ensureFakesAlive('auto-publish');
      let q = await prisma.caseQuotation.findUnique({ where: { id: manifest.target.quotationId } });
      if (!q) throw new DriverError('auto-publish', 'quotation_missing', 'Quotation not found');
      if (q.status === 'draft' || q.status === 'confirmed') {
        const autoRes = await services.autoPublishQuotation({
          caseId: manifest.target.caseId,
          quotationId: q.id,
          scannedAt: q.scannedAt,
        });
        q = await prisma.caseQuotation.findUnique({ where: { id: q.id } });
        if (!q || (q.status !== 'published' && q.status !== 'accepted')) {
          const resultReason = autoRes && Array.isArray(autoRes.results) ? autoRes.results.map((r) => r.code || r.reason || r.outcome).filter(Boolean).join(',') : '';
          const reason = (autoRes && (autoRes.code || (autoRes.reasons ? autoRes.reasons.join(',') : autoRes.skipped || autoRes.outcome) || resultReason)) || 'auto_publish_declined';
          throw new DriverError('auto-publish', 'auto_publish_failed', `Expected auto-published quotation, got ${q ? q.status : 'missing'} (${reason})`);
        }
      }
      if (q.status === 'published' && q.liveSlot !== 1) {
        throw new DriverError('auto-publish', 'quotation_not_live', `Expected liveSlot 1, got ${q.liveSlot}`);
      }
      return { quotationId: q.id, status: q.status, liveSlot: q.liveSlot, automatic: true };
    },

    'patient-accept': async () => {
      let q = await prisma.caseQuotation.findUnique({ where: { id: manifest.target.quotationId } });
      if (q && q.status === 'published' && typeof services.viewQuotation === 'function') {
        const viewed = await services.viewQuotation({
          userId: manifest.target.userId,
          requestId: manifest.target.requestId,
        });
        if (!viewed || (viewed.quotation ? viewed.quotation.id !== q.id : viewed.id !== q.id)) {
          throw new DriverError('patient-accept', 'active_quotation_mismatch', 'Patient active quotation view did not match published quotation');
        }
      }
      if (q.status !== 'accepted') {
        await services.acceptQuotation({
          userId: manifest.target.userId,
          quotationId: q.id,
        });
      }
      const fresh = await prisma.caseQuotation.findUnique({ where: { id: q.id } });
      if (!fresh || fresh.status !== 'accepted') {
        throw new DriverError('patient-accept', 'acceptance_failed', `Expected accepted quotation, got ${fresh ? fresh.status : 'missing'}`);
      }
      return { quotationId: fresh.id, status: fresh.status, decidedByUserId: fresh.decidedByUserId };
    },

    'invoice-create': async () => {
      const ensured = await services.ensureInvoiceForPatient({
        userId: manifest.target.userId,
        quotationId: manifest.target.quotationId,
      });
      if (!ensured || !ensured.invoice) {
        throw new DriverError('invoice-create', 'invoice_missing', 'Failed to ensure invoice');
      }
      manifest.target.invoiceId = ensured.invoice.id;
      manifest.target.invoiceNumber = ensured.invoice.invoiceNumber;
      return {
        invoiceId: ensured.invoice.id,
        invoiceNumber: ensured.invoice.invoiceNumber,
        amount: ensured.invoice.amount,
        currency: ensured.invoice.currency,
        created: ensured.created,
      };
    },

    'payment-order': async () => {
      await ensureFakesAlive('payment-order');
      await assertNoAmbiguousFinancialState(prisma, manifest, 'payment-order');

      const existingOrders = await prisma.payment.findMany({
        where: { invoiceId: manifest.target.invoiceId, kind: 'payment' },
        orderBy: { id: 'asc' },
      });
      const reusable = existingOrders.find((p) => p.razorpayOrderId && ['pending', 'completed'].includes(p.status));
      if (reusable) {
        manifest.target.paymentId = reusable.id;
        manifest.target.razorpayOrderId = reusable.razorpayOrderId;
        return { paymentId: reusable.id, razorpayOrderId: reusable.razorpayOrderId, reused: true };
      }

      const out = await services.createPaymentOrder({
        userId: manifest.target.userId,
        invoiceId: String(manifest.target.invoiceId),
        idempotencyKey: `pc-e2e-order-${manifest.runId}`,
        body: { mode: 'full' },
        env,
        db: prisma,
      });
      if (!out || out.outcome === 'uncertain') {
        throw new DriverError('payment-order', 'ambiguous_financial_operation', 'Payment order outcome uncertain; never automatically retried');
      }
      manifest.target.paymentId = out.payload.paymentId;
      manifest.target.razorpayOrderId = out.payload.razorpay.orderId;
      return {
        paymentId: out.payload.paymentId,
        razorpayOrderId: out.payload.razorpay.orderId,
        amount: out.payload.amount,
        currency: out.payload.currency,
        reused: false,
      };
    },

    'payment-webhook': async () => {
      await ensureFakesAlive('payment-webhook');
      await assertNoAmbiguousFinancialState(prisma, manifest, 'payment-webhook');

      const orderId = manifest.target.razorpayOrderId;
      const existingOrder = fakeRazorpay.store.getState().orders[orderId];
      if (!existingOrder) {
        throw new DriverError('payment-webhook', 'order_missing_in_fake_razorpay', `Order ${orderId} not found in fake Razorpay`);
      }
      let paymentId = manifest.target.razorpayPaymentId;
      if (!paymentId) {
        const captured = fakeRazorpay.store.captureTestPayment(orderId);
        paymentId = captured.payment.id;
        manifest.target.razorpayPaymentId = paymentId;
      }
      const delivery = await fakeRazorpay.store.deliverWebhook({
        targetUrl: `${apiUrl}/integrations/razorpay/webhook`,
        event: 'payment.captured',
        orderId,
        paymentId,
        fetchImpl,
      });
      if (delivery.status !== 200) {
        throw new DriverError('payment-webhook', 'webhook_delivery_failed', `Razorpay webhook receiver returned ${delivery.status}`);
      }
      manifest.target.razorpayDeliveryId = delivery.deliveryId;
      manifest.target.razorpayWebhookEventId = delivery.eventId;
      return {
        deliveryId: delivery.deliveryId,
        eventId: delivery.eventId,
        razorpayPaymentId: paymentId,
        httpStatus: delivery.status,
      };
    },

    'payment-process': async () => {
      await assertNoAmbiguousFinancialState(prisma, manifest, 'payment-process');
      const payment = await prisma.payment.findUnique({ where: { id: manifest.target.paymentId } });
      if (!payment || payment.status !== 'completed') {
        await services.runRazorpayWebhookWorker({ db: prisma, env, logger: log, scope: { orderIds: [manifest.target.razorpayOrderId] } });
      }
      const fresh = await prisma.payment.findUnique({ where: { id: manifest.target.paymentId } });
      if (!fresh || fresh.status !== 'completed' || fresh.externalReference !== manifest.target.razorpayPaymentId) {
        throw new DriverError(
          'payment-process',
          'payment_not_completed',
          `Expected completed payment ${manifest.target.razorpayPaymentId}, got status=${fresh ? fresh.status : 'missing'}`,
        );
      }
      return {
        paymentId: fresh.id,
        status: fresh.status,
        externalReference: fresh.externalReference,
        amount: String(fresh.amount),
      };
    },

    'case-complete': async () => {
      await ensureFakesAlive('case-complete');
      const caseBefore = await prisma.case.findUnique({ where: { id: manifest.target.caseId } });
      if (caseBefore.status !== 'completed') {
        fakeBitrix.store.updateDealStage(manifest.target.dealId, wonStageId);
        const whRes = await fakeBitrix.store.deliverWebhook({
          targetUrl: `${apiUrl}/integrations/bitrix/deal-stage`,
          dealId: manifest.target.dealId,
          applicationToken: env.BITRIX_INBOUND_APPLICATION_TOKEN,
          fetchImpl,
        });
        if (whRes.status !== 200) {
          throw new DriverError('case-complete', 'bitrix_won_webhook_rejected', `Bitrix inbound returned ${whRes.status}`);
        }
        await services.runInboxWorker({ prisma, env, log, scope: { dealIds: [manifest.target.dealId] } });
      }
      const caseAfter = await prisma.case.findUnique({ where: { id: manifest.target.caseId } });
      const reqAfter = await prisma.serviceRequest.findUnique({ where: { id: manifest.target.requestId } });
      if (!caseAfter || caseAfter.status !== 'completed') {
        throw new DriverError('case-complete', 'case_not_completed', `Case status is ${caseAfter ? caseAfter.status : 'missing'}`);
      }
      if (!reqAfter || reqAfter.status !== 'completed') {
        throw new DriverError('case-complete', 'request_not_completed', `Request status is ${reqAfter ? reqAfter.status : 'missing'}`);
      }
      return { caseId: caseAfter.id, status: caseAfter.status, charterStage: caseAfter.charterStage };
    },

    'final-verify': async () => {
      await ensureFakesAlive('final-verify');
      const req = await prisma.serviceRequest.findUnique({ where: { id: manifest.target.requestId } });
      const caseRecord = await prisma.case.findUnique({ where: { id: manifest.target.caseId }, include: { bitrixDealLink: true } });
      const quotations = await prisma.caseQuotation.findMany({ where: { caseId: manifest.target.caseId } });
      const invoices = await prisma.invoice.findMany({ where: { caseId: manifest.target.caseId } });
      const payments = await prisma.payment.findMany({ where: { caseId: manifest.target.caseId, kind: 'payment' } });
      const dealOutbox = await prisma.integrationOutbox.findMany({ where: { caseId: manifest.target.caseId, eventType: 'bitrix.deal.create' } });
      const bitrixState = fakeBitrix.store.getState();
      const razorpayState = fakeRazorpay.store.getState();

      const checks = [
        { name: 'ordinary_patient_name_preserved', ok: Boolean(req && manifest.patientName && canonicalName(req.patientName) === canonicalName(manifest.patientName) && !/^(ZZ-SYNTHETIC|E2E-TEST)/i.test(req.patientName)) },
        { name: 'single_case_created', ok: Boolean(caseRecord && caseRecord.status === 'completed') },
        { name: 'single_bitrix_deal_created', ok: dealOutbox.length === 1 && Object.keys(bitrixState.deals).includes(String(manifest.target.dealId)) },
        { name: 'single_quotation_accepted', ok: quotations.filter((q) => q.status === 'accepted').length === 1 },
        { name: 'single_invoice_created', ok: invoices.length === 1 && invoices[0].id === manifest.target.invoiceId },
        { name: 'single_payment_completed', ok: payments.length === 1 && payments[0].status === 'completed' && Object.keys(razorpayState.orders).includes(manifest.target.razorpayOrderId) },
        { name: 'isolation_held', ok: isolationCheck().ok },
      ];
      const failed = checks.filter((c) => !c.ok);
      if (failed.length) {
        throw new DriverError('final-verify', 'verification_failed', `Failed checks: ${failed.map((f) => f.name).join(', ')}`);
      }
      return { checks };
    },
  };

  save();
  try {
    for (const stepId of WORKFLOW_STEPS) {
      const prev = manifest.steps[stepId];
      if (prev && (prev.status === 'done' || prev.status === 'reused')) continue;
      if (FINANCIAL_STEPS.has(stepId)) {
        await assertNoAmbiguousFinancialState(prisma, manifest, stepId);
      }
      recordStep(stepId, { status: 'started' });
      try {
        const data = await handlers[stepId]();
        recordStep(stepId, { status: 'done', ...(data && { data }) });
        if (stopAfter && stepId === stopAfter) {
          return manifest;
        }
      } catch (err) {
        const code = err && (err.code || err.publicCode || err.name) || 'error';
        recordStep(stepId, { status: 'failed_after_start', code, message: String(err.message || code) });
        manifest.outcome = code.startsWith('ambiguous') ? 'stopped_ambiguous' : 'failed';
        save();
        throw err;
      }
    }
    manifest.outcome = 'passed';
    manifest.completedAt = now().toISOString();
    save();
    return manifest;
  } catch (err) {
    if (manifest.outcome === 'running') {
      manifest.outcome = 'failed';
      save();
    }
    throw err;
  }
}

async function prepareContinuationManifest({ runId, runDir, requestId, prisma, env, fakes }) {
  const req = await prisma.serviceRequest.findUnique({ where: { id: Number(requestId) } });
  if (!req) throw new DriverError('continue', 'request_not_found', `Request ${requestId} not found`);
  if (req.serviceKey !== PRIVATE_CHARTER_KEY) throw new DriverError('continue', 'not_private_charter', 'Request is not Private Charter');
  if (req.reviewStatus !== 'approved') throw new DriverError('continue', 'request_not_approved', `Request is ${req.reviewStatus}`);
  const binding = await readRunBinding(prisma, req, env);
  if (binding.status !== 'bound') throw new DriverError('continue', binding.code || 'run_binding_missing', 'Request lacks a valid Run ID binding');
  const caseRecord = await prisma.case.findUnique({ where: { serviceRequestId: req.id }, include: { bitrixDealLink: true } });
  if (!caseRecord || !caseRecord.bitrixDealLink) throw new DriverError('continue', 'case_or_link_missing', 'Approved request lacks Case or Deal link');

  const manifest = createInitialManifest({
    runId,
    mode: 'private-charter-continuation',
    patientName: req.patientName,
    fakes,
    target: {
      userId: req.userId,
      requestId: req.id,
      requestReference: req.referenceNumber,
      boundRunId: binding.runId,
      caseId: caseRecord.id,
      caseReference: caseRecord.referenceNumber,
      ...(caseRecord.bitrixDealLink.bitrixDealId && { dealId: String(caseRecord.bitrixDealLink.bitrixDealId) }),
    },
  });
  const reusedAt = new Date().toISOString();
  for (const preStep of ['submit', 'upload', 'scan', 'bind-run', 'approve']) {
    manifest.steps[preStep] = { status: 'reused', at: reusedAt, data: { reusedFromRequestId: req.id, boundRunId: binding.runId } };
  }
  writeManifest(runDir, manifest);
  return manifest;
}

module.exports = {
  WORKFLOW_STEPS,
  FINANCIAL_STEPS,
  DriverError,
  manifestPath,
  writeManifest,
  readManifest,
  createInitialManifest,
  assertNoAmbiguousFinancialState,
  prepareContinuationManifest,
  runPrivateCharterWorkflow,
};
