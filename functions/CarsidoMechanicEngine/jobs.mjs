/**
 * Pure rules for bookings and jobs: no I/O, unit-tested.
 */

/** Job status machine. A job only moves forward; cancel is allowed until work starts. */
export const JOB_TRANSITIONS = {
  booked: ["en_route", "cancelled"],
  en_route: ["arrived", "cancelled"],
  arrived: ["in_progress", "cancelled"],
  in_progress: ["completed"],
  completed: [],
  cancelled: [],
};

export function canTransition(from, to) {
  return (JOB_TRANSITIONS[from] || []).includes(to);
}

/** Request status. `offered` and `needs_choice` are the only non-final waiting states. */
export const REQUEST_FINAL = new Set(["booked", "no_match", "cancelled"]);

/**
 * Validate a customer's booking request against config. Returns { request, errors }.
 * The window is an ARRIVAL window: the customer picks when the mechanic arrives, not
 * which mechanic.
 */
export function validateBookingRequest(input, config, now) {
  const errors = [];
  const eng = config.engine, services = config.services;
  const r = input || {};
  const service = services[r.serviceType];
  if (!service) errors.push(`serviceType: one of ${Object.keys(services).join(", ")}`);
  const loc = r.location;
  if (!loc || typeof loc.lat !== "number" || typeof loc.lng !== "number" || Math.abs(loc.lat) > 90 || Math.abs(loc.lng) > 180) {
    errors.push("location: {lat, lng}");
  }
  const ws = Date.parse(r.windowStart), we = Date.parse(r.windowEnd);
  if (!(ws < we)) errors.push("windowStart < windowEnd (ISO times)");
  else {
    const len = (we - ws) / 60000;
    if (len < (eng.minWindowMinutes ?? 30)) errors.push(`window at least ${eng.minWindowMinutes ?? 30} minutes`);
    if (len > (eng.maxWindowHours ?? 8) * 60) errors.push(`window at most ${eng.maxWindowHours ?? 8} hours`);
    if (we <= now) errors.push("window is in the past");
    if (ws > now + (eng.maxDaysAhead ?? 30) * 86400000) errors.push(`at most ${eng.maxDaysAhead ?? 30} days ahead`);
  }
  if (r.ifPreferredUnavailable !== undefined && !["ask", "someone_now", "wait"].includes(r.ifPreferredUnavailable)) {
    errors.push('ifPreferredUnavailable: "ask" | "someone_now" | "wait"');
  }
  const clean = {
    serviceType: r.serviceType,
    vehicleType: typeof r.vehicleType === "string" ? r.vehicleType.slice(0, 30).toLowerCase() : undefined,
    location: loc ? { lat: loc.lat, lng: loc.lng } : undefined,
    addressLabel: typeof r.addressLabel === "string" ? r.addressLabel.slice(0, 200) : undefined,
    windowStart: Number.isFinite(ws) ? new Date(ws).toISOString() : undefined,
    windowEnd: Number.isFinite(we) ? new Date(we).toISOString() : undefined,
    notes: typeof r.notes === "string" ? r.notes.slice(0, 1000) : undefined,
    preferredMechanicUserId: typeof r.preferredMechanicUserId === "string" ? r.preferredMechanicUserId.slice(0, 80) : undefined,
    neverMatchMechanicIds: Array.isArray(r.neverMatchMechanicIds) ? r.neverMatchMechanicIds.slice(0, 200).map(String) : undefined,
    customerHistory: r.customerHistory && typeof r.customerHistory === "object" ? r.customerHistory : undefined,
    ifPreferredUnavailable: r.ifPreferredUnavailable || "ask",
  };
  return { request: clean, errors };
}

/**
 * What to do with a match result in this dispatch round.
 *   round      0-based count of mechanics already tried
 *   result     engine.match() output
 *   policy     request.ifPreferredUnavailable
 * Returns one of:
 *   { kind: "needs_choice", preferred }  customer decides: wait for preferred or someone now
 *   { kind: "waiting_for_preferred" }    customer chose to wait (re-tried when they ask again)
 *   { kind: "no_match", reason }
 *   { kind: "book", match }              instant-book mechanic: create the job now
 *   { kind: "offer", match }             confirm-mode mechanic: offer with a deadline
 */
/**
 * Reasons that mean the preferred mechanic could never do THIS job (wrong service,
 * out of area, blocked). Waiting would not help, so the preference is ignored
 * instead of asking the customer. Only timing reasons (off duty, busy, can't make
 * the window) ask "wait for them, or someone now?".
 */
const PREFERENCE_IRRELEVANT = new Set(["missing_capability", "capability_not_verified", "capability_paused",
  "vehicle_type", "missing_tools", "outside_service_area", "never_match", "no_home_base", "plan_job_cap"]);

export function nextStep(round, result, policy, maxRounds) {
  if (result.error) return { kind: "no_match", reason: result.error };
  const pref = result.preferred;
  const prefMatters = pref && !pref.available && !PREFERENCE_IRRELEVANT.has(pref.reason) && !String(pref.reason).startsWith("standing_");
  if (round === 0 && prefMatters) {
    if (policy === "wait") return { kind: "waiting_for_preferred", preferred: result.preferred };
    if (policy !== "someone_now") return { kind: "needs_choice", preferred: result.preferred };
  }
  if (round >= maxRounds) return { kind: "no_match", reason: "max_offer_rounds" };
  const m = result.matches?.[0];
  if (!m) return { kind: "no_match", reason: "no_mechanic_on_time" };
  return m.bookingMode === "instant" ? { kind: "book", match: m } : { kind: "offer", match: m };
}

/**
 * Merge what we know about the customer into their request: pairs that must never
 * be matched again, their history with each mechanic (ranking), and their
 * preferred mechanic (set automatically when they rated mechanic AND work highly).
 * An explicit preferredMechanicUserId on the request wins; "someone_now" skips it.
 */
export function withCustomerContext(request, ctx) {
  if (!ctx) return request;
  const never = [...new Set([...(request.neverMatchMechanicIds || []), ...(ctx.neverMatchMechanicIds || [])])];
  const preferred = request.preferredMechanicUserId
    || (request.ifPreferredUnavailable !== "someone_now" && ctx.preferredMechanicUserId && !never.includes(ctx.preferredMechanicUserId)
      ? ctx.preferredMechanicUserId : undefined);
  return {
    ...request,
    neverMatchMechanicIds: never.length ? never : undefined,
    customerHistory: { ...(ctx.customerHistory || {}), ...(request.customerHistory || {}) },
    preferredMechanicUserId: preferred,
  };
}
