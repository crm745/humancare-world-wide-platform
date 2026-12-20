import { http } from '@/services/http';
import { fileNameFromDisposition, safeFileName } from '../requests/documentActions.mjs';

/**
 * GET /admin/cases. The API returns every Case (patient-request Cases and corporate Cases) as { cases }.
 * It accepts only `status` (submitted | scheduled | in_progress | completed | cancelled); it has no
 * search, paging or request reference, so the page searches and pages the list itself.
 */
export async function listCases({ status, signal } = {}) {
  const params = {};
  if (status) params.status = status;
  const { data } = await http.get('/admin/cases', { params, signal });
  return Array.isArray(data.cases) ? data.cases : [];
}

/** PATCH /admin/cases/:id/stage. The server decides whether it is allowed. No note is sent: stage notes are shown to the patient. */
export async function changeCaseStage(id, stage) {
  const { data } = await http.patch(`/admin/cases/${encodeURIComponent(id)}/stage`, { stage });
  return data.case;
}

/**
 * GET /admin/cases/:id/documents/:docId/file as a Blob: Commercial Stretcher / Wheelchair Cases only. The server decides whether the file may be opened.
 */
export async function downloadCaseDocument(caseId, doc) {
  const res = await http.get(`/admin/cases/${encodeURIComponent(caseId)}/documents/${encodeURIComponent(doc.id)}/file`, { responseType: 'blob', timeout: 120000 });
  const filename = fileNameFromDisposition(res.headers?.['content-disposition']) ?? safeFileName(doc.name);
  return { blob: res.data, filename };
}

/** GET /admin/cases/:id (the numeric id or the CASE-... reference). Resolves with the Case. 404 when unknown. */
export async function getCase(id, { signal } = {}) {
  const { data } = await http.get(`/admin/cases/${encodeURIComponent(id)}`, { signal });
  return data.case;
}

/**
 * GET /admin/requests/:id/shares: every Bitrix Deal document share of the request's Case (Human Mortal Remains: asked by the request id the Case supplies).
 * Resolves the list. The records carry ids, status and counters only: never a path, checksum or token.
 */
export async function listRequestShares(requestId, { signal } = {}) {
  const { data } = await http.get(`/admin/requests/${encodeURIComponent(requestId)}/shares`, { signal });
  return Array.isArray(data.shares) ? data.shares : [];
}

/** GET /admin/requests/:id/shares for a Home Healthcare request: { shares, homecare: { sharing, notShared } }. Ids, codes and times only. */
export async function getHomecareShareStatus(requestId, { signal } = {}) {
  const { data } = await http.get(`/admin/requests/${encodeURIComponent(requestId)}/shares`, { signal });
  return { shares: Array.isArray(data.shares) ? data.shares : [], homecare: data.homecare ?? null };
}

/** GET /admin/requests/:id/shares for a Ground Ambulance request: { shares, ground: { sharing, notShared } }. Ids, codes and times only. */
export async function getGroundShareStatus(requestId, { signal } = {}) {
  const { data } = await http.get(`/admin/requests/${encodeURIComponent(requestId)}/shares`, { signal });
  return { shares: Array.isArray(data.shares) ? data.shares : [], ground: data.ground ?? null };
}

/** POST /admin/cases/:id/medical-review-clear: Teleconsultation only. */
export async function clearTeleMedicalReview(id) {
  const { data } = await http.post(`/admin/cases/${encodeURIComponent(id)}/medical-review-clear`);
  return data;
}
