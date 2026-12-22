/**
 * Wall-clock <-> UTC in a named time zone, with no dependencies.
 *
 * A mechanic's open hours are wall-clock ("08:00–17:00 in America/Los_Angeles")
 * and must stay that way across DST, so they are stored as local strings and
 * converted per day, never stored as UTC offsets.
 */

const fmtCache = new Map();
function fmt(tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
    }));
  }
  return fmtCache.get(tz);
}

/** Local parts of a UTC instant: { date:"YYYY-MM-DD", weekday:"mon", minutes } */
export function localParts(ms, tz) {
  const p = Object.fromEntries(fmt(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    weekday: p.weekday.slice(0, 3).toLowerCase(),
    minutes: Number(p.hour) * 60 + Number(p.minute),
    y: Number(p.year), mo: Number(p.month), d: Number(p.day),
    h: Number(p.hour), mi: Number(p.minute), s: Number(p.second),
  };
}

function offsetMs(ms, tz) {
  const p = localParts(ms, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** UTC ms of local "YYYY-MM-DD" + "HH:MM" in tz (DST-safe; two passes). */
export function zonedToUtc(date, hhmm, tz) {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = hhmm.split(":").map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess - offsetMs(guess, tz);
  t = guess - offsetMs(t, tz);
  return t;
}

export function isValidTimeZone(tz) {
  try { fmt(tz); return true; } catch { return false; }
}
