/**
 * Mechanic identity (KYC) + profile photo (user, Dec 23 2026).
 *
 * KYC IS NOT REBUILT HERE. Mechanics go through the SAME engine as buyers and sellers:
 * ZoooomKycStart / ZoooomKycUpload / ZoooomKycRun (license read, barcode cross-check,
 * liveness, face match, age/expiry, sanctions screen). The engine calls them on the
 * mechanic's behalf, with the mechanic's Cognito sub as the verified caller, so the
 * rules and their hardening stay in one place. Sessions land in KycSession_{env}
 * under the mechanic's own sub (UUIDs, so they cannot collide with consumer users).
 *
 * KycSession rows expire (30-day TTL), so the RESULT is kept on the mechanic profile:
 * status, verificationId, decidedAt and the first + last name. Never the date of
 * birth, address, license number or images.
 *
 * PROFILE PHOTO. After a VERIFIED check the mechanic is asked whether to use the
 * photo from the check (the liveness reference frame). Or they take/upload their own,
 * which must show exactly one face that MATCHES the verified face (Rekognition
 * CompareFaces): a close match goes to staff, a mismatch is refused. Photos live in
 * the private credentials bucket under photo/<sub>/; the app gets short-lived links.
 */
import { randomUUID } from "node:crypto";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { RekognitionClient, CompareFacesCommand, DetectFacesCommand, DetectModerationLabelsCommand, GetFaceLivenessSessionResultsCommand } from "@aws-sdk/client-rekognition";
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { nameMatches, photoDecision } from "./onboarding.mjs";

const REGION = process.env.AWS_REGION || "us-west-2";
const lambda = new LambdaClient({ region: REGION });
const rek = new RekognitionClient({ region: REGION });
const s3 = new S3Client({ region: REGION });
const ACCT = "754623618539";
const KYC_TENANT = "zoooom";
const iso = (t) => new Date(t).toISOString();
const ALIAS = { dev: "Dev", staging: "Staging", prod: "Prod" };
const GENERIC_FAIL = "We're sorry, we couldn't verify your identity right now. You can try again, or contact support.";

export function makeIdentity({ ddb, T, loadAll, getProfile, refresh, cmd }) {
  const { GetCommand, QueryCommand, UpdateCommand } = cmd;
  const bucket = `carsido-mechanic-credentials-${T.env}-${ACCT}`;
  const credTable = `CarsidoMechanicCredential_${T.env}`;
  const kycTable = `KycSession_${T.env}`;

  /** Call a KYC function as if API Gateway had verified this mechanic. */
  async function kyc(fn, sub, { body, verificationId, resource }) {
    const event = {
      httpMethod: "POST", resource: resource || "/v1/sessions", path: resource || "/v1/sessions",
      headers: { origin: "carsido-mechanic-engine" },
      requestContext: { authorizer: { claims: { sub } } },
      pathParameters: verificationId ? { verificationId, id: verificationId } : null,
      body: body ? JSON.stringify(body) : null,
    };
    const r = await lambda.send(new InvokeCommand({ FunctionName: `${fn}:${ALIAS[T.env]}`, Payload: Buffer.from(JSON.stringify(event)) }));
    const out = JSON.parse(Buffer.from(r.Payload).toString() || "{}");
    if (r.FunctionError) throw Object.assign(new Error(`${fn} failed`), { status: 502 });
    let b = out.body;
    try { b = typeof b === "string" ? JSON.parse(b) : b; } catch { /* plain text */ }
    return { status: out.statusCode || 500, body: b || {} };
  }

  const setKyc = (sub, kycRow) => ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: sub },
    // Any new ID-check activity cancels an earlier skip.
    UpdateExpression: "SET kyc = :k, updatedAt = :now REMOVE kycSkippedAt", ExpressionAttributeValues: { ":k": kycRow, ":now": kycRow.updatedAt } }));

  async function start(p, now) {
    if (p.kyc?.status === "VERIFIED") return { http: 409, error: "already_verified" };
    const { identity } = await loadAll(["identity"]);
    const r = await kyc("ZoooomKycStart", p.mechanicUserId, { body: { flowType: identity.value.kycFlowType } });
    if (r.status !== 200) return { http: 502, error: "kyc_start_failed" };
    await setKyc(p.mechanicUserId, { status: "started", verificationId: r.body.verificationId, startedAt: iso(now), updatedAt: iso(now),
      attempts: (p.kyc?.attempts || 0) + 1 });
    return { http: 200, verificationId: r.body.verificationId, steps: ["DL_FRONT", "DL_BACK", "LIVENESS"] };
  }

  const mine = (p, vid) => vid && p.kyc?.verificationId === vid && p.kyc?.status === "started";

  async function upload(p, b) {
    if (!mine(p, b.verificationId)) return { http: 409, error: "start_identity_check_first" };
    if (!["DL_FRONT", "DL_BACK", "SELFIE"].includes(b.type)) return { http: 400, error: "type: DL_FRONT | DL_BACK | SELFIE" };
    if (typeof b.dataBase64 !== "string" || b.dataBase64.length < 1000) return { http: 400, error: "dataBase64 required" };
    const r = await kyc("ZoooomKycUpload", p.mechanicUserId, { verificationId: b.verificationId, resource: "/v1/sessions/{verificationId}/upload",
      body: { verificationId: b.verificationId, type: b.type, contentType: b.contentType || "image/jpeg", dataBase64: b.dataBase64 } });
    return r.status === 200 ? { http: 200, uploaded: b.type } : { http: r.status === 413 ? 413 : 400, error: r.status === 413 ? "image_too_large" : "upload_failed" };
  }

  async function liveness(p, b) {
    if (!mine(p, b.verificationId)) return { http: 409, error: "start_identity_check_first" };
    const r = await kyc("ZoooomKycRun", p.mechanicUserId, { verificationId: b.verificationId, resource: "/v1/sessions/{verificationId}/liveness" });
    if (r.status === 429) return { http: 429, error: "too_many_attempts" };
    return r.status === 200 ? { http: 200, livenessSessionId: r.body.livenessSessionId, region: r.body.region } : { http: 502, error: "liveness_unavailable" };
  }

  async function run(p, b, now) {
    if (!mine(p, b.verificationId)) return { http: 409, error: "start_identity_check_first" };
    // An opened-but-unfinished face check is a MISSING STEP, not a failure. ZoooomKycRun
    // (shared with customers) treats it as failed, so check the session first.
    const live = await livenessState(p.mechanicUserId, b.verificationId);
    if (live === "unfinished") return { http: 400, error: "missing_steps", missing: ["LIVENESS"], code: "LIVENESS_REQUIRED" };
    const r = await kyc("ZoooomKycRun", p.mechanicUserId, { verificationId: b.verificationId, resource: "/v1/sessions/{verificationId}/run" });
    if (r.status === 400) return { http: 400, error: "missing_steps", missing: r.body.missing || null, code: r.body.code || null };
    if (r.status !== 200 || !r.body.decision) return { http: 502, error: "kyc_run_failed" };
    const decision = r.body.decision; // VERIFIED | REVIEW | FAILED
    const lic = r.body.checks?.license || {};
    const name = decision !== "FAILED" && (lic.firstName || lic.lastName) ? { first: lic.firstName || null, last: lic.lastName || null } : null;
    const row = { status: decision, verificationId: b.verificationId, decidedAt: iso(now), updatedAt: iso(now), attempts: p.kyc?.attempts || 1,
      ...(name ? { name } : {}), ...(decision === "VERIFIED" ? { verifiedAt: iso(now) } : {}) };
    await setKyc(p.mechanicUserId, row);
    // Internal audit only: reasons are never shown to the mechanic (anti-fraud).
    console.log(JSON.stringify({ kyc: "mechanic", mechanicUserId: p.mechanicUserId, verificationId: b.verificationId, decision, reasons: r.body.decisionReasons || [] }));

    let photoOffer = false;
    if (decision === "VERIFIED") {
      photoOffer = await keepVerificationPhoto(p.mechanicUserId, b.verificationId, now);
      await rematchCredentials(p.mechanicUserId, name);
    }
    await refresh(p.mechanicUserId, now);
    return { http: 200, status: decision, message: decision === "VERIFIED" ? null : GENERIC_FAIL, photoOffer };
  }

  /** Keep the liveness reference frame (privately) so we can offer it as the profile photo. */
/** "none" (never opened), "unfinished" (opened, not completed) or "done". Unknown → "done" (let KycRun decide). */
  async function livenessState(sub, verificationId) {
    try {
      const s = (await ddb.send(new GetCommand({ TableName: kycTable, Key: { pk: `${KYC_TENANT}#${sub}`, sk: `vfy#${verificationId}` } }))).Item;
      if (!s?.livenessSessionId) return "none";
      const lr = await rek.send(new GetFaceLivenessSessionResultsCommand({ SessionId: s.livenessSessionId }));
      return lr.Status === "CREATED" || lr.Status === "IN_PROGRESS" ? "unfinished" : "done";
    } catch (e) {
      console.log(JSON.stringify({ kyc: "liveness_state_unknown", error: e.name }));
      return "done";
    }
  }

  async function keepVerificationPhoto(sub, verificationId, now) {
    try {
      const s = (await ddb.send(new GetCommand({ TableName: kycTable, Key: { pk: `${KYC_TENANT}#${sub}`, sk: `vfy#${verificationId}` } }))).Item;
      if (!s?.livenessSessionId) return false;
      const lr = await rek.send(new GetFaceLivenessSessionResultsCommand({ SessionId: s.livenessSessionId }));
      const bytes = lr.ReferenceImage?.Bytes;
      if (!bytes) return false;
      const key = `photo/${sub}/verification-${verificationId}.jpg`;
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: "image/jpeg" }));
      await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: sub },
        UpdateExpression: "SET verificationPhotoKey = :k, photoOffer = :o", ExpressionAttributeValues: { ":k": key, ":o": { key, at: iso(now) } } }));
      return true;
    } catch (e) {
      console.warn("verification photo not kept", e.name);
      return false;
    }
  }

  async function rematchCredentials(sub, name) {
    const r = await ddb.send(new QueryCommand({ TableName: credTable, KeyConditionExpression: "mechanicUserId = :m", ExpressionAttributeValues: { ":m": sub } }));
    for (const c of r.Items || []) {
      if (c.nameMatch === "override") continue;
      const holder = c.holderName || c.attestation?.signedName;
      await ddb.send(new UpdateCommand({ TableName: credTable, Key: { mechanicUserId: sub, credentialId: c.credentialId },
        UpdateExpression: "SET nameMatch = :n", ExpressionAttributeValues: { ":n": nameMatches(name, holder) } }));
    }
  }

  async function skip(p, now) {
    if (p.kyc?.status === "VERIFIED") return { http: 409, error: "already_verified" };
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: p.mechanicUserId },
      UpdateExpression: "SET kycSkippedAt = :now", ExpressionAttributeValues: { ":now": iso(now) } }));
    return { http: 200 };
  }

  // ── profile photo ─────────────────────────────────────────────────────────
  const photoRow = (status, key, source, extra = {}) => ({ status, key, source, ...extra });
  const setPhoto = (sub, row, now) => ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: sub },
    UpdateExpression: "SET profilePhoto = :p, updatedAt = :now REMOVE photoOffer", ExpressionAttributeValues: { ":p": { ...row, at: iso(now) }, ":now": iso(now) } }));

  async function useVerificationPhoto(p, accept, now) {
    if (p.kyc?.status !== "VERIFIED") return { http: 409, error: "identity_not_verified" };
    if (!p.photoOffer?.key) return { http: 409, error: "no_verification_photo" };
    if (!accept) {
      await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: p.mechanicUserId }, UpdateExpression: "REMOVE photoOffer" }));
      return { http: 200, profilePhoto: null };
    }
    await setPhoto(p.mechanicUserId, photoRow("approved", p.photoOffer.key, "verification"), now);
    return { http: 200, profilePhoto: { status: "approved", source: "verification" } };
  }

  async function photoUploadUrl(p, contentType) {
    if (p.kyc?.status !== "VERIFIED") return { http: 409, error: "identity_not_verified" };
    const { identity } = await loadAll(["identity"]);
    if (!identity.value.photo.fileTypes.includes(contentType)) return { http: 400, error: "contentType", allowed: identity.value.photo.fileTypes };
    const fileKey = `photo/${p.mechanicUserId}/${randomUUID()}.${contentType === "image/png" ? "png" : contentType === "image/heic" ? "heic" : "jpg"}`;
    const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: fileKey, ContentType: contentType }), { expiresIn: 600 });
    return { http: 200, uploadUrl: url, fileKey, method: "PUT", headers: { "Content-Type": contentType }, maxMb: identity.value.photo.maxMb };
  }

  async function photoSubmit(p, b, now) {
    if (p.kyc?.status !== "VERIFIED") return { http: 409, error: "identity_not_verified" };
    const key = typeof b.fileKey === "string" ? b.fileKey : "";
    if (!key.startsWith(`photo/${p.mechanicUserId}/`) || key.includes("verification-")) return { http: 400, error: "fileKey: not your upload" };
    const { identity } = await loadAll(["identity"]);
    const cfg = identity.value.photo;
    try {
      const h = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      if (h.ContentLength > cfg.maxMb * 1024 * 1024) return { http: 400, error: `photo over ${cfg.maxMb} MB` };
    } catch { return { http: 400, error: "upload not found (it may have expired)" }; }
    const img = { S3Object: { Bucket: bucket, Name: key } };
    let faces = 0, sunglasses = false, moderationLabels = [], similarity = null;
    try {
      const f = await rek.send(new DetectFacesCommand({ Image: img, Attributes: ["DEFAULT", "SUNGLASSES"] }));
      const good = (f.FaceDetails || []).filter((d) => d.Confidence >= 90);
      faces = good.length;
      sunglasses = good.some((d) => d.Sunglasses?.Value && d.Sunglasses.Confidence >= 80);
      const m = await rek.send(new DetectModerationLabelsCommand({ Image: img, MinConfidence: 80 }));
      moderationLabels = (m.ModerationLabels || []).map((l) => l.Name);
      if (faces === 1 && p.verificationPhotoKey) {
        const c = await rek.send(new CompareFacesCommand({ SourceImage: { S3Object: { Bucket: bucket, Name: p.verificationPhotoKey } }, TargetImage: img, SimilarityThreshold: 0 }));
        similarity = Math.max(0, ...(c.FaceMatches || []).map((x) => x.Similarity));
      }
    } catch (e) {
      // HEIC and some formats Rekognition cannot read: refuse with a clear ask.
      if (e.name === "InvalidImageFormatException") return { http: 400, error: "photo_format", detail: "Please use a JPEG or PNG photo." };
      throw e;
    }
    const d = photoDecision({ faces, similarity, moderationLabels, sunglasses }, cfg);
    if (d.status === "rejected") {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })).catch(() => {});
      return { http: 200, profilePhoto: { status: "rejected", reason: d.reason } };
    }
    await setPhoto(p.mechanicUserId, photoRow(d.status, key, b.source === "camera" ? "camera" : "upload",
      { similarity: similarity == null ? null : Math.round(similarity), ...(d.reason ? { reviewReason: d.reason } : {}) }), now);
    return { http: 200, profilePhoto: { status: d.status } };
  }

  async function photoUrl(key) {
    return key ? getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 3600 }) : null;
  }

  async function staffReviewPhoto(b, now) {
    const p = await getProfile(String(b.mechanicUserId || ""));
    if (!p?.profilePhoto) return { error: "no_photo" };
    if (!["approved", "rejected"].includes(b.decision) || !b.by) return { error: "decision: approved|rejected, by required" };
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: p.mechanicUserId },
      UpdateExpression: "SET profilePhoto.#s = :s, profilePhoto.reviewedBy = :by, profilePhoto.reviewedAt = :now, profilePhoto.reviewNote = :n",
      ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":s": b.decision, ":by": String(b.by).slice(0, 80), ":now": iso(now), ":n": b.note ? String(b.note).slice(0, 300) : null } }));
    return { ok: true, profilePhoto: { status: b.decision } };
  }

  return { start, upload, liveness, run, skip, useVerificationPhoto, photoUploadUrl, photoSubmit, photoUrl, staffReviewPhoto };
}
