/**
 * Live mechanic location for a booked service request (Round 3, Dec 24 2026, DEV).
 * Config key `liveLocation` {visibleMinutesBefore:20, positionTtlMinutes:120}.
 *
 * CONSENT  POST /MechanicSettings {action:"set-location-sharing", enabled, consentVersion} stores
 *          profile.locationSharing {enabled, consentVersion, at}. A mechanic WITHOUT it cannot take any job:
 *          accept-offer / send-quote answer 409 location_sharing_required, and bookFor's gate skips them
 *          (instant-book and quote acceptance too).
 * POSTING  POST /MechanicJobs {action:"post-location", jobId, lat, lng, heading?, speed?} - own job only,
 *          job booked|en_route, and either "On my way" (en_route) or inside the window. Stored as the
 *          LATEST position only in CarsidoMechanicLocation_{env} (pk jobId) with a DynamoDB TTL
 *          (positionTtlMinutes) and deleted when the job reaches arrived/in_progress/completed/cancelled.
 *          No history is kept.
 * VIEWING  GET /ServiceRequests?requestId=&location=1 - the request's own customer only, and only inside
 *          [start - visibleMinutesBefore, arrival) (en_route opens it early). Answer
 *          {location:{lat,lng,updatedAt,etaMinutes}} or {location:null, availableAt?, reason}.
 *          ETA = the engine's drive estimate from the position to the request's ZIP centre (the exact address
 *          is never geocoded).
 */
import { driveMinutes } from "./engine.mjs";

const iso = (t) => new Date(t).toISOString();
const MIN = 60000;
const LIVE = new Set(["booked", "en_route"]);

/** Is the window open for this job now? {open, availableAt?, reason?} */
export function locationWindow(job, cfg, now) {
  if (!job) return { open: false, reason: "not_booked" };
  if (!LIVE.has(job.status)) return { open: false, reason: ["arrived", "in_progress", "completed"].includes(job.status) ? "arrived" : "not_active" };
  const opensAt = Date.parse(job.startAt) - cfg.visibleMinutesBefore * MIN;
  if (job.status === "en_route" || now >= opensAt) return { open: true };
  return { open: false, availableAt: iso(opensAt), reason: "too_early" };
}

/** Validate a posted position. Returns {pos} or {error}. */
export function cleanPosition(b) {
  const { lat, lng } = b || {};
  if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { error: "lat,lng required" };
  const pos = { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
  if (typeof b.heading === "number" && b.heading >= 0 && b.heading < 360) pos.heading = Math.round(b.heading);
  if (typeof b.speed === "number" && b.speed >= 0 && b.speed < 100) pos.speed = Math.round(b.speed * 10) / 10; // m/s
  return { pos };
}

export const sharingOn = (profile) => profile?.locationSharing?.enabled === true;

/** deps: ddb, T (T.location, T.job, T.profile), cmd {GetCommand, PutCommand, DeleteCommand, UpdateCommand}, loadAll */
export function makeLiveLocation(deps) {
  const { ddb, T, cmd, loadAll } = deps;
  const { GetCommand, PutCommand, DeleteCommand, UpdateCommand } = cmd;
  const cfg = async () => (await loadAll(["liveLocation"])).liveLocation.value;

  async function setSharing(mechanicUserId, b, now) {
    if (typeof b.enabled !== "boolean") return { http: 400, error: "enabled: true | false" };
    const consentVersion = typeof b.consentVersion === "string" ? b.consentVersion.trim().slice(0, 40) : "";
    if (b.enabled && !consentVersion) return { http: 400, error: "consentVersion required" };
    const ls = { enabled: b.enabled, consentVersion: consentVersion || null, at: iso(now) };
    const r = await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId }, UpdateExpression: "SET locationSharing = :l, updatedAt = :now",
      ConditionExpression: "attribute_exists(mechanicUserId)", ExpressionAttributeValues: { ":l": ls, ":now": iso(now) }, ReturnValues: "ALL_NEW" }))
      .catch((e) => { if (e.name === "ConditionalCheckFailedException") return null; throw e; });
    if (!r) return { http: 409, error: "finish_setup_first" };
    return { http: 200, locationSharing: ls };
  }

  async function post(mechanicUserId, profile, b, now) {
    if (!sharingOn(profile)) return { http: 409, error: "location_sharing_required" };
    const job = b.jobId ? (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId: String(b.jobId).slice(0, 80) } }))).Item : null;
    if (!job || job.mechanicUserId !== mechanicUserId) return { http: 404, error: "not_found" };
    const { pos, error } = cleanPosition(b);
    if (error) return { http: 400, error };
    const c = await cfg();
    const w = locationWindow(job, c, now);
    if (!w.open) return { http: 409, error: "not_in_window", reason: w.reason, ...(w.availableAt ? { availableAt: w.availableAt } : {}) };
    await ddb.send(new PutCommand({ TableName: T.location, Item: { jobId: job.jobId, mechanicUserId, requestId: job.requestId, ...pos,
      updatedAt: iso(now), expiresAt: Math.floor(now / 1000) + c.positionTtlMinutes * 60 } }));
    return { http: 204 };
  }

  /** The customer's view (caller already proved the request is theirs). */
  async function forCustomer(row, job, now) {
    const c = await cfg();
    const w = locationWindow(job, c, now);
    if (!w.open) return { location: null, availableAt: w.availableAt || null, reason: w.reason };
    const pos = (await ddb.send(new GetCommand({ TableName: T.location, Key: { jobId: job.jobId } }))).Item;
    if (!pos || pos.mechanicUserId !== job.mechanicUserId || pos.expiresAt * 1000 <= now) return { location: null, availableAt: null, reason: "no_position_yet" };
    const { engine } = await loadAll(["engine"]);
    const eta = driveMinutes({ lat: pos.lat, lng: pos.lng }, row.request?.location, engine.value.driveTime || {});
    return { location: { lat: pos.lat, lng: pos.lng, heading: pos.heading ?? null, updatedAt: pos.updatedAt, etaMinutes: eta } };
  }

  async function clear(jobId) {
    if (jobId) await ddb.send(new DeleteCommand({ TableName: T.location, Key: { jobId } })).catch(() => {});
  }

  return { setSharing, post, forCustomer, clear };
}
