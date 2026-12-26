/**
 * Matching engine v1: pure functions, no I/O. The Lambda loads the rows; this
 * decides. Kept pure so every rule is unit-tested and every outcome is explained.
 *
 * Order (user, Dec 18 + Dec 20 2026):
 *   1. HARD FILTERS, capability first and strictest: standing, taking jobs,
 *      never-match pairs, capability (verified for safety-critical work),
 *      vehicle type, tools, plan job cap, service area.
 *   2. ON-TIME CHECK: from where the mechanic will be (previous job, live
 *      location while the app is open, or home base with a bigger margin),
 *      plus their typical time for this service, plus their gap, plus drive time,
 *      the mechanic must reach the customer's window with margin AND must not make
 *      their next customer late. Only mechanics who pass are ever pushed.
 *   3. PREFERRED MECHANIC: a customer who rated a mechanic and the service highly
 *      gets that mechanic first when they pass the on-time check; otherwise the
 *      result says so and the customer chooses between waiting and someone now.
 *   4. RANKING: fixed, explainable, compared key by key in config order.
 */
import { localParts, zonedToUtc } from "./tz.mjs";

const MIN = 60_000;

export function haversineMiles(a, b) {
  const R = 3958.8, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Drive minutes. "estimate" only, until a traffic-aware provider is configured. */
export function driveMinutes(a, b, dt) {
  if (!a || !b) return null;
  const miles = haversineMiles(a, b) * (dt.roadFactor ?? 1.35);
  return Math.max(dt.minMinutes ?? 5, Math.ceil((miles / (dt.avgSpeedMph || 25)) * 60));
}

const isLoc = (l) => l && Number.isFinite(l.lat) && Number.isFinite(l.lng);
const ceilTo = (t, minutes) => Math.ceil(t / (minutes * MIN)) * minutes * MIN;

function workingWindow(profile, t) {
  const tz = profile.timeZone || "America/Los_Angeles";
  const lp = localParts(t, tz);
  const ranges = profile.weeklyHours?.[lp.weekday] || [];
  return ranges.map(([o, c]) => [zonedToUtc(lp.date, o, tz), zonedToUtc(lp.date, c, tz)]);
}

/** Hard filters. Returns a reason string, or null when the mechanic passes. */
export function hardFilter(c, request, service, config) {
  const p = c.profile, eng = config.engine;
  if ((p.standing || "active") !== "active") return `standing_${p.standing}`;
  if (!p.takingJobs) return "not_taking_jobs";
  if ((request.neverMatchMechanicIds || []).includes(p.mechanicUserId)) return "never_match";
  if ((request.excludeMechanicIds || []).includes(p.mechanicUserId)) return "already_tried";
  // A multi-service request (combineServices) must pass every part.
  for (const part of service.parts || [service]) {
    // STATE LAW before skill: the class must be open for this mechanic's service state,
    // credentials and background check (onboarding.mjs eligibility(), stored on the profile).
    if (part.serviceClass && !(p.eligibleClasses || []).includes(part.serviceClass)) return "not_eligible_in_state";
    const cap = p.capabilities?.[part.capability];
    if (!cap) return "missing_capability";
    if (cap.status === "paused") return "capability_paused";
    if (part.requiresVerified && cap.status !== "verified") return "capability_not_verified";
  }
  if (request.vehicleType && Array.isArray(p.vehicleTypes) && p.vehicleTypes.length
      && !p.vehicleTypes.includes(request.vehicleType)) return "vehicle_type";
  if ((service.tools || []).some((t) => !(p.tools || []).includes(t))) return "missing_tools";
  if (c.plan?.atJobCap) return "plan_job_cap";
  const area = c.area || effectiveArea(p, c.listing, eng);
  if (!area.center) return "no_home_base";
  if (haversineMiles(area.center, request.location) > area.radiusMiles) return "outside_service_area";
  return null;
}

const KM_PER_MI = 1.609344;
const round1 = (x) => Math.round(x * 10) / 10;

/**
 * ONE SERVICE AREA (owner decision, Dec 26 2026). The shop listing's mobile service area
 * (ZoooomMasterMechanic: isMobileService, serviceRadius + serviceRadiusUnit, pin
 * serviceAreaLatitude/Longitude, else the listing's latitude/longitude) is where the
 * mechanic works, and is what customers see. Returns it in miles, or null when the
 * listing has no usable area (not mobile, no radius, or no pin).
 */
export function listingArea(shop) {
  if (!shop || !(shop.isMobileService || shop.mobile)) return null;
  const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
  const pinned = isLoc({ lat: num(shop.serviceAreaLatitude), lng: num(shop.serviceAreaLongitude) });
  const center = pinned
    ? { lat: num(shop.serviceAreaLatitude), lng: num(shop.serviceAreaLongitude) }
    : { lat: num(shop.latitude), lng: num(shop.longitude) };
  const radius = num(shop.serviceRadius);
  if (!isLoc(center) || !(radius > 0)) return null;
  const unit = String(shop.serviceRadiusUnit || "miles").toLowerCase() === "km" ? "km" : "miles";
  const label = (typeof shop.mobileServiceAddress === "string" && shop.mobileServiceAddress.trim())
    || [shop.city, shop.state].filter(Boolean).join(", ") || null;
  return {
    center: { ...center, label }, radius, unit, pinned,
    radiusMiles: round1(unit === "km" ? radius / KM_PER_MI : radius),
  };
}

/**
 * The area matching uses. The listing's area wins; the mechanic's jobs setting
 * jobsRadiusLimitMiles is only an optional TIGHTER limit ("only send me jobs within N
 * miles"), never wider than the listing. With no listing area, the old jobs-setting
 * homeBase + serviceRadiusMiles still work (so existing mechanics keep matching).
 *   -> { source: "shop_listing" | "jobs_setting" | "none", center, radiusMiles, listingRadiusMiles, limitMiles }
 */
export function effectiveArea(p, listing, eng = {}) {
  const lim = Number(p?.jobsRadiusLimitMiles);
  const limit = Number.isFinite(lim) && lim > 0 ? lim : null;
  if (listing) {
    const limitMiles = limit != null && limit < listing.radiusMiles ? limit : null;
    return { source: "shop_listing", center: listing.center, radiusMiles: limitMiles ?? listing.radiusMiles,
      listingRadiusMiles: listing.radiusMiles, listingRadius: listing.radius, listingRadiusUnit: listing.unit,
      pinned: listing.pinned, limitMiles };
  }
  if (isLoc(p?.homeBase)) {
    const base = p.serviceRadiusMiles ?? eng.defaultServiceRadiusMiles ?? 20;
    const limitMiles = limit != null && limit < base ? limit : null;
    return { source: "jobs_setting", center: p.homeBase, radiusMiles: limitMiles ?? base,
      listingRadiusMiles: null, limitMiles };
  }
  return { source: "none", center: null, radiusMiles: null, listingRadiusMiles: null, limitMiles: limit };
}

/** Where a mechanic starts from when there is no previous job or live location. */
function homeOf(c) {
  if (isLoc(c.profile.homeBase)) return c.profile.homeBase;
  const a = c.area || (c.listing ? { center: c.listing.center } : null);
  return a && isLoc(a.center) ? a.center : null;
}

/**
 * On-time check. Finds the earliest arrival inside the customer's window that
 * this mechanic can actually make, or returns the reason they cannot.
 */
export function onTimeCheck(c, request, service, config, now) {
  const p = c.profile, eng = config.engine, dt = eng.driveTime;
  const winStart = Date.parse(request.windowStart), winEnd = Date.parse(request.windowEnd);
  const duration = (service.parts
    ? service.parts.reduce((sum, part) => sum + (p.typicalMinutes?.[part.key] ?? part.typicalMinutes), 0)
    : (p.typicalMinutes?.[request.serviceType] ?? service.typicalMinutes)) * MIN;
  const gap = (p.gapMinutes ?? eng.defaultGapMinutes) * MIN;
  const dailyLimit = p.dailyJobLimit ?? eng.defaultDailyJobLimit;
  const tz = p.timeZone || "America/Los_Angeles";
  const cust = request.location;
  const home = homeOf(c);

  const live = isLoc(p.lastLocation) && p.locationConsent
    && now - Date.parse(p.lastLocation.at) <= eng.locationFreshMinutes * MIN ? p.lastLocation : null;

  const jobs = (c.jobs || []).filter((j) => j.status !== "cancelled")
    .map((j) => ({ ...j, s: Date.parse(j.startAt), e: Date.parse(j.endAt) }))
    .sort((a, b) => a.s - b.s);
  const busy = (c.busy || []).map((b) => ({ s: Date.parse(b.startAt), e: Date.parse(b.endAt), busy: true }));
  const commitments = [...jobs, ...busy].sort((a, b) => a.s - b.s);

  // Where is the mechanic coming from, and from when, for an arrival at t?
  function origin(t) {
    const prev = [...jobs].reverse().find((j) => j.e <= t);
    const sameDay = prev && localParts(prev.e, tz).date === localParts(t, tz).date;
    if (sameDay && isLoc(prev.location)) {
      return { loc: prev.location, freeAt: Math.max(now, prev.e + gap), from: "previous_job", extraMargin: 0, prevJobId: prev.jobId };
    }
    if (live && t - now < 3 * 60 * MIN) {
      return { loc: live, freeAt: now, from: "live_location", extraMargin: 0 };
    }
    return { loc: home, freeAt: now, from: "home_base",
      extraMargin: live ? 0 : eng.noLocationExtraMarginMinutes * MIN };
  }

  let lastReason = "no_time_in_window";
  function feasible(t) {
    if (t < winStart || t > winEnd) return (lastReason = "outside_window", null);
    const end = t + duration;
    const ww = workingWindow(p, t);
    if (!ww.some(([o, cl]) => t >= o && end <= cl)) return (lastReason = "outside_open_hours", null);

    const o = origin(t);
    const driveIn = driveMinutes(o.loc, cust, dt) * MIN;
    const margin = eng.onTimeMarginMinutes * MIN + o.extraMargin;
    if (o.freeAt + driveIn + margin > t) return (lastReason = "cannot_arrive_in_time", null);

    // Nothing may overlap the trip there or the job itself.
    if (commitments.some((x) => x.s < end + gap && x.e > t - driveIn)) return (lastReason = "calendar_conflict", null);

    // Must not make the next customer late.
    const next = commitments.find((x) => x.s >= end);
    let driveOut = 0;
    if (next) {
      driveOut = next.busy || !isLoc(next.location) ? 0 : driveMinutes(cust, next.location, dt) * MIN;
      if (end + gap + driveOut + (next.busy ? 0 : eng.onTimeMarginMinutes * MIN) > next.s) {
        return (lastReason = "would_make_next_job_late", null);
      }
    }

    const day = localParts(t, tz).date;
    if (jobs.filter((j) => localParts(j.s, tz).date === day).length >= dailyLimit) {
      return (lastReason = "daily_limit", null);
    }

    const direct = next && !next.busy && isLoc(next.location) ? driveMinutes(o.loc, next.location, dt) * MIN : 0;
    const extraDrive = next && !next.busy && isLoc(next.location) ? driveIn + driveOut - direct : driveIn;
    return {
      arrivalAt: new Date(t).toISOString(),
      endAt: new Date(end).toISOString(),
      origin: o.from,
      driveMinutes: Math.round(driveIn / MIN),
      extraDriveMinutes: Math.max(0, Math.round(extraDrive / MIN)),
      marginMinutes: Math.round(margin / MIN),
      nextJobId: next?.jobId || null,
    };
  }

  // Candidate arrivals: the window start, each opening time, and the first moment
  // reachable from every possible origin. The earliest feasible one wins.
  const cands = new Set([winStart]);
  for (const [o] of workingWindow(p, winStart)) cands.add(o);
  for (const [o] of workingWindow(p, winEnd)) cands.add(o);
  for (const j of jobs) {
    const d = driveMinutes(j.location, cust, dt);
    if (d != null) cands.add(j.e + gap + d * MIN + eng.onTimeMarginMinutes * MIN);
  }
  for (const b of busy) cands.add(b.e + gap);
  for (const loc of [live, home]) {
    const d = driveMinutes(loc, cust, dt);
    if (d != null) {
      const extra = loc === live ? 0 : (live ? 0 : eng.noLocationExtraMarginMinutes * MIN);
      cands.add(now + d * MIN + eng.onTimeMarginMinutes * MIN + extra);
    }
  }
  const sorted = [...cands].map((t) => ceilTo(t, 5)).filter((t) => t >= winStart && t <= winEnd).sort((a, b) => a - b);
  if (!sorted.length) return { ok: false, reason: winEnd < now ? "window_in_past" : "cannot_arrive_in_time" };
  for (const t of sorted) {
    const r = feasible(t);
    if (r) return { ok: true, ...r };
  }
  return { ok: false, reason: lastReason };
}

/** Lower is better for every key. */
function rankKeys(m, request, config, opts) {
  const eng = config.engine;
  const s = m.profile.stats || {};
  const d = eng.newMechanicDefaults || {};
  const winStart = Date.parse(request.windowStart);
  const bucket = (eng.arrivalBucketMinutes || 15) * MIN;
  return {
    preferred: m.profile.mechanicUserId === request.preferredMechanicUserId ? 0 : 1,
    earliestArrival: Math.floor((Date.parse(m.arrivalAt) - winStart) / bucket),
    extraDrive: Math.round(m.extraDriveMinutes / 5),
    serviceHistory: -((request.customerHistory || {})[m.profile.mechanicUserId] || 0),
    serviceSkill: -Math.floor(Math.min(s.byService?.[request.serviceType] ?? 0, 50) / 5),
    rating: -Math.round((s.rating ?? d.rating ?? 4.5) * 10),
    onTimeRate: -Math.round((s.onTimeRate ?? d.onTimeRate ?? 0.9) * 20),
    replyRate: -Math.round((s.replyRate ?? d.replyRate ?? 0.9) * 20),
    fairShare: m.jobsLast7Days ?? 0,
    proTieBreaker: opts.proTieBreaker && ["pro", "shop"].includes(m.plan?.tier) ? 0 : 1,
  };
}

/**
 * @param request   { serviceType, vehicleType?, location:{lat,lng}, windowStart, windowEnd,
 *                    preferredMechanicUserId?, neverMatchMechanicIds?, customerHistory? }
 * @param candidates [{ profile, jobs, busy, plan, jobsLast7Days, listing? }]  listing = listingArea(shop row)
 * @param config    { engine, services } values
 */
/**
 * Several catalog services done in ONE visit (customer service requests, Dec 24 2026).
 * A mechanic must pass the state-law class + capability gate of EVERY part; the visit
 * takes the sum of the parts' typical minutes; tools are the union. One service = itself.
 */
export function combineServices(services, keys) {
  const uniq = [...new Set(keys || [])];
  const parts = uniq.map((k) => (services?.[k] ? { key: k, ...services[k] } : null));
  if (!parts.length || parts.some((x) => !x)) return null;
  if (parts.length === 1) return services[uniq[0]];
  return {
    label: parts.map((x) => x.label).join(" + "), parts,
    capability: parts[0].capability, requiresVerified: parts.some((x) => x.requiresVerified),
    typicalMinutes: parts.reduce((sum, x) => sum + x.typicalMinutes, 0),
    tools: [...new Set(parts.flatMap((x) => x.tools || []))],
    vehicleTypes: parts.find((x) => x.vehicleTypes)?.vehicleTypes,
  };
}

export function match(request, candidates, config, now, opts = {}) {
  const service = Array.isArray(request.serviceTypes) && request.serviceTypes.length > 1
    ? combineServices(config.services, request.serviceTypes)
    : config.services?.[request.serviceType];
  if (!service) return { error: "unknown_service", serviceType: request.serviceType };
  if (!isLoc(request.location)) return { error: "location_required" };
  const ws = Date.parse(request.windowStart), we = Date.parse(request.windowEnd);
  if (!(ws < we)) return { error: "bad_window" };
  if (service.vehicleTypes && request.vehicleType && !service.vehicleTypes.includes(request.vehicleType)) {
    return { error: "service_not_for_vehicle_type" };
  }

  const passed = [], rejected = [];
  for (const c of candidates) {
    const id = c.profile.mechanicUserId;
    const why = hardFilter(c, request, service, config);
    if (why) { rejected.push({ mechanicUserId: id, stage: "filter", reason: why }); continue; }
    const t = onTimeCheck(c, request, service, config, now);
    if (!t.ok) { rejected.push({ mechanicUserId: id, stage: "on_time", reason: t.reason }); continue; }
    passed.push({ ...c, ...t });
  }

  const order = config.engine.rankingOrder;
  for (const m of passed) m.keys = rankKeys(m, request, config, opts);
  passed.sort((a, b) => {
    for (const k of order) if (a.keys[k] !== b.keys[k]) return a.keys[k] - b.keys[k];
    return a.profile.mechanicUserId < b.profile.mechanicUserId ? -1 : 1; // stable, deterministic
  });

  let preferred = null;
  if (request.preferredMechanicUserId) {
    const hit = passed.find((m) => m.profile.mechanicUserId === request.preferredMechanicUserId);
    const miss = rejected.find((r) => r.mechanicUserId === request.preferredMechanicUserId);
    preferred = hit
      ? { mechanicUserId: hit.profile.mechanicUserId, available: true }
      : { mechanicUserId: request.preferredMechanicUserId, available: false,
          reason: miss?.reason || "not_available", customerChoice: ["wait_for_preferred", "someone_now"] };
  }

  const matches = passed.slice(0, config.engine.maxCandidates || 5).map((m, i) => ({
    rank: i + 1,
    mechanicUserId: m.profile.mechanicUserId,
    masterMechanicId: m.profile.masterMechanicId,
    bookingMode: m.profile.bookingMode || "confirm",
    arrivalAt: m.arrivalAt,
    endAt: m.endAt,
    driveMinutes: m.driveMinutes,
    extraDriveMinutes: m.extraDriveMinutes,
    origin: m.origin,
    areaSource: (m.area || effectiveArea(m.profile, m.listing, config.engine)).source,
    explain: Object.fromEntries(order.map((k) => [k, m.keys[k]])),
  }));

  return {
    serviceType: request.serviceType,
    capability: service.capability,
    requiresVerified: !!service.requiresVerified,
    confirmTimeoutMinutes: config.engine.confirmTimeoutMinutes,
    matches,
    preferred,
    rejected,
  };
}
