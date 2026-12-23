/**
 * Google Calendar connection (OAuth, iOS clients + PKCE, no client secret).
 *
 * The app runs Google's sign-in with the iOS client for its env and sends us the
 * one-time code + PKCE verifier. We exchange it here (an iOS client needs no secret),
 * keep the refresh token KMS-encrypted, and every sync:
 *   - read busy times from the primary calendar (freeBusy: start/end only, never titles),
 *   - write Carsido jobs into a "Carsido jobs" calendar we create (calendar.app.created
 *     lets us touch ONLY calendars we made).
 *
 * Scopes are non-sensitive (Google Cloud project "carsido"). Google lets the person
 * untick a permission on the consent screen, so both are checked after the exchange.
 */

export const GOOGLE_CLIENTS = {
  dev: "360445316492-9b2m4d5849hj0g5t4p47alfi3vr10un4.apps.googleusercontent.com",
  staging: "360445316492-h15qbjvcdifj6ff5evnvvdmgkj8oksmn.apps.googleusercontent.com",
  prod: "360445316492-ef787odsgij85gss1fk9dkrkcdi7jrco.apps.googleusercontent.com",
};
export const SCOPE_FREEBUSY = ["https://www.googleapis.com/auth/calendar.freebusy", "https://www.googleapis.com/auth/calendar.events.freebusy"];
export const SCOPE_APP_CALENDAR = "https://www.googleapis.com/auth/calendar.app.created";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/calendar/v3";
const TIMEOUT_MS = 6000;

/** The iOS client's redirect: reversed client id + a path. Google only redirects there. */
export const redirectFor = (clientId) => `com.googleusercontent.apps.${clientId.replace(/\.apps\.googleusercontent\.com$/, "")}:/oauthredirect`;

async function gfetch(fetchImpl, url, init = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    let body = {};
    try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text.slice(0, 200) }; }
    return { status: res.status, ok: res.ok, body };
  } catch (e) {
    return { status: 0, ok: false, body: { error: e?.name === "AbortError" ? "timeout" : "fetch_failed" } };
  } finally {
    clearTimeout(t);
  }
}

const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null)).toString();

/** Payload of an ID token we received directly from Google's token endpoint over TLS. */
export function idTokenClaims(idToken) {
  try { return JSON.parse(Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8")); } catch { return {}; }
}

export function grantedScopes(scopeString) {
  const s = new Set(String(scopeString || "").split(/\s+/).filter(Boolean));
  return { busy: SCOPE_FREEBUSY.some((x) => s.has(x)), writeJobs: s.has(SCOPE_APP_CALENDAR) };
}

export async function exchangeCode(fetchImpl, { code, codeVerifier, clientId, redirectUri }) {
  const r = await gfetch(fetchImpl, TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ code, code_verifier: codeVerifier, client_id: clientId, redirect_uri: redirectUri, grant_type: "authorization_code" }) });
  if (!r.ok) return { error: r.body.error === "invalid_grant" ? "code_expired" : "exchange_failed", detail: r.body.error };
  return r.body;
}

export async function refreshAccess(fetchImpl, { refreshToken, clientId }) {
  const r = await gfetch(fetchImpl, TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ refresh_token: refreshToken, client_id: clientId, grant_type: "refresh_token" }) });
  if (r.ok && r.body.access_token) return { accessToken: r.body.access_token };
  // invalid_grant = revoked in Google, password reset, or (Testing mode) the 7-day expiry.
  return { error: r.body.error === "invalid_grant" ? "reconnect_needed" : r.status === 0 ? r.body.error : "google_error" };
}

const auth = (accessToken) => ({ authorization: `Bearer ${accessToken}`, "content-type": "application/json" });

export async function freeBusy(fetchImpl, accessToken, fromMs, toMs, calendarIds = ["primary"]) {
  const r = await gfetch(fetchImpl, `${API}/freeBusy`, { method: "POST", headers: auth(accessToken),
    body: JSON.stringify({ timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(), items: calendarIds.map((id) => ({ id })) }) });
  if (!r.ok) return { error: r.status === 401 || r.status === 403 ? "permission_removed" : "google_error" };
  const out = [];
  for (const cal of Object.values(r.body.calendars || {})) {
    if (cal.errors?.length) continue;
    for (const b of cal.busy || []) {
      const s = Date.parse(b.start), e = Date.parse(b.end);
      if (e > s) out.push([s, e]);
    }
  }
  out.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const b of out) {
    const last = merged[merged.length - 1];
    if (last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]); else merged.push([...b]);
  }
  return { busy: merged };
}

/** Our own "Carsido jobs" calendar in their account: reuse it if it still exists, else make it. */
export async function ensureJobsCalendar(fetchImpl, accessToken, existingId, timeZone) {
  if (existingId) {
    const g = await gfetch(fetchImpl, `${API}/calendars/${encodeURIComponent(existingId)}`, { headers: auth(accessToken) });
    if (g.ok) return { calendarId: existingId };
    if (g.status !== 404 && g.status !== 410) return { error: "google_error" };
  }
  const c = await gfetch(fetchImpl, `${API}/calendars`, { method: "POST", headers: auth(accessToken),
    body: JSON.stringify({ summary: "Carsido jobs", description: "Your booked Carsido jobs. Managed by the Carsido Mechanic app.", timeZone }) });
  return c.ok ? { calendarId: c.body.id } : { error: "google_error" };
}

/** Google event ids allow a-v and 0-9; job ids are job_<uuid>, so hex digits fit. */
export const eventIdFor = (jobId) => `cj${String(jobId).toLowerCase().replace(/[^0-9a-f]/g, "")}`.slice(0, 1024);

export function jobEvent(job, label, timeZone = "America/Los_Angeles") {
  const t = (iso) => new Date(iso).toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
  return {
    summary: `Carsido: ${label}`,
    location: job.addressLabel || undefined,
    description: `Customer's arrival window: ${t(job.windowStart)} to ${t(job.windowEnd)}. Open the Carsido Mechanic app for details.`,
    start: { dateTime: new Date(job.startAt).toISOString(), timeZone },
    end: { dateTime: new Date(job.endAt).toISOString(), timeZone },
    transparency: "opaque",
    reminders: { useDefault: true },
  };
}
const hashOf = (o) => JSON.stringify(o);

/**
 * Make the "Carsido jobs" calendar match our jobs. Only writes what changed since the
 * last sync (eventHashes), so a quiet 15-minute sync costs one list of our own jobs.
 */
export async function syncJobsToGoogle(fetchImpl, accessToken, calendarId, jobs, labels, prevHashes = {}, timeZone) {
  const hashes = { ...prevHashes };
  let written = 0, removed = 0, failed = 0;
  const base = `${API}/calendars/${encodeURIComponent(calendarId)}/events`;
  for (const j of jobs) {
    const id = eventIdFor(j.jobId);
    if (j.status === "cancelled") {
      if (!(j.jobId in hashes)) continue;
      const d = await gfetch(fetchImpl, `${base}/${id}`, { method: "DELETE", headers: auth(accessToken) });
      if (d.ok || d.status === 404 || d.status === 410) { delete hashes[j.jobId]; removed++; } else failed++;
      continue;
    }
    const ev = jobEvent(j, labels[j.serviceType] || j.serviceType, timeZone);
    const h = hashOf(ev);
    if (hashes[j.jobId] === h) continue;
    let r = await gfetch(fetchImpl, `${base}/${id}`, { method: "PUT", headers: auth(accessToken), body: JSON.stringify(ev) });
    if (r.status === 404) r = await gfetch(fetchImpl, base, { method: "POST", headers: auth(accessToken), body: JSON.stringify({ ...ev, id }) });
    if (r.ok) { hashes[j.jobId] = h; written++; } else failed++;
  }
  return { hashes, written, removed, failed };
}

export async function deleteCalendar(fetchImpl, accessToken, calendarId) {
  const r = await gfetch(fetchImpl, `${API}/calendars/${encodeURIComponent(calendarId)}`, { method: "DELETE", headers: auth(accessToken) });
  return r.ok || r.status === 404 || r.status === 410;
}

export async function revoke(fetchImpl, token) {
  const r = await gfetch(fetchImpl, `https://oauth2.googleapis.com/revoke`, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ token }) });
  return r.ok;
}
