/**
 * Calendar sync v1 (iCal):
 *  - IMPORT: a mechanic pastes the private iCal address of their Google / Apple / Outlook
 *    calendar. We fetch it on add and every 15 minutes and keep ONLY busy start/end
 *    times for the next `HORIZON_DAYS`. Titles, places, attendees and notes are never stored.
 *  - EXPORT: a private subscribe link (token on the profile) serves the mechanic's Carsido
 *    jobs as a feed their own calendar app subscribes to.
 *
 * The pasted address is a secret (anyone holding it can read that calendar), so it is
 * never sent back to the app: the app sees provider, label, a masked hint and sync status.
 *
 * Table CarsidoMechanicCalendar_{env}: mechanicUserId (HASH) + calendarId (RANGE).
 *   kind "ical"   (default): url + busy.
 *   kind "google": tokenCt (refresh token, KMS-encrypted with context app/env/mechanicUserId),
 *                  clientId, email, writeJobs, jobsCalendarId, eventHashes, busy.
 */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { busyFromIcs, normalizeIcsUrl } from "./ics.mjs";
import * as G from "./googleCal.mjs";

export const HORIZON_DAYS = 35;
export const MAX_CALENDARS = 5;
export const MAX_BYTES = 2 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 6000;
export const SYNC_EVERY_MINUTES = 15;
export const MAX_BLOCKS = 3000;

const MIN = 60000;

/** Fetch an allowlisted iCal URL: own redirect handling (each hop re-checked), timeout, size cap. */
export async function fetchIcs(url, fetchImpl = fetch) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetchImpl(current, { redirect: "manual", signal: ctl.signal, headers: { accept: "text/calendar, */*;q=0.5", "user-agent": "Carsido-Calendar/1" } });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        const next = loc && normalizeIcsUrl(new URL(loc, current).toString());
        if (!next?.url) return { error: "redirect_not_allowed" };
        current = next.url;
        continue;
      }
      if (res.status === 401 || res.status === 403) return { error: "not_shared" };
      if (res.status === 404 || res.status === 410) return { error: "not_found" };
      if (!res.ok) return { error: `http_${res.status}` };
      const len = Number(res.headers.get("content-length") || 0);
      if (len > MAX_BYTES) return { error: "too_large" };
      let text = "";
      if (res.body?.getReader) {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_BYTES) { try { await reader.cancel(); } catch {} return { error: "too_large" }; }
          text += dec.decode(value, { stream: true });
        }
        text += dec.decode();
      } else {
        text = await res.text();
        if (text.length > MAX_BYTES) return { error: "too_large" };
      }
      if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 2000))) return { error: "not_a_calendar" };
      return { text };
    } catch (e) {
      return { error: e?.name === "AbortError" ? "timeout" : "fetch_failed" };
    } finally {
      clearTimeout(timer);
    }
  }
  return { error: "too_many_redirects" };
}

/** What the app may see about a stored calendar. The address itself never leaves the server. */
export function calendarView(c) {
  let hint = null;
  if (c.kind === "google") hint = c.email || null;
  else try { const u = new URL(c.url); hint = `${u.hostname}/…${u.pathname.slice(-6)}`; } catch {}
  return { calendarId: c.calendarId, kind: c.kind || "ical", provider: c.provider, label: c.label, hint, addedAt: c.addedAt,
    writesJobs: c.kind === "google" ? !!c.writeJobs : false,
    lastSyncAt: c.lastSyncAt || null, lastOkAt: c.lastOkAt || null, lastError: c.lastError || null,
    busyCount: (c.busy || []).length };
}

export const ERROR_TEXT = {
  not_a_url: "That doesn't look like a link.",
  https_only: "Use the secure (https or webcal) address.",
  not_allowed: "That address can't be used.",
  unsupported_provider: "Use the private iCal address from Google, Apple iCloud or Outlook.",
  not_shared: "The calendar refused us. Check it's the private or public iCal address.",
  not_found: "That calendar address no longer works. It may have been reset.",
  not_a_calendar: "That link didn't return a calendar.",
  too_large: "That calendar is too large to read.",
  timeout: "The calendar took too long to answer. We'll retry.",
  fetch_failed: "We couldn't reach that calendar. We'll retry.",
  redirect_not_allowed: "That calendar sent us somewhere we don't read from.",
  too_many_redirects: "That calendar address loops.",
  reconnect_needed: "Google disconnected Carsido. Tap Reconnect.",
  permission_removed: "Carsido no longer has permission. Tap Reconnect.",
  google_error: "Google had a problem. We'll retry.",
  code_expired: "That sign-in expired. Try connecting again.",
  exchange_failed: "Google didn't accept the sign-in. Try again.",
  no_busy_permission: "Carsido needs permission to see when you're busy. Connect again and leave that box ticked.",
  no_refresh_token: "Google didn't give lasting access. Try connecting again.",
  wrong_client: "This app build can't connect Google here.",
};

export function makeCalendars({ ddb, T, cmd, fetchImpl = fetch, env = "dev", kms = null, jobsFor = async () => [], labelsFor = async () => ({}) }) {
  const { GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand, DeleteCommand } = cmd;

  async function list(mechanicUserId) {
    const r = await ddb.send(new QueryCommand({ TableName: T.calendar, KeyConditionExpression: "mechanicUserId = :m",
      ExpressionAttributeValues: { ":m": mechanicUserId } }));
    return r.Items || [];
  }

  /** Busy blocks for the engine, as [{startAt,endAt}] inside [from,to]. */
  async function busyFor(mechanicUserId, from, to) {
    const out = [];
    for (const c of await list(mechanicUserId)) {
      for (const [s, e] of c.busy || []) if (e > from && s < to) out.push({ startAt: new Date(s).toISOString(), endAt: new Date(e).toISOString() });
    }
    return out;
  }

  const kctx = (mechanicUserId) => ({ app: "carsido-mechanic-calendar", env, mechanicUserId });
  const setErr = (c, at, error) => ddb.send(new UpdateCommand({ TableName: T.calendar, Key: { mechanicUserId: c.mechanicUserId, calendarId: c.calendarId },
    UpdateExpression: "SET lastSyncAt = :t, lastError = :e", ConditionExpression: "attribute_exists(calendarId)",
    ExpressionAttributeValues: { ":t": at, ":e": error } })).catch(() => {});

  async function accessFor(c) {
    const refreshToken = await kms.decrypt(c.tokenCt, kctx(c.mechanicUserId));
    return G.refreshAccess(fetchImpl, { refreshToken, clientId: c.clientId });
  }

  async function googleSync(c, tz, now) {
    const at = new Date(now).toISOString();
    const a = await accessFor(c);
    if (a.error) { await setErr(c, at, a.error); return { calendarId: c.calendarId, error: a.error }; }
    const fb = await G.freeBusy(fetchImpl, a.accessToken, now - 86400000, now + HORIZON_DAYS * 86400000);
    if (fb.error) { await setErr(c, at, fb.error); return { calendarId: c.calendarId, error: fb.error }; }
    const set = { ":t": at, ":b": fb.busy.slice(0, MAX_BLOCKS) };
    let expr = "SET lastSyncAt = :t, lastOkAt = :t, busy = :b";
    let jobsResult = null;
    if (c.writeJobs) {
      const cal = await G.ensureJobsCalendar(fetchImpl, a.accessToken, c.jobsCalendarId, tz);
      if (cal.calendarId) {
        // A new calendar means none of our events exist there yet.
        const prev = cal.calendarId === c.jobsCalendarId ? c.eventHashes || {} : {};
        const jobs = await jobsFor(c.mechanicUserId, new Date(now - 86400000).toISOString(), new Date(now + 90 * 86400000).toISOString());
        jobsResult = await G.syncJobsToGoogle(fetchImpl, a.accessToken, cal.calendarId, jobs, await labelsFor(), prev, tz);
        expr += ", jobsCalendarId = :c, eventHashes = :h";
        set[":c"] = cal.calendarId; set[":h"] = jobsResult.hashes;
      }
    }
    await ddb.send(new UpdateCommand({ TableName: T.calendar, Key: { mechanicUserId: c.mechanicUserId, calendarId: c.calendarId },
      UpdateExpression: `${expr} REMOVE lastError`, ConditionExpression: "attribute_exists(calendarId)", ExpressionAttributeValues: set })).catch(() => {});
    return { calendarId: c.calendarId, busy: set[":b"].length, jobs: jobsResult && { written: jobsResult.written, removed: jobsResult.removed, failed: jobsResult.failed } };
  }

  /** The app finished Google's sign-in: swap the one-time code, keep the refresh token encrypted. */
  async function connectGoogle(profile, b, now) {
    const clientId = G.GOOGLE_CLIENTS[env];
    if (!clientId || b.clientId !== clientId || b.redirectUri !== G.redirectFor(clientId)) return { http: 400, error: "wrong_client", message: ERROR_TEXT.wrong_client };
    if (typeof b.code !== "string" || typeof b.codeVerifier !== "string" || b.code.length > 2048 || b.codeVerifier.length < 43 || b.codeVerifier.length > 128) return { http: 400, error: "bad_request" };
    const tok = await G.exchangeCode(fetchImpl, { code: b.code, codeVerifier: b.codeVerifier, clientId, redirectUri: b.redirectUri });
    if (tok.error) return { http: 400, error: tok.error, message: ERROR_TEXT[tok.error] };
    const granted = G.grantedScopes(tok.scope);
    if (!granted.busy) {
      if (tok.refresh_token) await G.revoke(fetchImpl, tok.refresh_token);
      return { http: 400, error: "no_busy_permission", message: ERROR_TEXT.no_busy_permission };
    }
    if (!tok.refresh_token) return { http: 400, error: "no_refresh_token", message: ERROR_TEXT.no_refresh_token };
    const claims = G.idTokenClaims(tok.id_token);
    const calendarId = `google_${String(claims.sub || randomUUID()).replace(/[^A-Za-z0-9]/g, "").slice(0, 40)}`;
    const existing = await list(profile.mechanicUserId);
    const same = existing.find((c) => c.calendarId === calendarId);
    if (!same && existing.length >= MAX_CALENDARS) return { http: 409, error: "too_many_calendars", message: `Up to ${MAX_CALENDARS} calendars.` };
    const item = { mechanicUserId: profile.mechanicUserId, calendarId, kind: "google", provider: "google",
      label: "Google Calendar", email: typeof claims.email === "string" ? claims.email.slice(0, 120) : null,
      clientId, writeJobs: granted.writeJobs, tokenCt: await kms.encrypt(tok.refresh_token, kctx(profile.mechanicUserId)),
      // Reconnecting the same account keeps our jobs calendar and what we already wrote to it.
      jobsCalendarId: same?.jobsCalendarId, eventHashes: same?.eventHashes || {},
      addedAt: same?.addedAt || new Date(now).toISOString(), connectedAt: new Date(now).toISOString(), busy: same?.busy || [] };
    await ddb.send(new PutCommand({ TableName: T.calendar, Item: item }));
    await googleSync(item, profile.timeZone || "America/Los_Angeles", now);
    const fresh = (await list(profile.mechanicUserId)).find((c) => c.calendarId === calendarId) || item;
    return { calendar: calendarView(fresh) };
  }

  async function syncOne(c, tz, now) {
    if (c.kind === "google") return googleSync(c, tz, now);
    const got = await fetchIcs(c.url, fetchImpl);
    const at = new Date(now).toISOString();
    if (got.error) {
      // Keep the last good busy times: a calendar that is briefly down should not
      // suddenly make the mechanic look free.
      await ddb.send(new UpdateCommand({ TableName: T.calendar, Key: { mechanicUserId: c.mechanicUserId, calendarId: c.calendarId },
        UpdateExpression: "SET lastSyncAt = :t, lastError = :e", ConditionExpression: "attribute_exists(calendarId)",
        ExpressionAttributeValues: { ":t": at, ":e": got.error } })).catch(() => {});
      return { calendarId: c.calendarId, error: got.error };
    }
    let blocks;
    try { blocks = busyFromIcs(got.text, now - MIN * 60 * 24, now + HORIZON_DAYS * 86400000, tz); }
    catch { blocks = null; }
    if (!blocks) {
      await ddb.send(new UpdateCommand({ TableName: T.calendar, Key: { mechanicUserId: c.mechanicUserId, calendarId: c.calendarId },
        UpdateExpression: "SET lastSyncAt = :t, lastError = :e", ConditionExpression: "attribute_exists(calendarId)",
        ExpressionAttributeValues: { ":t": at, ":e": "not_a_calendar" } })).catch(() => {});
      return { calendarId: c.calendarId, error: "not_a_calendar" };
    }
    const busy = blocks.slice(0, MAX_BLOCKS).map((b) => [b.s, b.e]);
    await ddb.send(new UpdateCommand({ TableName: T.calendar, Key: { mechanicUserId: c.mechanicUserId, calendarId: c.calendarId },
      UpdateExpression: "SET lastSyncAt = :t, lastOkAt = :t, busy = :b REMOVE lastError", ConditionExpression: "attribute_exists(calendarId)",
      ExpressionAttributeValues: { ":t": at, ":b": busy } })).catch(() => {});
    return { calendarId: c.calendarId, busy: busy.length };
  }

  async function add(profile, rawUrl, label, now) {
    const n = normalizeIcsUrl(rawUrl);
    if (n.error) return { http: 400, error: n.error, message: ERROR_TEXT[n.error] };
    const existing = await list(profile.mechanicUserId);
    if (existing.length >= MAX_CALENDARS) return { http: 409, error: "too_many_calendars", message: `Up to ${MAX_CALENDARS} calendars.` };
    if (existing.some((c) => c.url === n.url)) return { http: 409, error: "already_added", message: "That calendar is already added." };
    // Fetch first: a link that never worked is not saved.
    const got = await fetchIcs(n.url, fetchImpl);
    if (got.error && !["timeout", "fetch_failed"].includes(got.error)) return { http: 400, error: got.error, message: ERROR_TEXT[got.error] };
    const item = { mechanicUserId: profile.mechanicUserId, calendarId: `cal_${randomUUID()}`, url: n.url, provider: n.provider,
      label: (typeof label === "string" && label.trim().slice(0, 40)) || { google: "Google Calendar", apple: "Apple Calendar", microsoft: "Outlook" }[n.provider],
      addedAt: new Date(now).toISOString(), busy: [] };
    if (got.text) {
      const blocks = busyFromIcs(got.text, now - 86400000, now + HORIZON_DAYS * 86400000, profile.timeZone || "America/Los_Angeles");
      item.busy = blocks.slice(0, MAX_BLOCKS).map((b) => [b.s, b.e]);
      item.lastSyncAt = item.lastOkAt = item.addedAt;
    } else {
      item.lastSyncAt = item.addedAt;
      item.lastError = got.error;
    }
    await ddb.send(new PutCommand({ TableName: T.calendar, Item: item }));
    return { calendar: calendarView(item) };
  }

  async function remove(mechanicUserId, calendarId) {
    if (String(calendarId).startsWith("google_")) {
      const c = (await list(mechanicUserId)).find((x) => x.calendarId === calendarId);
      if (c?.tokenCt) {
        // Best effort: take our "Carsido jobs" calendar back out of their account, then revoke.
        try {
          const refreshToken = await kms.decrypt(c.tokenCt, kctx(mechanicUserId));
          const a = await G.refreshAccess(fetchImpl, { refreshToken, clientId: c.clientId });
          if (a.accessToken && c.jobsCalendarId) await G.deleteCalendar(fetchImpl, a.accessToken, c.jobsCalendarId);
          await G.revoke(fetchImpl, refreshToken);
        } catch {}
      }
    }
    const r = await ddb.send(new DeleteCommand({ TableName: T.calendar, Key: { mechanicUserId, calendarId }, ReturnValues: "ALL_OLD" }));
    return r.Attributes ? { removed: calendarId } : { http: 404, error: "not_found" };
  }

  /** Re-read the mechanic's calendars now (the app's "Refresh"), at most once a minute each. */
  async function syncMine(profile, now) {
    const tz = profile.timeZone || "America/Los_Angeles";
    const cals = await list(profile.mechanicUserId);
    const due = cals.filter((c) => !c.lastSyncAt || now - Date.parse(c.lastSyncAt) >= MIN);
    await Promise.all(due.map((c) => syncOne(c, tz, now)));
    return { calendars: (await list(profile.mechanicUserId)).map(calendarView) };
  }

  /**
   * EventBridge every 15 min: everything older than ~14 min, five at a time, oldest first.
   * Stops starting new batches when `msLeft()` gets low; whatever is left is still due
   * and goes first on the next run, so a big backlog drains across runs instead of
   * timing the Lambda out halfway through a batch.
   */
  async function sweep(now, getProfileTz, msLeft = () => Infinity) {
    const due = [];
    let ExclusiveStartKey;
    do {
      const r = await ddb.send(new ScanCommand({ TableName: T.calendar, ExclusiveStartKey }));
      for (const c of r.Items || []) if (!c.lastSyncAt || now - Date.parse(c.lastSyncAt) >= (SYNC_EVERY_MINUTES - 1) * MIN) due.push(c);
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    due.sort((a, b) => (a.lastSyncAt || "").localeCompare(b.lastSyncAt || ""));
    const tzCache = new Map();
    let ok = 0, failed = 0, deferred = 0;
    for (let i = 0; i < due.length; i += 5) {
      if (msLeft() < FETCH_TIMEOUT_MS * 2 + 2000) { deferred = due.length - i; break; }
      const res = await Promise.all(due.slice(i, i + 5).map(async (c) => {
        if (!tzCache.has(c.mechanicUserId)) tzCache.set(c.mechanicUserId, (await getProfileTz(c.mechanicUserId)) || "America/Los_Angeles");
        return syncOne(c, tzCache.get(c.mechanicUserId), now);
      }));
      for (const r of res) r.error ? failed++ : ok++;
    }
    return { due: due.length, ok, failed, deferred };
  }

  // ── export feed token ──
  async function feedToken(mechanicUserId, { rotate = false } = {}, now) {
    const r = await ddb.send(new GetCommand({ TableName: T.profile, Key: { mechanicUserId }, ProjectionExpression: "calendarFeedToken" }));
    if (r.Item?.calendarFeedToken && !rotate) return r.Item.calendarFeedToken;
    const token = randomBytes(24).toString("base64url");
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId },
      UpdateExpression: "SET calendarFeedToken = :k, calendarFeedTokenAt = :t", ConditionExpression: "attribute_exists(mechanicUserId)",
      ExpressionAttributeValues: { ":k": token, ":t": new Date(now).toISOString() } }));
    return token;
  }

  async function checkFeedToken(mechanicUserId, token) {
    if (typeof mechanicUserId !== "string" || typeof token !== "string" || token.length < 20 || token.length > 64) return false;
    const r = await ddb.send(new GetCommand({ TableName: T.profile, Key: { mechanicUserId }, ProjectionExpression: "calendarFeedToken" }));
    const want = r.Item?.calendarFeedToken;
    if (!want || want.length !== token.length) return false;
    return timingSafeEqual(Buffer.from(want), Buffer.from(token));
  }

  return { list, busyFor, add, remove, syncMine, sweep, feedToken, checkFeedToken, syncOne, connectGoogle };
}
