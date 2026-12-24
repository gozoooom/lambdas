/**
 * Outlook / Microsoft 365 calendar connection (Entra app "Carsido Mechanic Calendar":
 * PUBLIC client, PKCE, no client secret; multitenant + personal Microsoft accounts).
 *
 * Mirrors googleCal.mjs. The app runs Microsoft's sign-in and sends us the one-time
 * code + PKCE verifier. We exchange it here (mobile/desktop redirect URIs need no secret
 * and no Origin header), keep the refresh token KMS-encrypted, and every sync:
 *   - read busy times from the default calendar (calendarView: start/end/showAs only,
 *     never subjects, bodies, places or attendees),
 *   - write Carsido jobs into a "Carsido jobs" calendar we create (or find again by name).
 *
 * Microsoft ROTATES refresh tokens: every refresh may return a new one, which the caller
 * must store (refreshAccess returns it as `refreshToken`).
 *
 * Never log tokens, codes or event contents: callers only see error names.
 */
import { zonedToUtc } from "./tz.mjs";

export const MS_CLIENT_ID = "7fc491eb-d64d-470b-b337-cb687a9c7fce";
/** Registered (Mobile and desktop platform) redirect per env; the app's own URL scheme. */
export const MS_REDIRECTS = {
  dev: "carsidomechanic-dev://oauth/microsoft",
  staging: "carsidomechanic-staging://oauth/microsoft",
  prod: "carsidomechanic://oauth/microsoft",
};
export const MS_SCOPES = "offline_access Calendars.ReadWrite User.Read";
const TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const API = "https://graph.microsoft.com/v1.0";
const TIMEOUT_MS = 6000;
const MAX_PAGES = 10;
export const JOBS_CALENDAR_NAME = "Carsido jobs";

/** Consent / admin-approval AADSTS codes: the person's organization has to approve the app first. */
const APPROVAL_CODES = new Set([65001, 65004, 90094, 90095, 900941, 50105]);

async function mfetch(fetchImpl, url, init = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    let body = {};
    try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
    return { status: res.status, ok: res.ok, body };
  } catch (e) {
    return { status: 0, ok: false, body: { error: e?.name === "AbortError" ? "timeout" : "fetch_failed" } };
  } finally {
    clearTimeout(t);
  }
}

const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null)).toString();

/**
 * Classify a token-endpoint error body. Microsoft puts AADSTS numbers in `error_codes`
 * (and the description); `error` is the OAuth name.
 */
export function tokenErrorKind(body = {}) {
  const codes = new Set((Array.isArray(body.error_codes) ? body.error_codes : []).map(Number));
  const m = String(body.error_description || "").match(/AADSTS(\d+)/);
  if (m) codes.add(Number(m[1]));
  if (body.error === "consent_required" || [...codes].some((c) => APPROVAL_CODES.has(c))) return "approval";
  if (body.error === "invalid_grant" || body.error === "interaction_required") return "invalid_grant";
  if (body.error === "timeout" || body.error === "fetch_failed") return body.error;
  return "other";
}

/** Granted Graph scopes come back as "Calendars.ReadWrite" or "https://graph.microsoft.com/Calendars.ReadWrite". */
export function grantedScopes(scopeString) {
  const s = new Set(String(scopeString || "").split(/\s+/).filter(Boolean).map((x) => x.replace(/^https:\/\/graph\.microsoft\.com\//i, "").toLowerCase()));
  return { readWrite: s.has("calendars.readwrite") };
}

export async function exchangeCode(fetchImpl, { code, codeVerifier, clientId, redirectUri }) {
  const r = await mfetch(fetchImpl, TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ client_id: clientId, grant_type: "authorization_code", code, code_verifier: codeVerifier, redirect_uri: redirectUri, scope: MS_SCOPES }) });
  if (!r.ok) {
    const k = tokenErrorKind(r.body);
    return { error: k === "approval" ? "ms_needs_approval" : k === "invalid_grant" ? "code_expired" : "ms_exchange_failed", status: r.status };
  }
  return r.body;
}

/** New access token, and the rotated refresh token when Microsoft sends one (store it). */
export async function refreshAccess(fetchImpl, { refreshToken, clientId }) {
  const r = await mfetch(fetchImpl, TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken, scope: MS_SCOPES }) });
  if (r.ok && r.body.access_token) return { accessToken: r.body.access_token, refreshToken: r.body.refresh_token || null };
  const k = tokenErrorKind(r.body);
  // invalid_grant = revoked, password reset, app permission removed, or 90 days unused.
  return { error: k === "approval" ? "ms_needs_approval" : k === "invalid_grant" ? "ms_reconnect_needed" : r.status === 0 ? r.body.error : "microsoft_error" };
}

const auth = (accessToken, extra = {}) => ({ authorization: `Bearer ${accessToken}`, "content-type": "application/json", ...extra });
const graphErr = (r) => (r.status === 401 || r.status === 403 ? "ms_permission_removed" : r.status === 0 ? r.body.error : "microsoft_error");

/** Who connected: Graph user id (stable per account) + a display address. */
export async function me(fetchImpl, accessToken) {
  const r = await mfetch(fetchImpl, `${API}/me?$select=id,mail,userPrincipalName`, { headers: auth(accessToken) });
  if (!r.ok || !r.body.id) return { error: graphErr(r) };
  const email = [r.body.mail, r.body.userPrincipalName].find((x) => typeof x === "string" && x.includes("@")) || null;
  return { id: String(r.body.id), email };
}

/** Graph dateTime ("2027-01-12T17:00:00.0000000", in the zone we asked for: UTC) -> ms. */
const utcMs = (dt) => Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(dt) ? dt : `${String(dt).slice(0, 23)}Z`);

/**
 * Busy blocks from calendarView items. showAs "free" (and cancelled) never block.
 * All-day events are floating days: they block that whole day in the mechanic's zone.
 */
export function busyFromEvents(items, timeZone = "America/Los_Angeles") {
  const out = [];
  for (const ev of items || []) {
    if (!ev || ev.isCancelled || String(ev.showAs || "busy").toLowerCase() === "free") continue;
    let s, e;
    if (ev.isAllDay) {
      s = zonedToUtc(String(ev.start?.dateTime).slice(0, 10), "00:00", timeZone);
      e = zonedToUtc(String(ev.end?.dateTime).slice(0, 10), "00:00", timeZone);
    } else {
      s = utcMs(ev.start?.dateTime); e = utcMs(ev.end?.dateTime);
    }
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) out.push([s, e]);
  }
  out.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const b of out) {
    const last = merged[merged.length - 1];
    if (last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]); else merged.push([...b]);
  }
  return merged;
}

export async function busyTimes(fetchImpl, accessToken, fromMs, toMs, timeZone) {
  const q = new URLSearchParams({ startDateTime: new Date(fromMs).toISOString(), endDateTime: new Date(toMs).toISOString(),
    $select: "start,end,showAs,isAllDay,isCancelled", $top: "250" });
  let url = `${API}/me/calendarView?${q}`;
  const items = [];
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const r = await mfetch(fetchImpl, url, { headers: auth(accessToken, { prefer: 'outlook.timezone="UTC"' }) });
    if (!r.ok) return { error: graphErr(r) };
    items.push(...(r.body.value || []));
    url = typeof r.body["@odata.nextLink"] === "string" && r.body["@odata.nextLink"].startsWith(`${API}/`) ? r.body["@odata.nextLink"] : null;
  }
  return { busy: busyFromEvents(items, timeZone) };
}

/** Our "Carsido jobs" calendar: the saved id if it still exists, else one with that name, else a new one. */
export async function ensureJobsCalendar(fetchImpl, accessToken, existingId) {
  if (existingId) {
    const g = await mfetch(fetchImpl, `${API}/me/calendars/${encodeURIComponent(existingId)}?$select=id`, { headers: auth(accessToken) });
    if (g.ok) return { calendarId: existingId };
    if (g.status !== 404) return { error: graphErr(g) };
  }
  const l = await mfetch(fetchImpl, `${API}/me/calendars?$select=id,name&$top=100`, { headers: auth(accessToken) });
  if (!l.ok) return { error: graphErr(l) };
  const found = (l.body.value || []).find((c) => c.name === JOBS_CALENDAR_NAME);
  if (found?.id) return { calendarId: found.id, found: true };
  const c = await mfetch(fetchImpl, `${API}/me/calendars`, { method: "POST", headers: auth(accessToken), body: JSON.stringify({ name: JOBS_CALENDAR_NAME }) });
  return c.ok && c.body.id ? { calendarId: c.body.id } : { error: graphErr(c) };
}

const graphTime = (iso) => new Date(iso).toISOString().slice(0, 19);

export function jobEvent(job, label, timeZone = "America/Los_Angeles") {
  const t = (iso) => new Date(iso).toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
  return {
    subject: `Carsido: ${label}`,
    body: { contentType: "text", content: `Customer's arrival window: ${t(job.windowStart)} to ${t(job.windowEnd)}. Open the Carsido Mechanic app for details.` },
    start: { dateTime: graphTime(job.startAt), timeZone: "UTC" },
    end: { dateTime: graphTime(job.endAt), timeZone: "UTC" },
    ...(job.addressLabel ? { location: { displayName: job.addressLabel } } : {}),
    showAs: "busy",
    isReminderOn: true,
  };
}
const hashOf = (o) => JSON.stringify(o);

/**
 * Make "Carsido jobs" match our jobs. Graph assigns event ids, so `prev` maps
 * jobId -> { id, h } (event id + hash of what we wrote). Only changes are written.
 */
export async function syncJobsToMicrosoft(fetchImpl, accessToken, calendarId, jobs, labels, prev = {}, timeZone) {
  const hashes = { ...prev };
  let written = 0, removed = 0, failed = 0;
  const create = (ev) => mfetch(fetchImpl, `${API}/me/calendars/${encodeURIComponent(calendarId)}/events`, { method: "POST", headers: auth(accessToken), body: JSON.stringify(ev) });
  for (const j of jobs) {
    const known = hashes[j.jobId];
    if (j.status === "cancelled") {
      if (!known) continue;
      const d = await mfetch(fetchImpl, `${API}/me/events/${encodeURIComponent(known.id)}`, { method: "DELETE", headers: auth(accessToken) });
      if (d.ok || d.status === 404) { delete hashes[j.jobId]; removed++; } else failed++;
      continue;
    }
    const ev = jobEvent(j, labels[j.serviceType] || j.serviceType, timeZone);
    const h = hashOf(ev);
    if (known?.h === h) continue;
    let r = known?.id ? await mfetch(fetchImpl, `${API}/me/events/${encodeURIComponent(known.id)}`, { method: "PATCH", headers: auth(accessToken), body: JSON.stringify(ev) }) : null;
    if (!r || r.status === 404) r = await create(ev);
    if (r.ok) { hashes[j.jobId] = { id: r.body.id || known?.id, h }; written++; } else failed++;
  }
  return { hashes, written, removed, failed };
}

export async function deleteCalendar(fetchImpl, accessToken, calendarId) {
  const r = await mfetch(fetchImpl, `${API}/me/calendars/${encodeURIComponent(calendarId)}`, { method: "DELETE", headers: auth(accessToken) });
  return r.ok || r.status === 404;
}

/**
 * Microsoft has no per-token revoke for a public client (revokeSignInSessions would sign
 * the person out everywhere). Disconnect drops our token and our calendar; the person
 * can remove the app's permission themselves here.
 */
export const REVOKE_HINT = "To remove Carsido's permission from your Microsoft account too, go to account.live.com/consent/Manage (personal) or myapps.microsoft.com (work or school).";
