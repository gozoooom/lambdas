/**
 * Push to a mechanic's phones through the Expo push service (iOS + Android with
 * one integration; user's choice, Dec 21 2026). Expo holds the APNs/FCM
 * credentials, so no Apple key lives in AWS.
 *
 * NEVER BLOCKS OR FAILS A BOOKING. A push is best-effort: a 3-second budget, and
 * any error is logged and swallowed. The job is already in the mechanic's list;
 * the push only gets them to look sooner.
 *
 * LOCK-SCREEN PRIVACY. Push text shows the service and the time only: no customer
 * name, no address, no phone. The app fetches the details after the mechanic
 * opens it and is signed in.
 *
 * Tokens Expo reports as DeviceNotRegistered (app uninstalled, token rotated) are
 * removed from the profile so we stop sending to them.
 */
// SDK command classes are passed in, so this module loads (and is tested) without the SDK.

const EXPO_URL = "https://exp.host/--/api/v2/push/send";

export function formatLocalTime(isoTime, tz) {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz || "America/Los_Angeles", weekday: "short", hour: "numeric", minute: "2-digit",
    }).format(new Date(isoTime));
  } catch { return isoTime; }
}

/** Message text per kind. `label` is the service label from config. */
export function pushText(kind, p, tz) {
  const when = p.arrivalAt ? formatLocalTime(p.arrivalAt, tz) : "";
  switch (kind) {
    case "job_offer": return { title: "New job request", body: `${p.label} · arrive ${when}. Tap to accept or decline.`, data: { type: "offer", requestId: p.requestId } };
    case "job_booked": return { title: "Job booked", body: `${p.label} · arrive ${when}.`, data: { type: "job", jobId: p.jobId } };
    case "job_cancelled": return { title: "Job cancelled by the customer", body: `${p.label} · ${when}. It is off your schedule.`, data: { type: "job", jobId: p.jobId } };
    // Customer service requests (Dec 24 2026). Service + time only: never the address,
    // the customer's name or the ZIP on a lock screen.
    case "quote_request": return { title: "New quote request", body: `${p.label}. Tap to send a quote.`, data: { type: "quote_request", requestId: p.requestId } };
    case "quote_accepted": return { title: "Quote accepted", body: `${p.label} · arrive ${when}. It is on your schedule.`, data: { type: "quote_accepted", requestId: p.requestId, jobId: p.jobId } };
    case "customer_answered": return { title: "The customer answered", body: `${p.label}. Tap to read and quote.`, data: { type: "quote_request", requestId: p.requestId } };
    case "change_approved": return { title: "Extra work approved", body: `${p.label}. The customer approved your change.`, data: { type: "change_approved", jobId: p.jobId } };
    case "change_declined": return { title: "Extra work declined", body: `${p.label}. The customer declined your change.`, data: { type: "change_declined", jobId: p.jobId } };
    case "reschedule_requested": return { title: "Reschedule requested", body: `${p.label}. The customer asked for a new time.`, data: { type: "job", jobId: p.jobId } };
    // Round 3 (policy/reminders/reschedule): the caller builds its own text (no address, no prices).
    default: return p.text?.title ? { title: p.text.title, body: p.text.body || "", data: p.text.data || { type: kind } } : null;
  }
}

export function makePush({ ddb, T, GetCommand, UpdateCommand, fetchImpl = fetch }) {
  return async function pushToMechanic(mechanicUserId, kind, payload) {
    try {
      const r = await ddb.send(new GetCommand({ TableName: T.profile, Key: { mechanicUserId },
        ProjectionExpression: "devices, #tz", ExpressionAttributeNames: { "#tz": "timeZone" } })); // timeZone is a reserved word
      const devices = r.Item?.devices || {};
      const tokens = Object.keys(devices);
      if (!tokens.length) return { sent: 0, reason: "no_devices" };
      const msg = pushText(kind, payload, r.Item?.timeZone);
      if (!msg) return { sent: 0, reason: "no_template" };

      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 3000);
      let res;
      try {
        res = await fetchImpl(EXPO_URL, {
          method: "POST", signal: ctl.signal,
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(tokens.map((to) => ({
            to, sound: "default", priority: "high", channelId: "jobs", ...msg,
          }))),
        });
      } finally { clearTimeout(timer); }
      const body = await res.json().catch(() => ({}));
      const tickets = Array.isArray(body.data) ? body.data : [];
      const dead = tokens.filter((t, i) => tickets[i]?.details?.error === "DeviceNotRegistered");
      if (dead.length) {
        await ddb.send(new UpdateCommand({
          TableName: T.profile, Key: { mechanicUserId },
          UpdateExpression: `REMOVE ${dead.map((_, i) => `devices.#d${i}`).join(", ")}`,
          ExpressionAttributeNames: Object.fromEntries(dead.map((t, i) => [`#d${i}`, t])),
        })).catch(() => {});
      }
      const ok = tickets.filter((t) => t.status === "ok").length;
      console.log(JSON.stringify({ push: kind, mechanicUserId, sent: ok, of: tokens.length, removed: dead.length, http: res.status }));
      return { sent: ok, of: tokens.length, removed: dead.length };
    } catch (e) {
      console.warn(JSON.stringify({ push: kind, mechanicUserId, error: e.name === "AbortError" ? "timeout" : e.message }));
      return { sent: 0, error: e.message };
    }
  };
}
