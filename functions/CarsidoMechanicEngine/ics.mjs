/**
 * Minimal iCalendar (RFC 5545) reader + writer. Pure, unit-tested, no deps.
 *
 * READ: busy blocks from a mechanic's own calendar feed (Google / Outlook / iCloud
 * "secret iCal address"). Only WHEN they are busy is kept: never titles,
 * attendees or locations, so a personal calendar never leaks into Carsido.
 * Handles: line folding, UTC / TZID / floating / all-day times, DTEND or DURATION,
 * RRULE (DAILY, WEEKLY with BYDAY, MONTHLY by day-of-month, YEARLY; INTERVAL, COUNT,
 * UNTIL), EXDATE, RECURRENCE-ID overrides, TRANSP:TRANSPARENT and
 * STATUS:CANCELLED (both = not busy).
 *
 * WRITE: a feed of the mechanic's Carsido jobs to subscribe to in any calendar app.
 */
import { zonedToUtc, localParts } from "./tz.mjs";

const DAY = 86400000;

function unfold(text) {
  return text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
}

function parseLine(line) {
  const i = line.indexOf(":");
  if (i < 0) return null;
  const left = line.slice(0, i), value = line.slice(i + 1);
  const [name, ...params] = left.split(";");
  const p = {};
  for (const kv of params) { const [k, v] = kv.split("="); if (k && v) p[k.toUpperCase()] = v.replace(/^"|"$/g, ""); }
  return { name: name.toUpperCase(), params: p, value };
}

/** -> { ms, allDay } or null. Floating times use the fallback zone. */
export function parseDate(value, params = {}, fallbackTz = "America/Los_Angeles") {
  const v = value.trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m || params.VALUE === "DATE") {
    m = m || /^(\d{4})(\d{2})(\d{2})/.exec(v);
    if (!m) return null;
    return { ms: zonedToUtc(`${m[1]}-${m[2]}-${m[3]}`, "00:00", params.TZID || fallbackTz), allDay: true, date: `${m[1]}-${m[2]}-${m[3]}` };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (z) return { ms: Date.UTC(+y, +mo - 1, +d, +h, +mi, +s), allDay: false };
  let tz = params.TZID || fallbackTz;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { tz = fallbackTz; } // Windows zone names etc.
  return { ms: zonedToUtc(`${y}-${mo}-${d}`, `${h}:${mi}`, tz) + Number(s) * 1000, allDay: false };
}

export function parseDuration(v) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return null;
  const ms = ((+m[2] || 0) * 7 * DAY) + ((+m[3] || 0) * DAY) + ((+m[4] || 0) * 3600000) + ((+m[5] || 0) * 60000) + ((+m[6] || 0) * 1000);
  return m[1] === "-" ? -ms : ms;
}

const WD = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/**
 * Occurrence starts of a recurring event inside [from, to). Steps in the event's
 * own zone so "every Tuesday 9:00" stays 9:00 across DST.
 */
export function expandRRule(rule, startMs, tz, from, to, maxCount = 500) {
  const r = Object.fromEntries(rule.split(";").map((kv) => kv.split("=")));
  const freq = r.FREQ, interval = Math.max(1, Number(r.INTERVAL) || 1);
  const count = r.COUNT ? Number(r.COUNT) : Infinity;
  const until = r.UNTIL ? parseDate(r.UNTIL, {}, tz)?.ms : Infinity;
  const lp = localParts(startMs, tz);
  const hhmm = `${String(lp.h).padStart(2, "0")}:${String(lp.mi).padStart(2, "0")}`;
  const startDay = Date.UTC(lp.y, lp.mo - 1, lp.d); // calendar date as a UTC midnight, for day arithmetic
  const at = (dayUtc) => {
    const d = new Date(dayUtc);
    return zonedToUtc(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`, hhmm, tz) + lp.s * 1000;
  };
  const out = [];
  let n = 0;
  const push = (t) => {
    if (t < startMs) return true;
    n++;
    if (n > count || t > until) return false;
    if (t >= from && t < to) out.push(t);
    return t < to && out.length < maxCount;
  };
  const horizon = to + DAY;

  if (freq === "DAILY") {
    for (let day = startDay; at(day) < horizon; day += interval * DAY) if (!push(at(day))) break;
  } else if (freq === "WEEKLY") {
    const days = (r.BYDAY ? r.BYDAY.split(",").map((x) => WD[x.slice(-2)]) : [new Date(startDay).getUTCDay()]).sort();
    const weekStart = startDay - new Date(startDay).getUTCDay() * DAY;
    outer: for (let w = weekStart; at(w) < horizon; w += interval * 7 * DAY) {
      for (const wd of days) if (!push(at(w + wd * DAY))) break outer;
    }
  } else if (freq === "MONTHLY") {
    const sd = new Date(startDay);
    for (let k = 0; ; k += interval) {
      const d = Date.UTC(sd.getUTCFullYear(), sd.getUTCMonth() + k, sd.getUTCDate());
      if (new Date(d).getUTCDate() !== sd.getUTCDate()) continue; // e.g. the 31st in a short month
      if (at(d) >= horizon || !push(at(d))) break;
    }
  } else if (freq === "YEARLY") {
    const sd = new Date(startDay);
    for (let k = 0; ; k += interval) {
      const d = Date.UTC(sd.getUTCFullYear() + k, sd.getUTCMonth(), sd.getUTCDate());
      if (at(d) >= horizon || !push(at(d))) break;
    }
  }
  return out;
}

/**
 * Busy blocks in [from, to) from an .ics text. Returns sorted, merged
 * [{ s, e }] in ms. `fallbackTz` = the mechanic's zone (for floating times).
 */
export function busyFromIcs(text, from, to, fallbackTz = "America/Los_Angeles") {
  const lines = unfold(text);
  const events = [];
  let cur = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = { exdates: [] }; continue; }
    if (line === "END:VEVENT") { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === "DTSTART") { cur.start = parseDate(p.value, p.params, fallbackTz); cur.tz = p.params.TZID || fallbackTz; }
    else if (p.name === "DTEND") cur.end = parseDate(p.value, p.params, fallbackTz);
    else if (p.name === "DURATION") cur.duration = parseDuration(p.value);
    else if (p.name === "RRULE") cur.rrule = p.value;
    else if (p.name === "EXDATE") for (const v of p.value.split(",")) { const d = parseDate(v, p.params, fallbackTz); if (d) cur.exdates.push(d.ms); }
    else if (p.name === "RECURRENCE-ID") cur.recurrenceId = parseDate(p.value, p.params, fallbackTz)?.ms;
    else if (p.name === "UID") cur.uid = p.value;
    else if (p.name === "TRANSP") cur.transparent = p.value.trim().toUpperCase() === "TRANSPARENT";
    else if (p.name === "STATUS") cur.cancelled = p.value.trim().toUpperCase() === "CANCELLED";
  }

  // Instances replaced by a RECURRENCE-ID override are dropped from the series.
  const overridden = new Map();
  for (const e of events) if (e.recurrenceId != null && e.uid) {
    if (!overridden.has(e.uid)) overridden.set(e.uid, new Set());
    overridden.get(e.uid).add(e.recurrenceId);
  }

  const blocks = [];
  for (const e of events) {
    if (!e.start) continue;
    const len = e.end ? e.end.ms - e.start.ms : e.duration ?? (e.start.allDay ? DAY : 0);
    if (len <= 0 || e.transparent || e.cancelled) continue;
    const starts = e.rrule && e.recurrenceId == null
      ? expandRRule(e.rrule, e.start.ms, e.tz, from - len, to)
      : [e.start.ms];
    const skip = new Set([...(e.exdates || []), ...(e.uid && e.recurrenceId == null ? overridden.get(e.uid) || [] : [])]);
    for (const s of starts) {
      if (skip.has(s)) continue;
      const end = s + len;
      if (end > from && s < to) blocks.push({ s: Math.max(s, from), e: Math.min(end, to) });
    }
  }
  blocks.sort((a, b) => a.s - b.s);
  const merged = [];
  for (const b of blocks) {
    const last = merged[merged.length - 1];
    if (last && b.s <= last.e) last.e = Math.max(last.e, b.e);
    else merged.push({ ...b });
  }
  return merged;
}

// ── writer ─────────────────────────────────────────────────────────────────
const esc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
function fold(line) {
  const out = [];
  let rest = line;
  while (rest.length > 74) { out.push(rest.slice(0, 74)); rest = " " + rest.slice(74); }
  out.push(rest);
  return out.join("\r\n");
}

/**
 * A subscribable feed of Carsido jobs. Shows the service, time and job address
 * (the mechanic needs it to drive there) but never the customer's name or id.
 */
export function jobsToIcs(jobs, labels, { calName = "Carsido jobs", now = Date.now() } = {}) {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Carsido//Mechanic jobs//EN", "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH", `X-WR-CALNAME:${esc(calName)}`, "REFRESH-INTERVAL;VALUE=DURATION:PT15M", "X-PUBLISHED-TTL:PT15M"];
  for (const j of jobs) {
    const label = labels[j.serviceType] || j.serviceType;
    lines.push("BEGIN:VEVENT", `UID:${j.jobId}@carsido`, `DTSTAMP:${stamp(now)}`,
      `DTSTART:${stamp(Date.parse(j.startAt))}`, `DTEND:${stamp(Date.parse(j.endAt))}`,
      `SUMMARY:${esc(`Carsido: ${label}${j.status === "cancelled" ? " (cancelled)" : ""}`)}`,
      ...(j.addressLabel ? [`LOCATION:${esc(j.addressLabel)}`] : []),
      `DESCRIPTION:${esc(`Arrival window ${new Date(j.windowStart).toISOString()} to ${new Date(j.windowEnd).toISOString()}. Open the Carsido app for details.`)}`,
      `STATUS:${j.status === "cancelled" ? "CANCELLED" : "CONFIRMED"}`, "TRANSP:OPAQUE", "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

/** Only calendar providers' own hosts may be fetched (no SSRF via a pasted URL). */
export const ALLOWED_ICS_HOSTS = [
  /^calendar\.google\.com$/,
  /^outlook\.office365\.com$/, /^outlook\.live\.com$/, /^outlook\.office\.com$/,
  /^p\d+-caldav\.icloud\.com$/, /^p\d+-calendars\.icloud\.com$/, /^caldav\.icloud\.com$/,
];

export function normalizeIcsUrl(input) {
  let s = String(input || "").trim();
  if (s.startsWith("webcal://")) s = "https://" + s.slice(9);
  let u;
  try { u = new URL(s); } catch { return { error: "not_a_url" }; }
  if (u.protocol !== "https:") return { error: "https_only" };
  if (u.username || u.password || (u.port && u.port !== "443")) return { error: "not_allowed" };
  if (!ALLOWED_ICS_HOSTS.some((re) => re.test(u.hostname))) return { error: "unsupported_provider" };
  const provider = u.hostname.includes("google") ? "google" : u.hostname.includes("icloud") ? "apple" : "microsoft";
  return { url: u.toString(), provider };
}
