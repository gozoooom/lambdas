/**
 * Diagnostic ("symptom") requests: findings + the diagnostic-fee credit (Round 3, Dec 24 2026, DEV).
 *
 *   list/detail   `symptom`, `needsDiagnosis`, `safetyFlags`, `quoteCount`, `expiresAt` so the UI can title
 *                 "Rough idle · 2019 Honda Civic", tag "Needs diagnosis", show a safety icon and
 *                 "2 quotes · expires in 18 h".
 *   send-quote    optional `diagnosticFeeCredit` (0 .. the quote total): credited on the bill if the customer
 *                 approves a repair (request-change -> approve-change) on the SAME visit (same job).
 *   findings      POST /MechanicJobs {action:"findings-upload-url", jobId, contentType} -> 10-min presigned PUT
 *                 into the private onboarding bucket under findings/<mechanicUserId>/<jobId>/;
 *                 {action:"record-findings", jobId, notes, codes[], photoKeys[]} saves them on the job + the
 *                 request (customer sees notes, codes and 1-hour photo links) and writes ONE "Diagnosis"
 *                 service record to the car's history through the existing completion writer (deterministic
 *                 id per job: a repeat replaces the same record, never adds one) - even if the repair is declined.
 */
import { randomUUID } from "node:crypto";

const iso = (t) => new Date(t).toISOString();
const cents = (x) => Math.round(x * 100) / 100;
const TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/heic": "heic", "image/webp": "webp" };
export const CODE = /^[A-Z0-9-]{2,10}$/;

/** Does a request need a diagnosis (title it by symptom, tag "Needs diagnosis")? */
export function needsDiagnosis(row, quoteMatchService = "diagnostics") {
  if (row?.mode !== "quote") return false;
  const d = row.draft || {};
  return d.mode === "guided" || !!d.symptom || (d.serviceTypes || []).some((k) => k === "other" || k === quoteMatchService || k === "diagnostics");
}

/** Validate an offered credit against the quote total. {credit} or {error}. */
export function cleanCredit(v, total) {
  if (v === undefined || v === null) return { credit: 0 };
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return { error: "diagnosticFeeCredit: a number >= 0" };
  if (v > total) return { error: "diagnosticFeeCredit cannot exceed the quote total" };
  return { credit: cents(v) };
}

/** Pricing after an approved repair: adds ONE credit line (kind "credit", negative) if the accepted quote offered one. */
export function withDiagnosticCredit(pricing, credit) {
  if (!pricing || !(credit > 0) || pricing.diagnosticCreditApplied) return pricing;
  const vline = (pricing.lines || []).find((l) => l.kind === "voucher");
  const base = (pricing.lines || []).filter((l) => l.kind !== "voucher");
  const amount = Math.min(credit, pricing.subtotal);
  const subtotal = cents(pricing.subtotal - amount);
  return { ...pricing, lines: [...base, { label: "Diagnostic fee credit", kind: "credit", amount: -amount }, ...(vline ? [vline] : [])],
    subtotal, total: cents(Math.max(0, subtotal + (vline ? vline.amount : 0))), diagnosticCreditApplied: amount };
}

/** Clean record-findings input. {findings} or {errors}. */
export function cleanFindings(b, prefix) {
  const errors = [];
  const notes = typeof b.notes === "string" ? b.notes.trim().slice(0, 2000) : "";
  if (!notes) errors.push("notes required");
  const codes = (Array.isArray(b.codes) ? b.codes : typeof b.codes === "string" ? b.codes.split(/[\s,]+/) : [])
    .map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  if (codes.length > 20) errors.push("codes: at most 20");
  if (codes.some((c) => !CODE.test(c))) errors.push("codes: like P0301");
  const photoKeys = Array.isArray(b.photoKeys) ? b.photoKeys.map(String) : [];
  if (photoKeys.length > 10) errors.push("photoKeys: at most 10");
  if (photoKeys.some((k) => !k.startsWith(prefix) || k.includes(".."))) errors.push("photoKeys: use keys from findings-upload-url for this job");
  return errors.length ? { errors } : { findings: { notes, codes: [...new Set(codes)].slice(0, 20), photoKeys: [...new Set(photoKeys)] } };
}

/**
 * deps: ddb, T, cmd {GetCommand, UpdateCommand}, presignPut(key, contentType), presignGet(key), headObject(key),
 * writeRecord(row, job, now, opts), notifyCustomer(id, kind, data)
 */
export function makeFindings(deps) {
  const { ddb, T, cmd } = deps;
  const { GetCommand, UpdateCommand } = cmd;
  const getJob = async (id) => (id ? (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId: String(id).slice(0, 80) } }))).Item || null : null);
  const prefixFor = (mechanicUserId, jobId) => `findings/${mechanicUserId}/${jobId}/`;
  const OPEN = new Set(["arrived", "in_progress", "completed"]);

  async function uploadUrl(mechanicUserId, b) {
    const job = await getJob(b.jobId);
    if (!job || job.mechanicUserId !== mechanicUserId || job.kind !== "service") return { http: 404, error: "not_found" };
    if (!["booked", "en_route", ...OPEN].includes(job.status)) return { http: 409, error: "job_closed" };
    const ext = TYPES[b.contentType];
    if (!ext) return { http: 400, error: `contentType: ${Object.keys(TYPES).join(" | ")}` };
    const fileKey = `${prefixFor(mechanicUserId, job.jobId)}${randomUUID()}.${ext}`;
    return { http: 200, uploadUrl: await deps.presignPut(fileKey, b.contentType), fileKey, method: "PUT", headers: { "Content-Type": b.contentType }, maxMb: 15, expiresInSeconds: 600 };
  }

  async function record(mechanicUserId, b, now) {
    const job = await getJob(b.jobId);
    if (!job || job.mechanicUserId !== mechanicUserId || job.kind !== "service") return { http: 404, error: "not_found" };
    if (!OPEN.has(job.status)) return { http: 409, error: "job_not_in_progress", status: job.status };
    const c = cleanFindings(b, prefixFor(mechanicUserId, job.jobId));
    if (c.errors) return { http: 400, error: "invalid_findings", details: c.errors };
    for (const k of c.findings.photoKeys) {
      if (!(await deps.headObject(k).catch(() => false))) return { http: 400, error: "photo_not_uploaded", fileKey: k };
    }
    const row = (await ddb.send(new GetCommand({ TableName: T.request, Key: { requestId: job.requestId } }))).Item;
    if (!row) return { http: 404, error: "not_found" };
    const findings = { ...c.findings, version: (job.findings?.version || 0) + 1, at: iso(now) };
    await ddb.send(new UpdateCommand({ TableName: T.job, Key: { jobId: job.jobId }, UpdateExpression: "SET findings = :f, updatedAt = :now",
      ConditionExpression: "mechanicUserId = :me", ExpressionAttributeValues: { ":f": findings, ":now": iso(now), ":me": mechanicUserId } }));
    // The car's history: one "Diagnosis" record per job (replaced on a repeat), only for the customer's own car.
    const rec = await deps.writeRecord(row, job, now, { kind: "diagnosis", findings });
    await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId: row.requestId },
      UpdateExpression: "SET findings = :f, updatedAt = :now, #tl = list_append(if_not_exists(#tl, :e), :tl)" + (rec ? ", diagnosisRecord = :r" : ""),
      ExpressionAttributeNames: { "#tl": "timeline" },
      ExpressionAttributeValues: { ":f": findings, ":now": iso(now), ":e": [], ":tl": [{ kind: "findings_recorded", at: iso(now), version: findings.version }], ...(rec ? { ":r": rec } : {}) } }));
    await deps.notifyCustomer(row.customerUserId, "findings", { requestId: row.requestId }).catch(() => {});
    return { http: 200, jobId: job.jobId, findings, record: rec };
  }

  /** Customer view: notes, codes, short-lived photo links. */
  async function view(row) {
    const f = row.findings;
    if (!f) return null;
    const photos = [];
    for (const k of f.photoKeys || []) photos.push(await deps.presignGet(k).catch(() => null));
    return { notes: f.notes, codes: f.codes || [], photos: photos.filter(Boolean), at: f.at, version: f.version, record: row.diagnosisRecord || null };
  }

  return { uploadUrl, record, view };
}
