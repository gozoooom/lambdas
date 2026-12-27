// node --test functions/CarsidoMechanicEngine/test.mjs   (no deps; excluded from the deploy zip)
import test from "node:test";
import assert from "node:assert/strict";
import { match, driveMinutes } from "./engine.mjs";
import { effectivePlan, customerFeeLines } from "./plans.mjs";
import { zonedToUtc } from "./tz.mjs";
import { DEFAULT_CONFIG } from "./defaults.mjs";
import { validateConfig } from "./validate.mjs";

const config = { engine: DEFAULT_CONFIG.engine, services: DEFAULT_CONFIG.services };
const TZ = "America/Los_Angeles";
const at = (hhmm, date = "2027-01-12") => zonedToUtc(date, hhmm, TZ); // a Tuesday
const iso = (t) => new Date(t).toISOString();
const NOW = at("07:00");

const SF = { lat: 37.7749, lng: -122.4194 };
const OAK = { lat: 37.8044, lng: -122.2712 };
const SJ = { lat: 37.3382, lng: -121.8863 };
const CUST = { lat: 37.7599, lng: -122.4148 }; // Mission, SF

const hours = { mon: [["08:00", "17:00"]], tue: [["08:00", "17:00"]], wed: [["08:00", "17:00"]] };
const mech = (id, over = {}) => ({
  profile: {
    mechanicUserId: id, masterMechanicId: `m-${id}`, standing: "active", takingJobs: true,
    timeZone: TZ, weeklyHours: hours, homeBase: SF, serviceRadiusMiles: 20, bookingMode: "instant",
    eligibleClasses: ["tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery", "repair", "ac"],
    capabilities: { basic_maintenance: { status: "claimed" }, brakes: { status: "verified" } },
    ...over.profile,
  },
  jobs: over.jobs || [], busy: over.busy || [], plan: over.plan || { tier: "starter", atJobCap: false },
  jobsLast7Days: over.jobsLast7Days ?? 0,
});
const req = (over = {}) => ({
  serviceType: "oil_change", location: CUST,
  windowStart: iso(at("10:00")), windowEnd: iso(at("12:00")), ...over,
});

test("timezone: 08:00 LA in January is 16:00Z", () => {
  assert.equal(iso(at("08:00")), "2027-01-12T16:00:00.000Z");
});

test("drive estimate is sane: SF->Oakland 15-40 min", () => {
  const d = driveMinutes(SF, OAK, config.engine.driveTime);
  assert.ok(d >= 15 && d <= 40, String(d));
});

test("capability is the first, strictest filter: detailing-only cannot do an oil change", () => {
  const r = match(req(), [mech("a", { profile: { capabilities: { detailing: { status: "verified" } } } })], config, NOW);
  assert.equal(r.matches.length, 0);
  assert.equal(r.rejected[0].reason, "missing_capability");
});

test("safety-critical work needs VERIFIED capability; claimed is rejected", () => {
  const claimed = mech("a", { profile: { capabilities: { brakes: { status: "claimed" } } } });
  const verified = mech("b");
  const r = match(req({ serviceType: "brakes" }), [claimed, verified], config, NOW);
  assert.deepEqual(r.matches.map((m) => m.mechanicUserId), ["b"]);
  assert.equal(r.rejected.find((x) => x.mechanicUserId === "a").reason, "capability_not_verified");
});

test("paused capability, taking-jobs off, blocked pair, starter at cap, outside area", () => {
  const r = match(req({ neverMatchMechanicIds: ["c"] }), [
    mech("a", { profile: { capabilities: { basic_maintenance: { status: "paused" } } } }),
    mech("b", { profile: { takingJobs: false } }),
    mech("c"),
    mech("d", { plan: { tier: "starter", atJobCap: true } }),
    mech("e", { profile: { homeBase: SJ } }),
  ], config, NOW);
  const why = Object.fromEntries(r.rejected.map((x) => [x.mechanicUserId, x.reason]));
  assert.deepEqual(why, {
    a: "capability_paused", b: "not_taking_jobs", c: "never_match", d: "plan_job_cap", e: "outside_service_area",
  });
});

test("on-time: a job ending too late to reach the window is rejected", () => {
  const busyAllMorning = mech("a", { jobs: [{ jobId: "j1", startAt: iso(at("09:00")), endAt: iso(at("11:55")), location: OAK }] });
  const r = match(req(), [busyAllMorning], config, NOW);
  assert.equal(r.matches.length, 0);
  assert.equal(r.rejected[0].stage, "on_time");
});

test("on-time: arrival is pushed after the previous job + gap + drive + margin", () => {
  const m = mech("a", { jobs: [{ jobId: "j1", startAt: iso(at("09:00")), endAt: iso(at("10:00")), location: OAK }] });
  const r = match(req(), [m], config, NOW);
  assert.equal(r.matches.length, 1);
  const arrive = Date.parse(r.matches[0].arrivalAt);
  const min = at("10:00") + (15 + driveMinutes(OAK, CUST, config.engine.driveTime) + 10) * 60000;
  assert.ok(arrive >= min, `${iso(arrive)} < ${iso(min)}`);
  assert.equal(r.matches[0].origin, "previous_job");
});

test("on-time: never makes the NEXT customer late", () => {
  // Next job at 11:00 in San Jose: a 45-min oil change at 10:00 in SF + drive cannot make it.
  const m = mech("a", {
    profile: { serviceRadiusMiles: 60 },
    jobs: [{ jobId: "next", startAt: iso(at("11:00")), endAt: iso(at("12:00")), location: SJ }],
  });
  const r = match(req({ windowEnd: iso(at("10:30")) }), [m], config, NOW);
  assert.equal(r.matches.length, 0);
  assert.match(r.rejected[0].reason, /next_job_late|calendar_conflict/);
});

test("outside open hours and daily limit are respected", () => {
  const evening = match(req({ windowStart: iso(at("18:00")), windowEnd: iso(at("19:00")) }), [mech("a")], config, NOW);
  assert.equal(evening.rejected[0].reason, "outside_open_hours");
  const full = mech("a", {
    profile: { dailyJobLimit: 1 },
    jobs: [{ jobId: "j", startAt: iso(at("08:00")), endAt: iso(at("08:30")), location: SF }],
  });
  assert.equal(match(req(), [full], config, NOW).rejected[0].reason, "daily_limit");
});

test("external calendar busy block blocks the slot", () => {
  const m = mech("a", { busy: [{ startAt: iso(at("09:30")), endAt: iso(at("12:30")) }] });
  const r = match(req(), [m], config, NOW);
  assert.equal(r.matches.length, 0);
});

test("no location shared: matched from home base with the bigger margin", () => {
  const r = match(req(), [mech("a", { profile: { locationConsent: false } })], config, NOW);
  assert.equal(r.matches[0].origin, "home_base");
});

test("preferred mechanic goes first when on time, even if others rank higher", () => {
  const near = mech("near");
  const pref = mech("pref", { profile: { homeBase: OAK } });
  const r = match(req({ preferredMechanicUserId: "pref" }), [near, pref], config, NOW);
  assert.equal(r.matches[0].mechanicUserId, "pref");
  assert.equal(r.preferred.available, true);
});

test("preferred mechanic unavailable: customer is offered wait vs someone now", () => {
  const pref = mech("pref", { profile: { takingJobs: false } });
  const r = match(req({ preferredMechanicUserId: "pref" }), [mech("other"), pref], config, NOW);
  assert.equal(r.matches[0].mechanicUserId, "other");
  assert.deepEqual(r.preferred.customerChoice, ["wait_for_preferred", "someone_now"]);
});

test("ranking: earlier arrival beats less driving; fair share breaks ties", () => {
  const busyMorning = mech("late", { jobs: [{ jobId: "j", startAt: iso(at("09:00")), endAt: iso(at("10:30")), location: SF }] });
  const a = mech("a", { jobsLast7Days: 9 });
  const b = mech("b", { jobsLast7Days: 2 });
  const r = match(req(), [busyMorning, a, b], config, NOW);
  assert.deepEqual(r.matches.map((m) => m.mechanicUserId), ["b", "a", "late"]);
});

test("Pro is a tie-breaker only, never ahead of an earlier arrival", () => {
  const pro = mech("pro", { plan: { tier: "pro" }, jobs: [{ jobId: "j", startAt: iso(at("09:00")), endAt: iso(at("10:30")), location: SF }] });
  const starter = mech("starter");
  const r = match(req(), [pro, starter], config, NOW, { proTieBreaker: true });
  assert.equal(r.matches[0].mechanicUserId, "starter");
  const tie = match(req(), [mech("s2"), mech("p2", { plan: { tier: "pro" } })], config, NOW, { proTieBreaker: true });
  assert.equal(tie.matches[0].mechanicUserId, "p2");
});

test("config-driven: changing the ranking order changes the result (no code change)", () => {
  const a = mech("a", { jobsLast7Days: 9, profile: { stats: { rating: 5 } } });
  const b = mech("b", { jobsLast7Days: 0, profile: { stats: { rating: 4 } } });
  const cfgFair = { ...config, engine: { ...config.engine, rankingOrder: ["fairShare", "rating"] } };
  const cfgRating = { ...config, engine: { ...config.engine, rankingOrder: ["rating", "fairShare"] } };
  assert.equal(match(req(), [a, b], cfgFair, NOW).matches[0].mechanicUserId, "b");
  assert.equal(match(req(), [a, b], cfgRating, NOW).matches[0].mechanicUserId, "a");
});

// ── plans ──────────────────────────────────────────────────────────────────
const plans = { value: DEFAULT_CONFIG.plans, version: 3 };
const inOffer = Date.parse("2027-02-01T00:00:00Z");
const afterOffer = Date.parse("2027-04-01T00:00:00Z");

test("launch offer: Pro free until the fixed window end, for anyone who joined before it ends", () => {
  const p = effectivePlan({ joinedAt: "2027-02-01T00:00:00Z" }, plans, inOffer, 30);
  assert.equal(p.tier, "pro");
  assert.equal(p.monthlyUsd, 0);
  assert.equal(p.launchOffer.freeUntil, "2027-03-05T00:00:00Z");
  assert.equal(p.atJobCap, false);
  assert.deepEqual(p.config, { key: "plans", version: 3 });
});

test("after the offer: no auto-charge, falls back to Starter with the configured cap + fee", () => {
  const p = effectivePlan({ joinedAt: "2027-01-06T00:00:00Z" }, plans, afterOffer, 10);
  assert.equal(p.tier, "starter");
  assert.equal(p.jobsRemaining, 0);
  assert.equal(p.atJobCap, true);
  assert.equal(p.perJobFeeUsd, DEFAULT_CONFIG.plans.tiers.starter.perJobFeeUsd);
});

test("prices come from config: editing the config changes the plan, no deploy", () => {
  const edited = structuredClone(DEFAULT_CONFIG.plans);
  edited.tiers.starter.jobCapPerMonth = 25;
  edited.tiers.starter.perJobFeeUsd = 3.5;
  const p = effectivePlan({}, { value: edited, version: 4 }, afterOffer, 10);
  assert.equal(p.jobsRemaining, 15);
  assert.equal(p.perJobFeeUsd, 3.5);
  assert.equal(p.config.version, 4);
});

test("shop tier is priced per seat", () => {
  const p = effectivePlan({ plan: { tier: "shop", seats: 3 } }, plans, afterOffer, 0);
  assert.equal(p.monthlyUsd, 3 * DEFAULT_CONFIG.plans.tiers.shop.perSeatMonthlyUsd);
});

test("customer fees: always shown; card + booking absorbed in window; tax never by default", () => {
  const fees = { value: DEFAULT_CONFIG.customerFees, version: 1 };
  const r = customerFeeLines(100, 8.5, fees, inOffer);
  const by = Object.fromEntries(r.lines.map((l) => [l.kind, l]));
  assert.equal(by.tax.absorbedByCarsido, false);
  assert.equal(by.card_fee.absorbedByCarsido, true);
  assert.equal(by.booking_fee.absorbedByCarsido, true);
  assert.equal(r.customerPaysUsd, 108.5);
  const later = customerFeeLines(100, 8.5, fees, afterOffer);
  assert.ok(later.customerPaysUsd > 108.5);
});

// ── config validation ─────────────────────────────────────────────────────

test("every default config key validates", () => {
  for (const [k, v] of Object.entries(DEFAULT_CONFIG)) assert.deepEqual(validateConfig(k, v), [], k);
});

test("a bad price, unknown rank key or missing 'up to' is refused, not published", () => {
  const p = structuredClone(DEFAULT_CONFIG.plans);
  p.tiers.starter.perJobFeeUsd = -5;
  p.tiers.starter.jobCapPerMonth = 2.5;
  p.launchOffer.copy = "2 months free";
  const errs = validateConfig("plans", p);
  assert.equal(errs.length, 3, errs.join("; "));
  const e = structuredClone(DEFAULT_CONFIG.engine);
  e.rankingOrder = ["rating", "vibes"];
  assert.equal(validateConfig("engine", e).length, 1);
  assert.deepEqual(validateConfig("nope", {}), ['unknown config key "nope"']);
});

// ── booking rules ─────────────────────────────────────────────────────────
import { canTransition, validateBookingRequest, nextStep } from "./jobs.mjs";

test("job status only moves forward; no cancel once work has started", () => {
  assert.ok(canTransition("booked", "en_route"));
  assert.ok(canTransition("arrived", "cancelled"));
  assert.ok(!canTransition("in_progress", "cancelled"));
  assert.ok(!canTransition("completed", "booked"));
  assert.ok(!canTransition("booked", "completed"));
});

test("booking request: window limits come from config", () => {
  const cfg = { engine: DEFAULT_CONFIG.engine, services: DEFAULT_CONFIG.services };
  const ok = validateBookingRequest(req(), cfg, NOW);
  assert.deepEqual(ok.errors, []);
  const bad = validateBookingRequest(req({ serviceType: "teleport", windowEnd: iso(at("10:10")) }), cfg, NOW);
  assert.equal(bad.errors.length, 2, bad.errors.join("; "));
  const longCfg = { ...cfg, engine: { ...cfg.engine, minWindowMinutes: 5 } };
  assert.deepEqual(validateBookingRequest(req({ windowEnd: iso(at("10:10")) }), longCfg, NOW).errors, []);
  const past = validateBookingRequest(req({ windowStart: iso(at("05:00")), windowEnd: iso(at("06:00")) }), cfg, NOW);
  assert.ok(past.errors.includes("window is in the past"));
});

test("already-tried mechanics are skipped on the next dispatch round", () => {
  const r = match(req({ excludeMechanicIds: ["a"] }), [mech("a"), mech("b")], config, NOW);
  assert.deepEqual(r.matches.map((m) => m.mechanicUserId), ["b"]);
  assert.equal(r.rejected[0].reason, "already_tried");
});

test("dispatch step: instant books, confirm offers, preferred-unavailable asks the customer", () => {
  const instant = match(req(), [mech("a")], config, NOW);
  assert.equal(nextStep(0, instant, "ask", 5).kind, "book");
  const confirm = match(req(), [mech("a", { profile: { bookingMode: "confirm" } })], config, NOW);
  assert.equal(nextStep(0, confirm, "ask", 5).kind, "offer");
  const prefMiss = match(req({ preferredMechanicUserId: "zzz" }), [mech("a")], config, NOW);
  assert.equal(nextStep(0, prefMiss, "ask", 5).kind, "needs_choice");
  assert.equal(nextStep(0, prefMiss, "wait", 5).kind, "waiting_for_preferred");
  assert.equal(nextStep(0, prefMiss, "someone_now", 5).kind, "book");
  assert.equal(nextStep(1, prefMiss, "ask", 5).kind, "book"); // only asked on the first round
  assert.equal(nextStep(5, instant, "ask", 5).reason, "max_offer_rounds");
  assert.equal(nextStep(0, match(req(), [], config, NOW), "ask", 5).reason, "no_mechanic_on_time");
});

// ── push ─────────────────────────────────────────────────────────────────
import { pushText, makePush } from "./push.mjs";

test("push text: service + local time only, never the address", () => {
  const m = pushText("job_offer", { label: "Oil change", arrivalAt: "2027-01-12T18:00:00Z", requestId: "r1",
    addressLabel: "123 Secret St" }, "America/Los_Angeles");
  assert.equal(m.title, "New job request");
  assert.match(m.body, /Oil change · arrive Tue 10:00 AM/);
  assert.ok(!JSON.stringify(m).includes("Secret"));
  assert.deepEqual(m.data, { type: "offer", requestId: "r1" });
});

test("push: sends to every device, removes DeviceNotRegistered tokens, never throws", async () => {
  const sent = [], updates = [];
  class GetCommand { constructor(input) { this.input = input; } }
  class UpdateCommand { constructor(input) { this.input = input; } }
  const ddb = { send: async (cmd) => {
    if (cmd instanceof GetCommand) return { Item: { timeZone: "America/Los_Angeles",
      devices: { "ExponentPushToken[a]": {}, "ExponentPushToken[b]": {} } } };
    updates.push(cmd.input); return {};
  } };
  const fetchImpl = async (_u, init) => { sent.push(JSON.parse(init.body));
    return { status: 200, json: async () => ({ data: [{ status: "ok" }, { status: "error", details: { error: "DeviceNotRegistered" } }] }) }; };
  const push = makePush({ ddb, T: { profile: "P" }, GetCommand, UpdateCommand, fetchImpl });
  const r = await push("m1", "job_booked", { label: "Brakes", arrivalAt: "2027-01-12T18:00:00Z", jobId: "j" });
  assert.deepEqual(r, { sent: 1, of: 2, removed: 1 });
  assert.equal(sent[0].length, 2);
  assert.match(updates[0].UpdateExpression, /REMOVE devices\.#d0/);
  assert.equal(updates[0].ExpressionAttributeNames["#d0"], "ExponentPushToken[b]");
  const broken = makePush({ ddb, T: { profile: "P" }, GetCommand, UpdateCommand, fetchImpl: async () => { throw new Error("network down"); } });
  assert.equal((await broken("m1", "job_booked", { label: "x" })).sent, 0);
});

// ── ratings ──────────────────────────────────────────────────────────────
import { validateRating, shouldReveal, revealEffects, deriveStats, ratingView } from "./ratings.mjs";
import { withCustomerContext } from "./jobs.mjs";
const RC = DEFAULT_CONFIG.ratings;

test("rating validation: stars 1-5, only configured tags", () => {
  assert.deepEqual(validateRating("customer", { mechanicStars: 5, workStars: 4, tags: ["On time"] }, RC).errors, []);
  const bad = validateRating("customer", { mechanicStars: 6, workStars: 0, tags: ["Amazing vibes"] }, RC);
  assert.equal(bad.errors.length, 3, bad.errors.join("; "));
  assert.deepEqual(validateRating("mechanic", { customerStars: 2, tags: ["No-show"] }, RC).errors, []);
  assert.ok(validateRating("mechanic", { customerStars: 4, tags: ["On time"] }, RC).errors[0].includes("unknown tags"));
});

test("blind: revealed only when both rated, or the window has passed", () => {
  const base = { revealed: false, revealAt: "2027-01-20T00:00:00Z" };
  const t = Date.parse("2027-01-15T00:00:00Z");
  assert.equal(shouldReveal({ ...base, byCustomer: {} }, t), false);
  assert.equal(shouldReveal({ ...base, byCustomer: {}, byMechanic: {} }, t), true);
  assert.equal(shouldReveal({ ...base, byMechanic: {} }, Date.parse("2027-01-21T00:00:00Z")), true);
  const v = ratingView({ ...base, byMechanic: { customerStars: 4 }, byCustomer: { mechanicStars: 1, workStars: 1 } }, "mechanic");
  assert.equal(v.status, "waiting_for_other_side");
  assert.equal(v.theirs, null, "the other side stays hidden until reveal");
});

test("reveal effects: <=2 from either side = never match; 5+5 = preferred", () => {
  assert.equal(revealEffects({ byCustomer: { mechanicStars: 5, workStars: 2 } }, RC).neverMatch, true);
  assert.equal(revealEffects({ byMechanic: { customerStars: 1 } }, RC).neverMatch, true);
  const good = revealEffects({ byCustomer: { mechanicStars: 5, workStars: 5 }, byMechanic: { customerStars: 5 } }, RC);
  assert.deepEqual(good, { neverMatch: false, preferred: true, mechanicStars: 5 });
  assert.equal(revealEffects({ byCustomer: { mechanicStars: 5, workStars: 4 } }, RC).preferred, false);
  assert.equal(revealEffects({ byCustomer: { mechanicStars: 5, workStars: 5 }, byMechanic: { customerStars: 2 } }, RC).preferred, false);
});

test("stats: rates only count after enough samples; per-service counts", () => {
  const s1 = deriveStats({ statRatingSum: 9, statRatingCount: 2, statArrivals: 5, statOnTime: 4, statOffers: 10, statReplies: 9, statSvc_brakes: 7 });
  assert.equal(s1.rating, undefined);
  assert.equal(s1.onTimeRate, 0.8);
  assert.equal(s1.replyRate, 0.9);
  assert.equal(s1.byService.brakes, 7);
  assert.equal(deriveStats({ statRatingSum: 14, statRatingCount: 3 }).rating, 4.67);
});

test("customer context: blocks merge, preferred is automatic, someone_now skips it", () => {
  const ctx = { neverMatchMechanicIds: ["bad"], customerHistory: { a: 3 }, preferredMechanicUserId: "fav" };
  const r = withCustomerContext(req(), ctx);
  assert.deepEqual(r.neverMatchMechanicIds, ["bad"]);
  assert.equal(r.preferredMechanicUserId, "fav");
  assert.equal(r.customerHistory.a, 3);
  assert.equal(withCustomerContext(req({ ifPreferredUnavailable: "someone_now" }), ctx).preferredMechanicUserId, undefined);
  assert.equal(withCustomerContext(req(), { ...ctx, neverMatchMechanicIds: ["fav"] }).preferredMechanicUserId, undefined);
});

test("a preferred mechanic who can never do this job is ignored, not asked about", () => {
  const r = match(req({ serviceType: "brakes", preferredMechanicUserId: "p" }),
    [mech("a"), mech("p", { profile: { capabilities: { basic_maintenance: { status: "claimed" } } } })], config, NOW);
  assert.equal(r.preferred.reason, "missing_capability");
  assert.equal(nextStep(0, r, "ask", 5).kind, "book");
  const busy = match(req({ preferredMechanicUserId: "p" }), [mech("a"), mech("p", { profile: { takingJobs: false } })], config, NOW);
  assert.equal(nextStep(0, busy, "ask", 5).kind, "needs_choice");
});

test("real stats change the ranking: a proven on-time mechanic beats a late one at a tie", () => {
  const late = mech("late", { profile: { stats: { onTimeRate: 0.5 } } });
  const good = mech("good", { profile: { stats: { onTimeRate: 1 } } });
  assert.equal(match(req(), [late, good], config, NOW).matches[0].mechanicUserId, "good");
});

// ── calendar (ics) ────────────────────────────────────────────────────────
import { busyFromIcs, jobsToIcs, normalizeIcsUrl, expandRRule } from "./ics.mjs";

const ICS = (body) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${body}\r\nEND:VCALENDAR\r\n`;
const ev = (lines) => `BEGIN:VEVENT\r\n${lines.join("\r\n")}\r\nEND:VEVENT`;
const FROM = Date.parse("2027-01-11T08:00:00Z"); // Mon 00:00 LA
const TO = FROM + 7 * 86400000;
const la = (date, hhmm) => zonedToUtc(date, hhmm, TZ);

test("ics: TZID and UTC times, folded lines, transparent/cancelled ignored, nothing personal kept", () => {
  const text = ICS([
    ev(["UID:1", "SUMMARY:Dentist (private)", "DTSTART;TZID=America/Los_Angeles:20270112T090000", "DTEND;TZID=America/Los_Angeles:20270112T100000"]),
    ev(["UID:2", "DTSTART:20270113T200000Z", "DTEND:20270113T210000Z", "LOCATION:Somewhere secret"]),
    ev(["UID:3", "DTSTART:20270114T200000Z", "DTEND:20270114T210000Z", "TRANSP:TRANSPARENT"]),
    ev(["UID:4", "DTSTART:20270115T200000Z", "DTEND:20270115T210000Z", "STATUS:CANCELLED"]),
    "BEGIN:VEVENT\r\nUID:5\r\nDTSTART:20270116T2000\r\n 00Z\r\nDURATION:PT30M\r\nEND:VEVENT",
  ].join("\r\n"));
  const b = busyFromIcs(text, FROM, TO, TZ);
  assert.deepEqual(b.map((x) => iso(x.s)), [iso(la("2027-01-12", "09:00")), "2027-01-13T20:00:00.000Z", "2027-01-16T20:00:00.000Z"]);
  assert.equal(b[2].e - b[2].s, 30 * 60000);
  assert.ok(!JSON.stringify(b).includes("Dentist") && !JSON.stringify(b).includes("secret"));
});

test("ics: all-day event blocks the whole local day", () => {
  const b = busyFromIcs(ICS(ev(["UID:a", "DTSTART;VALUE=DATE:20270112", "DTEND;VALUE=DATE:20270113"])), FROM, TO, TZ);
  assert.equal(iso(b[0].s), iso(la("2027-01-12", "00:00")));
  assert.equal(b[0].e - b[0].s, 86400000);
});

test("ics: weekly BYDAY with EXDATE and a moved single instance (RECURRENCE-ID)", () => {
  const text = ICS([
    ev(["UID:gym", "DTSTART;TZID=America/Los_Angeles:20270104T070000", "DTEND;TZID=America/Los_Angeles:20270104T080000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR", "EXDATE;TZID=America/Los_Angeles:20270113T070000"]),
    ev(["UID:gym", "RECURRENCE-ID;TZID=America/Los_Angeles:20270115T070000",
        "DTSTART;TZID=America/Los_Angeles:20270115T180000", "DTEND;TZID=America/Los_Angeles:20270115T190000"]),
  ].join("\r\n"));
  const starts = busyFromIcs(text, FROM, TO, TZ).map((x) => iso(x.s));
  assert.deepEqual(starts, [iso(la("2027-01-11", "07:00")), iso(la("2027-01-15", "18:00"))]);
});

test("ics: recurrence keeps wall-clock time across DST, honors COUNT and UNTIL", () => {
  const start = la("2027-03-12", "09:00"); // Friday before DST (Mar 14)
  const t = expandRRule("FREQ=DAILY;COUNT=4", start, TZ, start, start + 10 * 86400000);
  assert.equal(t.length, 4);
  assert.equal(iso(t[3]), iso(la("2027-03-15", "09:00")));
  assert.equal(expandRRule("FREQ=DAILY;UNTIL=20270313T235959Z", start, TZ, start, start + 10 * 86400000).length, 2);
});

test("ics: busy blocks feed the engine and block that slot", () => {
  const busy = busyFromIcs(ICS(ev(["UID:x", "DTSTART;TZID=America/Los_Angeles:20270112T093000", "DTEND;TZID=America/Los_Angeles:20270112T123000"])), FROM, TO, TZ);
  const m = mech("a", { busy: busy.map((b) => ({ startAt: iso(b.s), endAt: iso(b.e) })) });
  assert.equal(match(req(), [m], config, NOW).matches.length, 0);
});

test("ics: job feed has service, time, address; never the customer", () => {
  const out = jobsToIcs([{ jobId: "j1", serviceType: "brakes", startAt: "2027-01-12T18:00:00Z", endAt: "2027-01-12T19:30:00Z",
    windowStart: "2027-01-12T18:00:00Z", windowEnd: "2027-01-12T20:00:00Z", addressLabel: "Valencia St, SF", status: "booked", customerUserId: "cust-secret" }],
    { brakes: "Brakes" }, { now: 0 });
  assert.match(out, /SUMMARY:Carsido: Brakes/);
  assert.match(out, /DTSTART:20270112T180000Z/);
  assert.match(out, /LOCATION:Valencia St\\, SF/);
  assert.ok(!out.includes("cust-secret"));
  assert.equal(busyFromIcs(out, Date.parse("2027-01-12T00:00:00Z"), Date.parse("2027-01-13T00:00:00Z"), TZ).length, 1, "round-trips through our own reader");
});

test("ics url: only calendar providers, https, no credentials (no SSRF)", () => {
  assert.equal(normalizeIcsUrl("webcal://p42-caldav.icloud.com/published/2/abc").provider, "apple");
  assert.equal(normalizeIcsUrl("https://calendar.google.com/calendar/ical/x%40gmail.com/private-abc/basic.ics").provider, "google");
  assert.equal(normalizeIcsUrl("https://outlook.office365.com/owa/calendar/x/y/calendar.ics").provider, "microsoft");
  assert.equal(normalizeIcsUrl("http://calendar.google.com/x.ics").error, "https_only");
  assert.equal(normalizeIcsUrl("https://169.254.169.254/latest/meta-data").error, "unsupported_provider");
  assert.equal(normalizeIcsUrl("https://calendar.google.com.evil.com/x.ics").error, "unsupported_provider");
  assert.equal(normalizeIcsUrl("https://u:p@calendar.google.com/x.ics").error, "not_allowed");
});

// ── calendar store (fake ddb + fake fetch) ────────────────────────────────
import { fetchIcs, makeCalendars, calendarView } from "./calendarStore.mjs";

const res = (status, body = "", headers = {}) => ({ status, ok: status >= 200 && status < 300,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => body });
const GOOD = ICS(ev(["UID:z", "DTSTART:20270112T200000Z", "DTEND:20270112T210000Z"]));

test("fetchIcs: follows allowed redirects only, caps size, requires a calendar", async () => {
  const hops = [];
  const f = async (u) => { hops.push(u); return u.includes("p01-") ? res(302, "", { location: "https://p42-caldav.icloud.com/x" }) : res(200, GOOD); };
  assert.ok((await fetchIcs("https://p01-caldav.icloud.com/a", f)).text);
  assert.deepEqual(hops, ["https://p01-caldav.icloud.com/a", "https://p42-caldav.icloud.com/x"]);
  const evil = async () => res(302, "", { location: "http://169.254.169.254/latest" });
  assert.equal((await fetchIcs("https://calendar.google.com/a.ics", evil)).error, "redirect_not_allowed");
  assert.equal((await fetchIcs("https://calendar.google.com/a.ics", async () => res(200, "<html>login</html>"))).error, "not_a_calendar");
  assert.equal((await fetchIcs("https://calendar.google.com/a.ics", async () => res(200, "x", { "content-length": "99999999" }))).error, "too_large");
  assert.equal((await fetchIcs("https://calendar.google.com/a.ics", async () => res(404))).error, "not_found");
});

function fakeDdb() {
  const tables = {};
  const t = (n) => (tables[n] ||= new Map());
  const k = (key) => JSON.stringify(key);
  class C { constructor(input) { this.input = input; this.kind = this.constructor.name; } }
  const cmd = { GetCommand: class GetCommand extends C {}, PutCommand: class PutCommand extends C {}, QueryCommand: class QueryCommand extends C {},
    ScanCommand: class ScanCommand extends C {}, UpdateCommand: class UpdateCommand extends C {}, DeleteCommand: class DeleteCommand extends C {} };
  const ddb = { send: async (c) => {
    const i = c.input, m = t(i.TableName);
    if (c.kind === "GetCommand") return { Item: m.get(k(i.Key)) };
    if (c.kind === "PutCommand") { const key = i.TableName.includes("Calendar") ? { mechanicUserId: i.Item.mechanicUserId, calendarId: i.Item.calendarId } : { mechanicUserId: i.Item.mechanicUserId }; m.set(k(key), i.Item); return {}; }
    if (c.kind === "QueryCommand") return { Items: [...m.values()].filter((x) => x.mechanicUserId === i.ExpressionAttributeValues[":m"]) };
    if (c.kind === "ScanCommand") return { Items: [...m.values()] };
    if (c.kind === "DeleteCommand") { const old = m.get(k(i.Key)); m.delete(k(i.Key)); return { Attributes: old }; }
    if (c.kind === "UpdateCommand") {
      const cur = m.get(k(i.Key)); if (!cur) { const e = new Error("cond"); e.name = "ConditionalCheckFailedException"; throw e; }
      const v = i.ExpressionAttributeValues;
      if (v[":k"]) Object.assign(cur, { calendarFeedToken: v[":k"] });
      if (v[":b"]) Object.assign(cur, { busy: v[":b"], lastOkAt: v[":t"], lastError: undefined });
      if (v[":e"]) Object.assign(cur, { lastError: v[":e"] });
      if (v[":c"]) cur.jobsCalendarId = v[":c"];
      if (v[":h"]) cur.eventHashes = v[":h"];
      cur.lastSyncAt = v[":t"] || cur.lastSyncAt; return {};
    }
  } };
  return { ddb, cmd, tables, t };
}

test("calendars: add reads busy times, never returns the secret address; bad links are not saved", async () => {
  const { ddb, cmd, t } = fakeDdb();
  const T = { calendar: "CarsidoMechanicCalendar_test", profile: "CarsidoMechanicProfile_test" };
  let body = GOOD;
  const cals = makeCalendars({ ddb, T, cmd, fetchImpl: async () => res(200, body) });
  const p = { mechanicUserId: "m1", timeZone: TZ };
  const now = Date.parse("2027-01-10T00:00:00Z");
  const secret = "https://calendar.google.com/calendar/ical/me%40gmail.com/private-SECRET123/basic.ics";
  const r = await cals.add(p, secret, "", now);
  assert.equal(r.calendar.provider, "google");
  assert.equal(r.calendar.busyCount, 1);
  assert.ok(!JSON.stringify(r).includes("SECRET123"), "address never echoed");
  assert.equal((await cals.add(p, secret, "", now)).error, "already_added");
  body = "<html>sign in</html>";
  assert.equal((await cals.add(p, "https://calendar.google.com/other.ics", "", now)).error, "not_a_calendar");
  assert.equal(t(T.calendar).size, 1);
  const busy = await cals.busyFor("m1", now, now + 7 * 86400000);
  assert.deepEqual(busy, [{ startAt: "2027-01-12T20:00:00.000Z", endAt: "2027-01-12T21:00:00.000Z" }]);
  assert.equal((await cals.add(p, "https://evil.example.com/a.ics", "", now)).error, "unsupported_provider");
});

test("calendars: a failing sync keeps the last busy times (never suddenly 'free')", async () => {
  const { ddb, cmd } = fakeDdb();
  const T = { calendar: "CarsidoMechanicCalendar_t2", profile: "CarsidoMechanicProfile_t2" };
  let up = true;
  const cals = makeCalendars({ ddb, T, cmd, fetchImpl: async () => (up ? res(200, GOOD) : res(503)) });
  const now = Date.parse("2027-01-10T00:00:00Z");
  await cals.add({ mechanicUserId: "m1", timeZone: TZ }, "https://calendar.google.com/a.ics", "", now);
  up = false;
  const s = await cals.sweep(now + 20 * 60000, async () => TZ);
  assert.deepEqual(s, { due: 1, ok: 0, failed: 1, deferred: 0 });
  const [c] = await cals.list("m1");
  assert.equal(c.lastError, "http_503");
  assert.equal(c.busy.length, 1);
});

test("calendar feed token: created once, rotates, checked in constant time", async () => {
  const { ddb, cmd, t } = fakeDdb();
  const T = { calendar: "CarsidoMechanicCalendar_t2", profile: "CarsidoMechanicProfile_t2" };
  t(T.profile).set(JSON.stringify({ mechanicUserId: "m1" }), { mechanicUserId: "m1" });
  const cals = makeCalendars({ ddb, T, cmd, fetchImpl: async () => res(200, GOOD) });
  const a = await cals.feedToken("m1", {}, 0);
  assert.equal(await cals.feedToken("m1", {}, 0), a);
  assert.ok(await cals.checkFeedToken("m1", a));
  const b = await cals.feedToken("m1", { rotate: true }, 0);
  assert.notEqual(a, b);
  assert.equal(await cals.checkFeedToken("m1", a), false, "old link stops working");
  assert.equal(await cals.checkFeedToken("nobody", b), false);
  assert.equal(await cals.checkFeedToken("m1", "short"), false);
});

test("calendar sweep stops starting batches when time runs low; the rest stay due", async () => {
  const { ddb, cmd } = fakeDdb();
  const T = { calendar: "CarsidoMechanicCalendar_t3", profile: "CarsidoMechanicProfile_t3" };
  const cals = makeCalendars({ ddb, T, cmd, fetchImpl: async () => res(200, GOOD) });
  const now = Date.parse("2027-01-10T00:00:00Z");
  for (let i = 0; i < 12; i++) await cals.add({ mechanicUserId: `m${i}`, timeZone: TZ }, `https://calendar.google.com/c${i}.ics`, "", now);
  let left = 60000;
  const r = await cals.sweep(now + 20 * 60000, async () => TZ, () => (left -= 20000));
  assert.equal(r.due, 12);
  assert.equal(r.ok, 10);
  assert.equal(r.deferred, 2);
  const r2 = await cals.sweep(now + 21 * 60000, async () => TZ);
  assert.equal(r2.due, 2, "only the deferred ones are still due");
});

// ── Google Calendar connection (fake Google) ──────────────────────────────
import * as GC from "./googleCal.mjs";

function fakeGoogle({ scope = "openid email https://www.googleapis.com/auth/calendar.freebusy https://www.googleapis.com/auth/calendar.app.created", refreshOk = true } = {}) {
  const calls = [];
  const events = new Map();
  let calendars = new Set();
  const json = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) });
  const idTok = "x." + Buffer.from(JSON.stringify({ sub: "1234567890", email: "mech@example.com" })).toString("base64url") + ".y";
  const f = async (url, init = {}) => {
    const m = init.method || "GET";
    calls.push({ m, url, body: init.body });
    if (url.endsWith("/token")) {
      const p = new URLSearchParams(init.body);
      if (p.get("grant_type") === "authorization_code") return p.get("code") === "good" ? json(200, { access_token: "at", refresh_token: "rt-SECRET", scope, id_token: idTok }) : json(400, { error: "invalid_grant" });
      return refreshOk ? json(200, { access_token: "at2" }) : json(400, { error: "invalid_grant" });
    }
    if (url.endsWith("/revoke")) return json(200, {});
    if (url.endsWith("/freeBusy")) return json(200, { calendars: { primary: { busy: [{ start: "2027-01-12T17:00:00Z", end: "2027-01-12T18:00:00Z" }, { start: "2027-01-12T17:30:00Z", end: "2027-01-12T19:00:00Z" }] } } });
    const calM = url.match(/\/calendars\/([^/]+)$/);
    if (url.endsWith("/calendars") && m === "POST") { calendars.add("carsido-cal"); return json(200, { id: "carsido-cal" }); }
    if (calM && m === "GET") return calendars.has(decodeURIComponent(calM[1])) ? json(200, {}) : json(404, {});
    if (calM && m === "DELETE") { calendars.delete(decodeURIComponent(calM[1])); return json(204, {}); }
    const evM = url.match(/\/events\/([^/]+)$/);
    if (evM && m === "PUT") return events.has(evM[1]) ? (events.set(evM[1], JSON.parse(init.body)), json(200, {})) : json(404, {});
    if (url.endsWith("/events") && m === "POST") { const b = JSON.parse(init.body); events.set(b.id, b); return json(200, b); }
    if (evM && m === "DELETE") { events.delete(evM[1]); return json(204, {}); }
    return json(500, {});
  };
  return { f, calls, events, calendars: () => calendars };
}
const fakeKms = { encrypt: async (p, ctx) => Buffer.from(JSON.stringify({ p, ctx })).toString("base64"), decrypt: async (b, ctx) => {
  const o = JSON.parse(Buffer.from(b, "base64").toString()); if (JSON.stringify(o.ctx) !== JSON.stringify(ctx)) throw new Error("context mismatch"); return o.p; } };
const CID = GC.GOOGLE_CLIENTS.dev;
const goodBody = { code: "good", codeVerifier: "v".repeat(64), clientId: CID, redirectUri: GC.redirectFor(CID) };
const jobRow = (id, status = "booked") => ({ jobId: `job_${id}`, serviceType: "brakes", status, startAt: "2027-01-12T20:00:00Z", endAt: "2027-01-12T21:30:00Z",
  windowStart: "2027-01-12T20:00:00Z", windowEnd: "2027-01-12T22:00:00Z", addressLabel: "Valencia St", customerUserId: "cust-x" });

test("google: redirect + event ids are what Google accepts", () => {
  assert.equal(GC.redirectFor(CID), "com.googleusercontent.apps.360445316492-9b2m4d5849hj0g5t4p47alfi3vr10un4:/oauthredirect");
  assert.match(GC.eventIdFor("job_3f2a9c1e-0b7d-4e55-9a10-aa00bb11cc22"), /^[a-v0-9]{5,1024}$/);
});

test("google connect: wrong client or redirect refused before calling Google", async () => {
  const g = fakeGoogle(); const { ddb, cmd } = fakeDdb();
  const cals = makeCalendars({ ddb, T: { calendar: "CarsidoMechanicCalendar_g1", profile: "P" }, cmd, fetchImpl: g.f, env: "dev", kms: fakeKms });
  const p = { mechanicUserId: "m1", timeZone: TZ };
  assert.equal((await cals.connectGoogle(p, { ...goodBody, clientId: GC.GOOGLE_CLIENTS.prod }, 0)).error, "wrong_client");
  assert.equal((await cals.connectGoogle(p, { ...goodBody, redirectUri: "https://evil.example.com/cb" }, 0)).error, "wrong_client");
  assert.equal(g.calls.length, 0);
});

test("google connect: busy permission unticked -> refused and access revoked", async () => {
  const g = fakeGoogle({ scope: "openid email https://www.googleapis.com/auth/calendar.app.created" }); const { ddb, cmd, t } = fakeDdb();
  const T = { calendar: "CarsidoMechanicCalendar_g2", profile: "P" };
  const cals = makeCalendars({ ddb, T, cmd, fetchImpl: g.f, env: "dev", kms: fakeKms });
  const r = await cals.connectGoogle({ mechanicUserId: "m1", timeZone: TZ }, goodBody, 0);
  assert.equal(r.error, "no_busy_permission");
  assert.ok(g.calls.some((c) => c.url.endsWith("/revoke")));
  assert.equal(t(T.calendar).size, 0);
});

test("google connect: token stored encrypted, busy merged, jobs written once, cancelled removed", async () => {
  const g = fakeGoogle(); const { ddb, cmd, t } = fakeDdb();
  const T = { calendar: "CarsidoMechanicCalendar_g3", profile: "P" };
  let jobs = [jobRow("aaaa1111"), jobRow("bbbb2222")];
  const cals = makeCalendars({ ddb, T, cmd, fetchImpl: g.f, env: "dev", kms: fakeKms, jobsFor: async () => jobs, labelsFor: async () => ({ brakes: "Brakes" }) });
  const now = Date.parse("2027-01-10T00:00:00Z");
  const r = await cals.connectGoogle({ mechanicUserId: "m1", timeZone: TZ }, goodBody, now);
  assert.equal(r.calendar.kind, "google");
  assert.equal(r.calendar.hint, "mech@example.com");
  assert.equal(r.calendar.writesJobs, true);
  assert.equal(r.calendar.busyCount, 1, "overlapping busy blocks merged");
  const row = [...t(T.calendar).values()][0];
  assert.ok(!JSON.stringify(row).includes("rt-SECRET"), "refresh token never stored in clear");
  assert.equal(g.events.size, 2);
  const ev = [...g.events.values()][0];
  assert.equal(ev.summary, "Carsido: Brakes");
  assert.ok(!JSON.stringify(ev).includes("cust-x"), "no customer id in their calendar");
  assert.match(ev.description, /12:00 PM to 2:00 PM/, "arrival window in the mechanic's time zone");
  const writes = () => g.calls.filter((c) => /\/events/.test(c.url) && c.m !== "GET").length;
  const before = writes();
  await cals.syncOne(row, TZ, now + 20 * 60000);
  assert.equal(writes(), before, "nothing changed -> nothing written");
  jobs = [jobRow("aaaa1111"), jobRow("bbbb2222", "cancelled")];
  await cals.syncOne([...t(T.calendar).values()][0], TZ, now + 40 * 60000);
  assert.equal(g.events.size, 1, "cancelled job taken out of their calendar");
});

test("google: revoked access shows Reconnect and keeps the last busy times", async () => {
  const g = fakeGoogle(); const { ddb, cmd, t } = fakeDdb();
  const T = { calendar: "CarsidoMechanicCalendar_g4", profile: "P" };
  const cals = makeCalendars({ ddb, T, cmd, fetchImpl: g.f, env: "dev", kms: fakeKms });
  await cals.connectGoogle({ mechanicUserId: "m1", timeZone: TZ }, goodBody, 0);
  const g2 = fakeGoogle({ refreshOk: false });
  const cals2 = makeCalendars({ ddb, T, cmd, fetchImpl: g2.f, env: "dev", kms: fakeKms });
  const res = await cals2.syncOne([...t(T.calendar).values()][0], TZ, 60 * 60000);
  assert.equal(res.error, "reconnect_needed");
  const row = [...t(T.calendar).values()][0];
  assert.equal(row.lastError, "reconnect_needed");
  assert.equal(row.busy.length, 1);
});

test("google remove: deletes our jobs calendar and revokes", async () => {
  const g = fakeGoogle(); const { ddb, cmd, t } = fakeDdb();
  const T = { calendar: "CarsidoMechanicCalendar_g5", profile: "P" };
  const cals = makeCalendars({ ddb, T, cmd, fetchImpl: g.f, env: "dev", kms: fakeKms, jobsFor: async () => [] });
  const r = await cals.connectGoogle({ mechanicUserId: "m1", timeZone: TZ }, goodBody, 0);
  assert.equal(g.calendars().size, 1);
  assert.ok((await cals.remove("m1", r.calendar.calendarId)).removed);
  assert.equal(g.calendars().size, 0);
  assert.ok(g.calls.filter((c) => c.url.endsWith("/revoke")).length >= 1);
  assert.equal(t(T.calendar).size, 0);
});

test("google: a token encrypted for one mechanic can't be decrypted as another", async () => {
  await assert.rejects(fakeKms.decrypt(await fakeKms.encrypt("x", { app: "a", env: "dev", mechanicUserId: "m1" }), { app: "a", env: "dev", mechanicUserId: "m2" }));
});


// ── Outlook / Microsoft calendar connection (fake Microsoft) ──────────────
import * as MC from "./msCal.mjs";

function fakeMicrosoft({ scope = "https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/User.Read", tokenError = null, refreshError = null, rotate = true, existingJobsCal = false } = {}) {
  const calls = [];
  const events = new Map();
  const calendars = new Map([["default-cal", "Calendar"]]);
  if (existingJobsCal) calendars.set("old-jobs", "Carsido jobs");
  let n = 0, rt = 0;
  const json = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (body == null ? "" : JSON.stringify(body)) });
  const f = async (url, init = {}) => {
    const m = init.method || "GET";
    calls.push({ m, url, body: init.body, headers: init.headers });
    if (url.endsWith("/oauth2/v2.0/token")) {
      const p = new URLSearchParams(init.body);
      if (p.get("client_secret")) return json(400, { error: "invalid_request" });
      if (p.get("grant_type") === "authorization_code") {
        if (tokenError) return json(400, tokenError);
        return p.get("code") === "good" ? json(200, { access_token: "at", refresh_token: "rt-SECRET-0", scope }) : json(400, { error: "invalid_grant", error_codes: [9002313] });
      }
      if (refreshError) return json(400, refreshError);
      rt++;
      return json(200, { access_token: `at${rt}`, ...(rotate ? { refresh_token: `rt-SECRET-${rt}` } : {}), scope });
    }
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1\.0/, "");
    if (path === "/me") return json(200, { id: "00000000-0000-0000-abcd-1234567890ab", mail: null, userPrincipalName: "mech@outlook.com" });
    if (path === "/me/calendarView") return json(200, { value: [
      { start: { dateTime: "2027-01-12T17:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2027-01-12T18:00:00.0000000", timeZone: "UTC" }, showAs: "busy" },
      { start: { dateTime: "2027-01-12T17:30:00.0000000", timeZone: "UTC" }, end: { dateTime: "2027-01-12T19:00:00.0000000", timeZone: "UTC" }, showAs: "tentative" },
      { start: { dateTime: "2027-01-13T17:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2027-01-13T18:00:00.0000000", timeZone: "UTC" }, showAs: "free" },
    ] });
    if (path === "/me/calendars" && m === "GET") return json(200, { value: [...calendars].map(([id, name]) => ({ id, name })) });
    if (path === "/me/calendars" && m === "POST") { const id = `cal-${++n}`; calendars.set(id, JSON.parse(init.body).name); return json(201, { id }); }
    const calM = path.match(/^\/me\/calendars\/([^/]+)$/);
    if (calM && m === "GET") return calendars.has(decodeURIComponent(calM[1])) ? json(200, { id: calM[1] }) : json(404, { error: { code: "ErrorItemNotFound" } });
    if (calM && m === "DELETE") { calendars.delete(decodeURIComponent(calM[1])); return json(204, null); }
    const newEv = path.match(/^\/me\/calendars\/([^/]+)\/events$/);
    if (newEv && m === "POST") { const id = `ev-${++n}`; events.set(id, JSON.parse(init.body)); return json(201, { id }); }
    const evM = path.match(/^\/me\/events\/([^/]+)$/);
    if (evM && m === "PATCH") return events.has(evM[1]) ? (events.set(evM[1], JSON.parse(init.body)), json(200, { id: evM[1] })) : json(404, {});
    if (evM && m === "DELETE") { events.delete(evM[1]); return json(204, null); }
    return json(500, {});
  };
  return { f, calls, events, calendars };
}
const MSBODY = { code: "good", codeVerifier: "v".repeat(64), clientId: MC.MS_CLIENT_ID, redirectUri: "carsidomechanic-dev://oauth/microsoft" };
const msCals = (ms, T, extra = {}) => { const { ddb, cmd, t } = fakeDdb(); return { cals: makeCalendars({ ddb, T, cmd, fetchImpl: ms.f, env: "dev", kms: fakeKms, ...extra }), t }; };

test("microsoft connect: wrong client id or redirect refused before calling Microsoft", async () => {
  const ms = fakeMicrosoft(); const { cals } = msCals(ms, { calendar: "CarsidoMechanicCalendar_m1", profile: "P" });
  const p = { mechanicUserId: "m1", timeZone: TZ };
  assert.equal((await cals.connectMicrosoft(p, { ...MSBODY, clientId: "11111111-2222-3333-4444-555555555555" }, 0)).error, "ms_wrong_client");
  assert.equal((await cals.connectMicrosoft(p, { ...MSBODY, redirectUri: "carsidomechanic://oauth/microsoft" }, 0)).error, "ms_wrong_client", "prod redirect refused on dev");
  assert.equal((await cals.connectMicrosoft(p, { ...MSBODY, codeVerifier: "short" }, 0)).error, "bad_request");
  assert.equal(ms.calls.length, 0);
});

test("microsoft exchange: public client (no secret), PKCE verifier + scopes sent; bad code -> code_expired", async () => {
  const ms = fakeMicrosoft();
  const ok = await MC.exchangeCode(ms.f, { code: "good", codeVerifier: "v".repeat(64), clientId: MC.MS_CLIENT_ID, redirectUri: MS_REDIRECT_DEV() });
  assert.equal(ok.refresh_token, "rt-SECRET-0");
  const p = new URLSearchParams(ms.calls[0].body);
  assert.equal(p.get("client_secret"), null);
  assert.equal(p.get("code_verifier"), "v".repeat(64));
  assert.equal(p.get("grant_type"), "authorization_code");
  assert.match(p.get("scope"), /offline_access/);
  assert.equal((await MC.exchangeCode(ms.f, { code: "bad", codeVerifier: "v".repeat(64), clientId: MC.MS_CLIENT_ID, redirectUri: MS_REDIRECT_DEV() })).error, "code_expired");
});
function MS_REDIRECT_DEV() { return MC.MS_REDIRECTS.dev; }

test("microsoft errors: consent/admin approval -> needs approval; invalid_grant on refresh -> reconnect", async () => {
  assert.equal(MC.tokenErrorKind({ error: "invalid_grant", error_codes: [65001], error_description: "AADSTS65001: The user or administrator has not consented" }), "approval");
  assert.equal(MC.tokenErrorKind({ error: "consent_required" }), "approval");
  assert.equal(MC.tokenErrorKind({ error: "access_denied", error_description: "AADSTS90094: Admin approval required" }), "approval");
  assert.equal(MC.tokenErrorKind({ error: "invalid_grant", error_codes: [70008] }), "invalid_grant");
  assert.equal(MC.tokenErrorKind({ error: "server_error" }), "other");
  const ms = fakeMicrosoft({ tokenError: { error: "invalid_grant", error_codes: [65001], error_description: "AADSTS65001: not consented" } });
  const { cals, t } = msCals(ms, { calendar: "CarsidoMechanicCalendar_m2", profile: "P" });
  const r = await cals.connectMicrosoft({ mechanicUserId: "m1", timeZone: TZ }, MSBODY, 0);
  assert.equal(r.error, "ms_needs_approval");
  assert.match(r.message, /organization has to approve/);
  assert.equal(t("CarsidoMechanicCalendar_m2").size, 0);
  const rr = await MC.refreshAccess(fakeMicrosoft({ refreshError: { error: "invalid_grant", error_codes: [700082] } }).f, { refreshToken: "x", clientId: MC.MS_CLIENT_ID });
  assert.equal(rr.error, "ms_reconnect_needed");
  const rr2 = await MC.refreshAccess(fakeMicrosoft({ refreshError: { error: "invalid_grant", error_codes: [65001] } }).f, { refreshToken: "x", clientId: MC.MS_CLIENT_ID });
  assert.equal(rr2.error, "ms_needs_approval");
});

test("microsoft busy: free + cancelled ignored, overlaps merged, all-day = the mechanic's local day", () => {
  const b = MC.busyFromEvents([
    { start: { dateTime: "2027-01-12T17:00:00.0000000" }, end: { dateTime: "2027-01-12T18:00:00.0000000" }, showAs: "busy" },
    { start: { dateTime: "2027-01-12T17:30:00.0000000" }, end: { dateTime: "2027-01-12T19:00:00.0000000" }, showAs: "oof" },
    { start: { dateTime: "2027-01-12T20:00:00.0000000" }, end: { dateTime: "2027-01-12T21:00:00.0000000" }, showAs: "free" },
    { start: { dateTime: "2027-01-12T22:00:00.0000000" }, end: { dateTime: "2027-01-12T23:00:00.0000000" }, showAs: "busy", isCancelled: true },
    { start: { dateTime: "2027-01-14T00:00:00.0000000" }, end: { dateTime: "2027-01-15T00:00:00.0000000" }, showAs: "busy", isAllDay: true },
  ], TZ);
  assert.deepEqual(b.map(([s, e]) => [iso(s), iso(e)]), [
    ["2027-01-12T17:00:00.000Z", "2027-01-12T19:00:00.000Z"],
    ["2027-01-14T08:00:00.000Z", "2027-01-15T08:00:00.000Z"],
  ]);
});

test("microsoft connect: token encrypted with provider context, busy read, jobs calendar + events written once", async () => {
  const ms = fakeMicrosoft();
  const T = { calendar: "CarsidoMechanicCalendar_m3", profile: "P" };
  let jobs = [jobRow("aaaa1111"), jobRow("bbbb2222")];
  const { cals, t } = msCals(ms, T, { jobsFor: async () => jobs, labelsFor: async () => ({ brakes: "Brakes" }) });
  const now = Date.parse("2027-01-10T00:00:00Z");
  const r = await cals.connectMicrosoft({ mechanicUserId: "m1", timeZone: TZ }, MSBODY, now);
  assert.equal(r.calendar.kind, "microsoft");
  assert.equal(r.calendar.hint, "mech@outlook.com");
  assert.equal(r.calendar.writesJobs, true);
  assert.equal(r.calendar.busyCount, 1, "busy + tentative merged, free ignored");
  assert.match(r.calendar.calendarId, /^microsoft_[A-Za-z0-9]+$/);
  const row = [...t(T.calendar).values()][0];
  assert.ok(!JSON.stringify(row).includes("rt-SECRET"), "refresh token never stored in clear");
  const ctx = JSON.parse(Buffer.from(row.tokenCt, "base64").toString()).ctx;
  assert.deepEqual(ctx, { app: "carsido-mechanic-calendar", env: "dev", mechanicUserId: "m1", provider: "microsoft" });
  assert.equal([...ms.calendars.values()].filter((x) => x === "Carsido jobs").length, 1);
  assert.equal(ms.events.size, 2);
  const ev = [...ms.events.values()][0];
  assert.equal(ev.subject, "Carsido: Brakes");
  assert.equal(ev.start.timeZone, "UTC");
  assert.ok(!JSON.stringify(ev).includes("cust-x"), "no customer id in their calendar");
  assert.match(ev.body.content, /12:00 PM to 2:00 PM/);
  const writes = () => ms.calls.filter((c) => /\/events/.test(c.url) && c.m !== "GET").length;
  const before = writes();
  await cals.syncOne([...t(T.calendar).values()][0], TZ, now + 20 * 60000);
  assert.equal(writes(), before, "nothing changed -> nothing written");
  jobs = [jobRow("aaaa1111"), jobRow("bbbb2222", "cancelled")];
  await cals.syncOne([...t(T.calendar).values()][0], TZ, now + 40 * 60000);
  assert.equal(ms.events.size, 1, "cancelled job taken out of their calendar");
});

test("microsoft refresh rotation: the new refresh token is stored after every refresh", async () => {
  const ms = fakeMicrosoft();
  const T = { calendar: "CarsidoMechanicCalendar_m4", profile: "P" };
  const { cals, t } = msCals(ms, T);
  await cals.connectMicrosoft({ mechanicUserId: "m1", timeZone: TZ }, MSBODY, 0);
  const tokenOf = () => JSON.parse(Buffer.from([...t(T.calendar).values()][0].tokenCt, "base64").toString()).p;
  assert.equal(tokenOf(), "rt-SECRET-1", "connect sync already refreshed once and kept the rotated token");
  await cals.syncOne([...t(T.calendar).values()][0], TZ, 20 * 60000);
  assert.equal(tokenOf(), "rt-SECRET-2");
  const used = ms.calls.filter((c) => c.url.endsWith("/token")).map((c) => new URLSearchParams(c.body).get("refresh_token")).filter(Boolean);
  assert.deepEqual(used, ["rt-SECRET-0", "rt-SECRET-1"], "each refresh uses the latest token");
  const r = await MC.refreshAccess(fakeMicrosoft({ rotate: false }).f, { refreshToken: "x", clientId: MC.MS_CLIENT_ID });
  assert.equal(r.refreshToken, null, "no rotation -> keep the old one");
});

test("microsoft: revoked access -> Reconnect, last busy times kept; remove deletes our calendar", async () => {
  const ms = fakeMicrosoft();
  const T = { calendar: "CarsidoMechanicCalendar_m5", profile: "P" };
  const { ddb, cmd, t } = fakeDdb();
  const cals = makeCalendars({ ddb, T, cmd, fetchImpl: ms.f, env: "dev", kms: fakeKms, jobsFor: async () => [] });
  const r = await cals.connectMicrosoft({ mechanicUserId: "m1", timeZone: TZ }, MSBODY, 0);
  const cals2 = makeCalendars({ ddb, T, cmd, fetchImpl: fakeMicrosoft({ refreshError: { error: "invalid_grant" } }).f, env: "dev", kms: fakeKms });
  const s = await cals2.syncOne([...t(T.calendar).values()][0], TZ, 60 * 60000);
  assert.equal(s.error, "ms_reconnect_needed");
  const row = [...t(T.calendar).values()][0];
  assert.equal(row.lastError, "ms_reconnect_needed");
  assert.equal(row.busy.length, 1);
  assert.equal([...ms.calendars.values()].filter((x) => x === "Carsido jobs").length, 1);
  const rm = await cals.remove("m1", r.calendar.calendarId);
  assert.ok(rm.removed);
  assert.match(rm.revokeHint, /account\.live\.com/);
  assert.equal([...ms.calendars.values()].filter((x) => x === "Carsido jobs").length, 0);
  assert.equal(t(T.calendar).size, 0);
});

test("microsoft jobs calendar: an existing 'Carsido jobs' is found again, not duplicated", async () => {
  const ms = fakeMicrosoft({ existingJobsCal: true });
  assert.deepEqual(await MC.ensureJobsCalendar(ms.f, "at", null), { calendarId: "old-jobs", found: true });
  assert.deepEqual(await MC.ensureJobsCalendar(ms.f, "at", "old-jobs"), { calendarId: "old-jobs" });
  assert.equal((await MC.ensureJobsCalendar(ms.f, "at", "gone")).calendarId, "old-jobs");
  assert.ok(!ms.calls.some((c) => c.m === "POST"));
});

// ── onboarding: state rules, credentials, levels, activation, local pricing ──
import { eligibility, computeLevel, badges, activationStep, licenseRequirementMet, stateRule, nameMatches, photoDecision } from "./onboarding.mjs";
import { county, defaultRate, servicePrice, compareToLocal, countyData, countiesInState } from "./pricing.mjs";

const SR = DEFAULT_CONFIG.stateRules;
const T0 = Date.parse("2027-01-10T12:00:00Z");
const cred = (type, over = {}) => ({ type, status: "verified", state: over.state, ...over });
const clear = { status: "clear" };

test("matching: a job class the mechanic's state rules close is never offered", () => {
  const r = match(req({ serviceType: "brakes" }), [mech("a", { profile: { eligibleClasses: ["tow", "detailing"] } })], config, NOW);
  assert.equal(r.matches.length, 0);
  assert.equal(r.rejected[0].reason, "not_eligible_in_state");
});

test("skipped credentials: tow + detailing + roadside only (no-license state, background clear)", () => {
  const e = eligibility({ stateRules: SR, state: "OH", credentials: [], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.deepEqual(e.eligibleClasses.sort(), ["detailing", "roadside_basic", "roadside_battery", "roadside_tire", "tow"]);
  assert.equal(e.blocked.repair.reason, "missing_credentials");
});

test("no background check: nothing at all", () => {
  const e = eligibility({ stateRules: SR, state: "OH", credentials: [cred("ase")], backgroundCheck: { status: "pending" }, identityVerified: true, now: T0 });
  assert.deepEqual(e.eligibleClasses, []);
  assert.equal(e.blocked.tow.reason, "background_check");
});

test("Group D: ASE, trade diploma or OEM certificate unlocks repair; A/C also needs EPA 609", () => {
  for (const t of ["ase", "trade_diploma", "oem_cert"]) {
    const e = eligibility({ stateRules: SR, state: "OH", credentials: [cred(t)], backgroundCheck: clear, identityVerified: true, now: T0 });
    assert.ok(e.eligibleClasses.includes("repair"), t);
    assert.ok(!e.eligibleClasses.includes("ac"), `${t} without 609`);
  }
  const e = eligibility({ stateRules: SR, state: "OH", credentials: [cred("ase"), cred("epa609")], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(e.eligibleClasses.includes("ac"));
  const only609 = eligibility({ stateRules: SR, state: "OH", credentials: [cred("epa609")], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(!only609.eligibleClasses.includes("ac"), "609 alone is not repair");
});

test("CA: ASE alone does NOT unlock repair; the BAR ARD does; tire/battery are minor services", () => {
  const ase = eligibility({ stateRules: SR, state: "CA", credentials: [cred("ase")], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(!ase.eligibleClasses.includes("repair"));
  assert.ok(ase.eligibleClasses.includes("roadside_tire") && ase.eligibleClasses.includes("roadside_battery"));
  const ard = eligibility({ stateRules: SR, state: "CA", credentials: [cred("state_repair_registration", { state: "CA" })], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(ard.eligibleClasses.includes("repair"));
});

test("expired or unverified credentials do not count", () => {
  const exp = eligibility({ stateRules: SR, state: "CA", credentials: [cred("state_repair_registration", { expiresAt: "2026-12-01" })], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(!exp.eligibleClasses.includes("repair"));
  const sub = eligibility({ stateRules: SR, state: "CA", credentials: [cred("state_repair_registration", { status: "submitted" })], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(!sub.eligibleClasses.includes("repair"));
});

test("FL: county license AND (registration OR solo statement)", () => {
  const solo = eligibility({ stateRules: SR, state: "FL", credentials: [cred("fl_solo_statement")], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(!solo.eligibleClasses.includes("repair"));
  assert.ok(!solo.eligibleClasses.includes("roadside_tire"), "FL tire waits for counsel: cautious rule");
  const both = eligibility({ stateRules: SR, state: "FL", credentials: [cred("fl_solo_statement"), cred("county_business_license")], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(both.eligibleClasses.includes("repair") && both.eligibleClasses.includes("roadside_tire"));
  assert.ok(both.eligibleClasses.includes("roadside_basic"));
});

test("CT: repair and A/C closed until counsel confirms, whatever they upload", () => {
  const e = eligibility({ stateRules: SR, state: "CT", credentials: [cred("state_repair_registration"), cred("ase"), cred("epa609")], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.equal(e.blocked.repair.reason, "not_allowed_in_state");
  assert.equal(e.blocked.ac.reason, "not_allowed_in_state");
  assert.ok(e.eligibleClasses.includes("tow") && e.eligibleClasses.includes("roadside_tire"));
});

test("MI: battery needs facility registration; HI: tire exempt, battery needs the certificate", () => {
  const mi = eligibility({ stateRules: SR, state: "MI", credentials: [], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(!mi.eligibleClasses.includes("roadside_battery") && mi.eligibleClasses.includes("roadside_basic"));
  const hi = eligibility({ stateRules: SR, state: "HI", credentials: [], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(hi.eligibleClasses.includes("roadside_tire") && !hi.eligibleClasses.includes("roadside_battery"));
});

test("TX tow needs a tow license; Ohio tow does not", () => {
  assert.ok(!eligibility({ stateRules: SR, state: "TX", credentials: [], backgroundCheck: clear, identityVerified: true, now: T0 }).eligibleClasses.includes("tow"));
  assert.ok(eligibility({ stateRules: SR, state: "TX", credentials: [cred("tow_license")], backgroundCheck: clear, identityVerified: true, now: T0 }).eligibleClasses.includes("tow"));
});

test("license states: activation counts at the verified license; NJ/OH/CT count at the first paid job", () => {
  assert.equal(stateRule(SR, "CA").licenseState, true);
  for (const s of ["NJ", "OH", "CT"]) assert.equal(stateRule(SR, s).licenseState, false, s);
  assert.equal(licenseRequirementMet({ stateRules: SR, state: "CA", credentials: [cred("state_repair_registration")], now: T0 }), true);
  assert.equal(licenseRequirementMet({ stateRules: SR, state: "CA", credentials: [cred("ase")], now: T0 }), false);
});

test("badges: ASE areas, or 'Not ASE certified yet'; background checked", () => {
  const b = badges({ credentials: [cred("ase", { aseAreas: ["A5", "A1"] }), cred("state_repair_registration", { state: "CA" })], backgroundCheck: clear,
    credentialTypes: DEFAULT_CONFIG.credentials.types, now: T0 });
  assert.deepEqual(b.find((x) => x.id === "ase").areas, ["A1", "A5"]);
  assert.equal(b.find((x) => x.id === "state_repair_registration").label, "BAR registered");
  assert.ok(b.some((x) => x.id === "background_checked"));
  const none = badges({ credentials: [cred("trade_diploma")], now: T0 });
  assert.ok(none.some((x) => x.id === "not_ase_yet") && none.some((x) => x.id === "trade_school"));
});

const LV = DEFAULT_CONFIG.levels;
test("levels: New -> Verified -> Trusted -> Top Pro, cumulative", () => {
  const joined = new Date(T0 - 200 * 86400000).toISOString();
  assert.equal(computeLevel({ levels: LV, profile: {}, now: T0 }).level, "new");
  const v = { joinedAt: joined, backgroundCheck: clear, kyc: { status: "VERIFIED" } };
  assert.equal(computeLevel({ levels: LV, profile: v, credentials: [cred("ase")], now: T0 }).level, "verified");
  const t = { ...v, statCompleted: 12, statRatingSum: 47, statRatingCount: 10, statArrivals: 12, statOnTime: 11 };
  assert.equal(computeLevel({ levels: LV, profile: t, credentials: [cred("ase")], now: T0 }).level, "trusted");
  const top = { ...v, statCompleted: 60, statRatingSum: 98, statRatingCount: 20, statArrivals: 60, statOnTime: 59 };
  assert.equal(computeLevel({ levels: LV, profile: top, credentials: [cred("ase")], now: T0 }).level, "top_pro");
  // A great record without a background check stays New.
  assert.equal(computeLevel({ levels: LV, profile: { ...top, backgroundCheck: null }, credentials: [cred("ase")], now: T0 }).level, "new");
  // An open complaint drops Top Pro to Verified.
  const c = computeLevel({ levels: LV, profile: { ...top, complaints: [{ kind: "safety", at: new Date(T0).toISOString() }] }, credentials: [cred("ase")], now: T0 });
  assert.equal(c.level, "verified");
  assert.equal(c.next.level, "trusted");
});

const AC = DEFAULT_CONFIG.activation;
const ACT = { status: "reserved", reservedAt: "2027-01-05T00:00:00Z" };
test("activation: reserve only for sign-ups in the window", () => {
  assert.equal(activationStep({ activation: null, cfg: AC, profile: { joinedAt: "2027-01-05T00:00:00Z", kyc: { status: "VERIFIED" } }, now: T0 }).step, "reserve");
  assert.equal(activationStep({ activation: null, cfg: AC, profile: { joinedAt: "2026-12-01T00:00:00Z", kyc: { status: "VERIFIED" } }, now: T0 }).step, "none");
  assert.equal(activationStep({ activation: null, cfg: AC, profile: { joinedAt: "2027-01-05T00:00:00Z", kyc: { status: "VERIFIED" } }, now: Date.parse("2027-02-02T00:00:00Z") }).step, "none");
});
test("activation: license state earns at verified license + clear background, immediately", () => {
  const p = { backgroundCheck: clear };
  assert.equal(activationStep({ activation: ACT, cfg: AC, profile: p, licenseState: true, licenseMet: true, now: T0 }).step, "earn");
  assert.equal(activationStep({ activation: ACT, cfg: AC, profile: p, licenseState: true, licenseMet: false, now: T0 }).waiting, "license_verified");
  assert.equal(activationStep({ activation: ACT, cfg: AC, profile: {}, licenseState: true, licenseMet: true, now: T0 }).waiting, "background_check");
});
test("activation: other states earn at the first paid job", () => {
  const p = { backgroundCheck: clear };
  assert.equal(activationStep({ activation: ACT, cfg: AC, profile: p, licenseState: false, now: T0 }).waiting, "first_paid_job");
  assert.equal(activationStep({ activation: ACT, cfg: AC, profile: { ...p, statCompleted: 1 }, licenseState: false, now: T0 }).step, "earn");
});
test("activation: forfeit after 6 months, a rating below 3, or a safety/fraud complaint", () => {
  const p = { backgroundCheck: clear };
  assert.equal(activationStep({ activation: ACT, cfg: AC, profile: p, licenseState: false, now: Date.parse("2027-07-10T00:00:00Z") }).step, "forfeit");
  assert.equal(activationStep({ activation: ACT, cfg: AC, profile: p, licenseState: false, lowRating: true, now: T0 }).step, "forfeit");
  assert.equal(activationStep({ activation: ACT, cfg: AC, profile: { ...p, statCompleted: 1, complaints: [{ kind: "fraud", at: "2027-01-09" }] }, licenseState: false, now: T0 }).step, "forfeit");
  assert.equal(activationStep({ activation: ACT, cfg: AC, profile: { ...p, statCompleted: 1, complaints: [{ kind: "late", at: "2027-01-09" }] }, licenseState: false, now: T0 }).step, "earn");
  // Earned is final: nothing claws it back.
  assert.equal(activationStep({ activation: { status: "earned" }, cfg: AC, profile: { complaints: [{ kind: "fraud" }] }, now: T0 }).step, "none");
});

const LP = DEFAULT_CONFIG.localPricing;
test("local pricing: runtime rate equals the published CSV for every county", () => {
  const bad = [];
  for (const [fips, row] of Object.entries(countyData().counties)) {
    const r = defaultRate(county(fips), LP).hourlyRate;
    if (r !== row[5]) bad.push(`${fips} ${row[1]}, ${row[0]}: ${r} != ${row[5]}`);
  }
  assert.deepEqual(bad.slice(0, 5), []);
  assert.equal(Object.keys(countyData().counties).length, 3144);
});
test("local pricing: LA $105, NYC override $115, rural discount applied", () => {
  assert.equal(defaultRate(county("06037"), LP).hourlyRate, 105);
  const ny = defaultRate(county("36061"), LP);
  assert.equal(ny.hourlyRate, 115);
  assert.equal(ny.adjustment.kind, "metro_override");
  const rural = Object.entries(countyData().counties).find(([, r]) => r[2] === "Rural");
  assert.equal(defaultRate(county(rural[0]), LP).adjustment.kind, "rural_discount");
  assert.ok(countiesInState("CA").length === 58);
});
test("local pricing: hourly = rate x max(standard, 0.5h) + $25 trip; roadside flat, travel included", () => {
  const p = servicePrice("brakes", DEFAULT_CONFIG.services.brakes, 105, LP);
  assert.deepEqual([p.laborUsd, p.tripFeeUsd, p.totalBeforePartsUsd], [157.5, 25, 182.5]);
  assert.equal(servicePrice("brakes", DEFAULT_CONFIG.services.brakes, 105, LP, { miles: 25 }).tripFeeUsd, 40);
  const j = servicePrice("jump_start", DEFAULT_CONFIG.services.jump_start, 105, LP);
  assert.equal(j.kind, "flat"); assert.equal(j.totalBeforePartsUsd, 65); assert.equal(j.travelIncluded, true);
  assert.equal(servicePrice("tow", DEFAULT_CONFIG.services.tow, 105, LP).kind, "quote");
});
test("% vs local average, for the mechanic's own screen", () => {
  assert.deepEqual(compareToLocal(120, 105), { pct: 14, direction: "above" });
  assert.deepEqual(compareToLocal(105, 105), { pct: 0, direction: "at" });
  assert.equal(compareToLocal(90, 105).direction, "below");
});
test("config validation refuses a broken state rule or price", () => {
  assert.ok(validateConfig("stateRules", { ...SR, states: { CA: { group: "B", licenseState: true, classes: { repair: {} } } } }).length);
  assert.ok(validateConfig("stateRules", { ...SR, states: { XX: { group: "Q", licenseState: true } } }).length);
  assert.ok(validateConfig("localPricing", { ...LP, rateFloor: 200 }).length);
  assert.ok(validateConfig("activation", { ...AC, signupEndsAt: "2026-01-01" }).length);
  assert.deepEqual(validateConfig("services", DEFAULT_CONFIG.services), []);
});

test("identity: skipping KYC opens no job class, holds no bonus spot, and caps the level at New", () => {
  const e = eligibility({ stateRules: SR, state: "OH", credentials: [cred("ase")], backgroundCheck: clear, now: T0 });
  assert.deepEqual(e.eligibleClasses, []);
  assert.equal(e.blocked.tow.reason, "identity_check");
  const a = activationStep({ activation: null, cfg: AC, profile: { joinedAt: "2027-01-05T00:00:00Z" }, now: T0 });
  assert.equal(a.step, "none"); assert.equal(a.waiting, "identity_check");
  const lv = computeLevel({ levels: LV, profile: { joinedAt: "2026-01-01", backgroundCheck: clear }, credentials: [cred("ase")], now: T0 });
  assert.equal(lv.level, "new"); assert.ok(lv.next.missing.includes("identity_check"));
});
test("identity: a credential in someone else's name never counts", () => {
  const e = eligibility({ stateRules: SR, state: "CA", credentials: [cred("state_repair_registration", { nameMatch: false })], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(!e.eligibleClasses.includes("repair"));
  const ok2 = eligibility({ stateRules: SR, state: "CA", credentials: [cred("state_repair_registration", { nameMatch: true })], backgroundCheck: clear, identityVerified: true, now: T0 });
  assert.ok(ok2.eligibleClasses.includes("repair"));
});
test("name match: last name required; first name or initial; accents, suffixes and case ignored", () => {
  const id = { first: "JOSÉ", last: "GARCIA LOPEZ" };
  assert.equal(nameMatches(id, "Jose Garcia Lopez"), true);
  assert.equal(nameMatches(id, "J. Garcia-Lopez"), true);
  assert.equal(nameMatches({ first: "Michael", last: "Smith" }, "Mike Smith Jr"), false);
  assert.equal(nameMatches({ first: "Michael", last: "Smith" }, "MICHAEL A SMITH"), true);
  assert.equal(nameMatches({ first: "Michael", last: "Smith" }, "Michael Jones"), false);
  assert.equal(nameMatches(null, "Michael Smith"), null);
  assert.equal(nameMatches({ first: "A", last: "B" }, ""), null);
});
test("profile photo: must be one face, match the verified ID, no sunglasses", () => {
  const cfg = DEFAULT_CONFIG.identity.photo;
  assert.equal(photoDecision({ faces: 1, similarity: 97 }, cfg).status, "approved");
  assert.equal(photoDecision({ faces: 1, similarity: 85 }, cfg).status, "review");
  assert.equal(photoDecision({ faces: 1, similarity: 40 }, cfg).reason, "does_not_match_id");
  assert.equal(photoDecision({ faces: 2, similarity: 99 }, cfg).reason, "more_than_one_face");
  assert.equal(photoDecision({ faces: 0 }, cfg).reason, "no_face");
  assert.equal(photoDecision({ faces: 1, similarity: 99, sunglasses: true }, cfg).reason, "sunglasses");
  assert.equal(photoDecision({ faces: 1, similarity: 99, moderationLabels: ["x"] }, cfg).status, "rejected");
});

// ── service coverage (coverage.mjs) ─────────────────────────────────────────
import { validateCoverage, checkZip, regionFor, lookupZip, launched, stampCoverage, summarize, waitlistCounts, waitlistInput, countiesFor, zipData } from "./coverage.mjs";
const COV = () => structuredClone(DEFAULT_CONFIG.serviceCoverage);
const on = (cfg, ...ids) => { cfg.consumerEnabled = true; for (const r of cfg.regions) if (ids.includes(r.id)) r.enabled = true; return cfg; };
const ZD = { "94107": ["06075", 37.76, -122.4], "90012": ["06037", 34.066, -118.239], "93721": ["06019", 36.733, -119.784],
  "89101": ["32003", 36.173, -115.122], "00601": ["72001", 18.18, -66.75] };

test("coverage: defaults are valid and all OFF", () => {
  const c = COV();
  assert.deepEqual(validateCoverage(c), []);
  assert.equal(c.consumerEnabled, false);
  assert.ok(c.regions.every((r) => r.enabled === false));
  assert.equal(new Set(c.regions.map((r) => r.state)).size, 51); // 50 states + DC
  assert.equal(launched(c), false);
});
test("coverage: master off says not_launched even where a region is on", () => {
  const c = on(COV(), "ca-bay-area"); c.consumerEnabled = false;
  assert.deepEqual(checkZip(c, "94107", ZD), { zip: "94107", available: false, reason: "not_launched" });
  assert.equal(launched(c), false);
});
test("coverage: whole-state region", () => {
  const c = on(COV(), "nv");
  assert.deepEqual(checkZip(c, "89101", ZD), { zip: "89101", state: "NV", available: true, regionId: "nv", regionName: "Nevada" });
  c.regions.find((r) => r.id === "nv").enabled = false;
  assert.deepEqual(checkZip(c, "89101", ZD), { zip: "89101", state: "NV", available: false, reason: "not_in_area", regionId: "nv", regionName: "Nevada" });
});
test("coverage: metro hit, other metro not in area, rest region", () => {
  const c = on(COV(), "ca-bay-area");
  assert.equal(checkZip(c, "94107", ZD).available, true);
  assert.equal(checkZip(c, "94107", ZD).regionId, "ca-bay-area");
  const la = checkZip(c, "90012", ZD);
  assert.equal(la.reason, "not_in_area"); assert.equal(la.regionId, "ca-la-oc");
  const fresno = checkZip(c, "93721", ZD);
  assert.equal(fresno.regionId, "ca-rest"); assert.equal(fresno.available, false);
  assert.equal(checkZip(on(c, "ca-rest"), "93721", ZD).available, true);
  assert.equal(launched(c), true);
});
test("coverage: unknown and malformed ZIPs; territories are never in an area", () => {
  assert.deepEqual(checkZip(on(COV(), "nv"), "00000", ZD), { zip: "00000", available: false, reason: "unknown_zip" });
  assert.equal(checkZip(COV(), "00000", ZD).reason, "unknown_zip"); // before launch too
  assert.equal(checkZip(on(COV()), "9410", ZD).reason, "unknown_zip");
  assert.equal(lookupZip("abcde", ZD), null);
  assert.deepEqual(checkZip(on(COV()), "00601", ZD), { zip: "00601", state: "PR", available: false, reason: "not_in_area" });
});
test("coverage: a ZIP that spans counties uses its primary county (real data)", () => {
  const z = zipData();
  assert.ok(Object.keys(z).length > 33000);
  assert.equal(lookupZip("94107").county, "06075");
  // 94014 (Daly City) straddles San Mateo + San Francisco: most of its land is in San Mateo.
  assert.equal(lookupZip("94014").county, "06081");
  assert.equal(regionFor(COV(), lookupZip("94014")).id, "ca-bay-area");
  assert.equal(regionFor(COV(), lookupZip("95814")).id, "ca-sacramento");
  assert.equal(regionFor(COV(), lookupZip("92101")).id, "ca-san-diego");
  assert.equal(regionFor(COV(), lookupZip("10001")).id, "ny-nyc");
});
test("coverage validation: a county in two metros", () => {
  const c = COV();
  c.regions.find((r) => r.id === "ca-la-oc").counties.push("06075");
  assert.ok(validateCoverage(c).some((m) => m.includes("06075") && m.includes("two metros")));
});
test("coverage validation: a state split AND whole-state at once", () => {
  const c = COV();
  c.regions.push({ id: "ca", state: "CA", type: "state", name: "California", enabled: false });
  assert.ok(validateCoverage(c).some((m) => m.startsWith("CA:") && m.includes("pick one")));
});
test("coverage validation: metros without a rest region", () => {
  const c = COV();
  c.regions = c.regions.filter((r) => r.id !== "tx-rest");
  assert.ok(validateCoverage(c).some((m) => m.startsWith("TX:") && m.includes("exactly one rest")));
  const d = COV(); d.regions.push({ id: "tx-rest-2", state: "TX", type: "rest", name: "More Texas", enabled: false });
  assert.ok(validateCoverage(d).some((m) => m.startsWith("TX:")));
});
test("coverage validation: bad state, ids, types, counties", () => {
  const bad = (mut) => { const c = COV(); mut(c); return validateCoverage(c); };
  assert.ok(bad((c) => c.regions.push({ id: "pr", state: "PR", type: "state", name: "Puerto Rico", enabled: false })).some((m) => m.includes("USPS")));
  assert.ok(bad((c) => c.regions.push({ id: "xx", state: "ca", type: "state", name: "x", enabled: false })).some((m) => m.includes("USPS")));
  assert.ok(bad((c) => { c.regions[0].id = "Bad Id"; }).some((m) => m.includes("slug")));
  assert.ok(bad((c) => { c.regions[1].id = c.regions[0].id; }).some((m) => m.includes("duplicate")));
  assert.ok(bad((c) => { c.regions[0].type = "city"; }).some((m) => m.includes("type")));
  assert.ok(bad((c) => { c.regions[0].enabled = "yes"; }).some((m) => m.includes("enabled")));
  assert.ok(bad((c) => { c.consumerEnabled = 1; }).some((m) => m.includes("consumerEnabled")));
  assert.ok(bad((c) => { c.regions.find((r) => r.id === "ca-bay-area").counties.push("32003"); }).some((m) => m.includes("not in CA")));
  assert.ok(bad((c) => { c.regions.find((r) => r.id === "ca-bay-area").counties = []; }).length > 0);
  assert.ok(bad((c) => c.regions.push({ id: "nv-rest", state: "NV", type: "rest", name: "x", enabled: false })).length > 0);
  assert.deepEqual(validateConfig("serviceCoverage", null), ["value must be an object"]);
});
test("coverage: enabledAt/By stamped by the server, kept while on, dropped when off", () => {
  const prev = COV();
  const next = on(COV(), "nv");
  next.regions.find((r) => r.id === "nv").enabledBy = "staff:forged";
  const a = stampCoverage(next, prev, "staff:a@b.c", "2027-01-01T00:00:00Z");
  const nv = a.regions.find((r) => r.id === "nv");
  assert.equal(nv.enabledBy, "staff:a@b.c"); assert.equal(nv.enabledAt, "2027-01-01T00:00:00Z");
  const b = stampCoverage(on(COV(), "nv"), a, "staff:other@b.c", "2027-02-01T00:00:00Z");
  assert.equal(b.regions.find((r) => r.id === "nv").enabledAt, "2027-01-01T00:00:00Z");
  const c = stampCoverage(COV(), b, "staff:x", "2027-03-01T00:00:00Z");
  assert.equal(c.regions.find((r) => r.id === "nv").enabledAt, undefined);
  assert.deepEqual(validateCoverage(a), []);
});
test("coverage: history summary + waitlist counts follow the current regions", () => {
  const s = summarize(on(COV(), "ca-bay-area"), COV());
  assert.match(s, /consumer ON/); assert.match(s, /master switched ON/); assert.match(s, /on: Bay Area/);
  assert.match(summarize(COV(), null), /first version/);
  const rows = [{ zip: "94107" }, { zip: "94107" }, { zip: "89101" }, { zip: "00000" }];
  assert.deepEqual(waitlistCounts(COV(), rows, ZD), { "ca-bay-area": 2, nv: 1, none: 1 });
});
test("coverage: waitlist input + staff county picker", () => {
  assert.deepEqual(waitlistInput({ zip: "94107", email: " A@B.co " }), { zip: "94107", email: "a@b.co", consentVersion: "notify-v1" });
  assert.ok(waitlistInput({ zip: "9410", email: "a@b.co" }).error);
  assert.ok(waitlistInput({ zip: "94107", email: "nope" }).error);
  const cs = countiesFor(["CA"], countyData().counties);
  assert.deepEqual(cs["06075"], ["CA", "San Francisco County", "41860"]);
  assert.ok(Object.values(cs).every((r) => r[0] === "CA"));
});

// ── customer service requests (Dec 24 2026): hybrid pricing, voucher, quotes ──
import {
  pricingMode, priceInstant, voucherDecision, voucherStatus, newVoucher, withVoucher, validateDraft, validateLines,
  nextQuote, acceptError, slotError, customerStatus, mechanicQuoteStatus, requestIdFor, serviceRecordIdFor, consumerServices, liveQuotes,
} from "./serviceRequests.mjs";
import { county as countyOf } from "./pricing.mjs";
import { combineServices } from "./engine.mjs";
import { makeServiceRequests } from "./serviceRequestsStore.mjs";
import { renderEmail } from "./serviceEmail.mjs";

const SVC = DEFAULT_CONFIG.services, SLP = DEFAULT_CONFIG.localPricing, VCFG = { ...DEFAULT_CONFIG.voucher, enabled: true };
const SRQ = DEFAULT_CONFIG.serviceRequests;
const ST0 = Date.parse("2027-01-10T18:00:00Z");

test("service pricing mode: instant only when every service is fixed, county known, expert", () => {
  assert.equal(pricingMode({ serviceTypes: ["oil_change", "brakes"], mode: "expert", countyKnown: true }, SVC).mode, "instant");
  assert.equal(pricingMode({ serviceTypes: ["oil_change", "diagnostics"], mode: "expert", countyKnown: true }, SVC).mode, "quote");
  assert.equal(pricingMode({ serviceTypes: ["oil_change"], mode: "guided", countyKnown: true }, SVC).mode, "quote");
  assert.equal(pricingMode({ serviceTypes: ["oil_change"], mode: "expert", countyKnown: false }, SVC).reason, "no_county_price");
  assert.equal(pricingMode({ serviceTypes: ["other"], mode: "expert", countyKnown: true }, SVC).mode, "quote");
  assert.equal(pricingMode({ serviceTypes: [], mode: "expert", countyKnown: true }, SVC).mode, "quote");
  for (const k of ["ac_recharge", "pre_purchase_inspection", "battery"]) assert.equal(SVC[k].pricing, "fixed", k);
  for (const k of ["diagnostics", "electrical", "ev_high_voltage"]) assert.equal(SVC[k].pricing, "quote", k);
});
test("service catalog for customers never offers roadside, tow or detailing", () => {
  const c = consumerServices(SVC);
  for (const k of ["tow", "detailing", "jump_start", "fuel_delivery", "tires"]) assert.ok(!c.includes(k), k);
  assert.ok(validateConfig("services", { ...SVC, tow: { ...SVC.tow, consumer: true } }).some((e) => /never offered/.test(e)));
  assert.ok(validateConfig("services", { ...SVC, oil_change: { ...SVC.oil_change, pricing: "maybe" } }).length);
  const { errors } = validateDraft({ serviceTypes: ["tow"], mode: "expert" }, SVC, DEFAULT_CONFIG.engine, SRQ, ST0);
  assert.ok(errors.some((e) => /not offered/.test(e)));
});
test("service instant price: SF county average, one trip fee per visit, flat battery", () => {
  const sf = countyOf("06075");
  const p = priceInstant(["oil_change", "brakes"], SVC, sf, SLP);
  assert.deepEqual(p.lines.map((l) => [l.kind, l.amount]), [["labor", 60], ["labor", 180], ["trip", 25]]);
  assert.equal(p.subtotal, 265);
  const b = priceInstant(["battery"], SVC, sf, SLP);
  assert.deepEqual(b.lines.map((l) => l.amount), [85]); assert.equal(b.subtotal, 85);
  assert.equal(priceInstant(["diagnostics", "ev_high_voltage"], SVC, sf, SLP), null); // no standard time -> cannot be fixed
});
test("voucher: min spend before voucher, expiry, one claim, reserved for this request only, double redeem", () => {
  const v = newVoucher("c1", VCFG, 1, "home", ST0);
  assert.equal(v.expiresAt, new Date(ST0 + 180 * 86400000).toISOString());
  assert.equal(voucherStatus(v, ST0), "available");
  assert.deepEqual(voucherDecision(v, VCFG, 85, ST0), { applies: true, amount: 25 });
  assert.equal(voucherDecision(v, VCFG, 49.99, ST0).reason, "min_spend");
  assert.equal(voucherDecision(v, VCFG, 50, ST0).applies, true);
  assert.equal(voucherDecision(v, VCFG, 85, ST0 + 181 * 86400000).reason, "expired");
  assert.equal(voucherStatus(v, ST0 + 181 * 86400000), "expired");
  assert.equal(voucherDecision(v, { ...VCFG, enabled: false }, 85, ST0).reason, "disabled");
  assert.equal(voucherDecision(null, VCFG, 85, ST0).reason, "not_claimed");
  const reserved = { ...v, status: "reserved", reservedFor: "srq_a" };
  assert.equal(voucherDecision(reserved, VCFG, 85, ST0, "srq_a").applies, true);  // re-dispatch of the same request
  assert.equal(voucherDecision(reserved, VCFG, 85, ST0, "srq_b").reason, "reserved_elsewhere");
  const released = { ...reserved, status: "available", reservedFor: undefined };
  assert.equal(voucherDecision(released, VCFG, 85, ST0, "srq_b").applies, true); // cancel gave it back
  assert.equal(voucherDecision({ ...v, status: "redeemed" }, VCFG, 85, ST0).reason, "already_used");
  const priced = withVoucher([{ label: "Oil change", kind: "labor", amount: 60 }, { label: "Trip fee", kind: "trip", amount: 25 }], 85, { applies: true, amount: 25 });
  assert.equal(priced.total, 60); assert.equal(priced.lines.at(-1).kind, "voucher"); assert.equal(priced.lines.at(-1).amount, -25);
  assert.ok(validateConfig("voucher", { ...VCFG, fundedBy: "mechanic" }).length, "never mechanic-funded");
  assert.ok(validateConfig("voucher", { ...VCFG, minSpend: 10 }).length, "min spend >= amount");
  assert.equal(DEFAULT_CONFIG.voucher.enabled, false, "seed is OFF; dev turns it on by config version");
});
test("quote versioning: re-quote = v+1, stale or expired accept refused, lines totalled server-side", () => {
  const v = validateLines([{ label: "Diagnosis", kind: "labor", amount: 89.999 }, { label: "Trip", kind: "trip", amount: 25 }], SRQ);
  assert.deepEqual(v.errors, []); assert.equal(v.total, 115);
  assert.ok(validateLines([{ label: "Discount", kind: "voucher", amount: 25 }], SRQ).errors.length, "mechanic cannot add a voucher line");
  assert.ok(validateLines([{ label: "x", kind: "labor", amount: -5 }], SRQ).errors.length);
  assert.ok(validateLines([], SRQ).errors.length);
  const q1 = nextQuote(null, { ...v, slotStart: "a", slotEnd: "b" }, SRQ, ST0);
  const q2 = nextQuote(q1, { ...v, total: 99, slotStart: "a", slotEnd: "b" }, SRQ, ST0 + 1000);
  assert.equal(q1.version, 1); assert.equal(q2.version, 2);
  assert.equal(acceptError(q2, 1, ST0 + 2000), "quote_changed");
  assert.equal(acceptError(q2, 2, ST0 + 2000), null);
  assert.equal(acceptError(q2, 2, ST0 + 49 * 3600000), "quote_expired");
  const draft = { windowStart: "2027-01-11T16:00:00Z", windowEnd: "2027-01-11T20:00:00Z" };
  assert.equal(slotError("2027-01-11T17:00:00Z", "2027-01-11T18:00:00Z", draft, ST0), null);
  assert.equal(slotError("2027-01-11T19:30:00Z", "2027-01-11T21:00:00Z", draft, ST0), "slot_outside_window");
  const row = { quotes: { a: { ...q1, sentAt: "2027-01-10T18:00:01Z" }, b: { ...q2, status: "declined" } } };
  assert.deepEqual(liveQuotes(row, ST0).map((q) => q.mechanicUserId), ["a"]);
});
test("service status: instant engine statuses + job map to the contract; mechanic sees not_chosen", () => {
  assert.equal(customerStatus({ status: "offered" }), "matching");
  assert.equal(customerStatus({ status: "no_match" }), "no_mechanic");
  assert.equal(customerStatus({ status: "booked", jobId: "j" }, { status: "in_progress" }), "in_progress");
  assert.equal(customerStatus({ status: "booked", jobId: "j" }, { status: "arrived", pendingChange: { status: "pending" } }), "change_requested");
  assert.equal(customerStatus({ status: "booked", jobId: "j" }, { status: "completed" }), "completed");
  assert.equal(customerStatus({ status: "quote_ready" }), "quote_ready");
  const row = { status: "booked", jobId: "j", mechanicUserId: "a", quotes: { a: { status: "accepted" }, b: { status: "sent" } } };
  assert.equal(mechanicQuoteStatus(row, "a", {}).myQuoteStatus, "accepted");
  assert.equal(mechanicQuoteStatus(row, "b", {}).myQuoteStatus, "not_chosen");
  assert.equal(mechanicQuoteStatus({ status: "awaiting_quote" }, "c", { status: "declined" }).status, "declined");
});
test("service ids: retried submit and repeated completion are deterministic", () => {
  assert.equal(requestIdFor("u1", "key-123456"), requestIdFor("u1", "key-123456"));
  assert.notEqual(requestIdFor("u1", "key-123456"), requestIdFor("u2", "key-123456"));
  assert.equal(serviceRecordIdFor("job_1"), serviceRecordIdFor("job_1"));
  assert.match(serviceRecordIdFor("job_1"), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
test("matcher: a multi-service visit needs every capability and takes the summed time", () => {
  const combo = combineServices(SVC, ["oil_change", "brakes"]);
  assert.equal(combo.typicalMinutes, 135); assert.equal(combo.requiresVerified, true);
  const onlyOil = mech("a", { profile: { capabilities: { basic_maintenance: { status: "claimed" } } } });
  const both = mech("b");
  const r = match(req({ serviceTypes: ["oil_change", "brakes"] }), [onlyOil, both], config, NOW);
  assert.deepEqual(r.matches.map((m) => m.mechanicUserId), ["b"]);
  assert.equal(r.rejected[0].reason, "missing_capability");
  const m = r.matches[0];
  assert.equal((Date.parse(m.endAt) - Date.parse(m.arrivalAt)) / 60000, 135);
});
test("service pushes + emails carry no address, name or ZIP", () => {
  const t = pushText("quote_request", { label: "Brakes", requestId: "srq_1" }, TZ);
  assert.equal(t.data.type, "quote_request"); assert.doesNotMatch(t.body, /\d{5}/);
  const e = renderEmail("booked", { firstName: "Ann", service: "Oil change", vehicle: { year: 2020, make: "Honda", model: "Civic" }, when: "Fri 10:00 AM" }, "dev");
  assert.match(e.subject, /Carsido/); assert.match(e.text, /charged by your mechanic's business/); assert.doesNotMatch(e.html, /srq_/);
});

// A tiny in-memory DynamoDB for the completion path (only what completeService uses).
function memDdb(tables) {
  class C { constructor(input) { this.input = input; } }
  const cmd = { GetCommand: class extends C {}, PutCommand: class extends C {}, QueryCommand: class extends C {}, UpdateCommand: class extends C {},
    TransactWriteCommand: class extends C {}, BatchGetCommand: class extends C {} };
  const keyOf = (k) => JSON.stringify(Object.keys(k).sort().map((x) => [x, k[x]]));
  const tbl = (n) => (tables[n] ||= new Map());
  const cancel = () => Object.assign(new Error("cancel"), { name: "TransactionCanceledException" });
  const ccfE = () => Object.assign(new Error("ccf"), { name: "ConditionalCheckFailedException" });
  const keyFields = { R: ["requestId"], J: ["jobId"], V: ["customerUserId", "entry"], SRQ: ["serviceId", "vehicleId"], VEH: ["vin", "userId"] };
  const keyFor = (name, item) => Object.fromEntries(keyFields[name].map((f) => [f, item[f]]));
  function applyUpdate(name, i) {
    const it = tbl(name).get(keyOf(i.Key)) || { ...i.Key };
    const v = i.ExpressionAttributeValues || {}, n = i.ExpressionAttributeNames || {};
    const c = i.ConditionExpression || "";
    if (c.includes("attribute_not_exists(completedNotifiedAt)") && it.completedNotifiedAt) throw ccfE();
    if (c.includes("reservedFor = :rid") && c.startsWith("#s = :r") && !(it.status === v[":r"] && it.reservedFor === v[":rid"])) throw ccfE();
    if (c.includes("voucher.#vs = :res") && it.voucher?.status !== "reserved") throw ccfE();
    if (c.includes("NOT contains(serviceRecords, :sid)") && (it.serviceRecords || []).includes(v[":sid"])) throw ccfE();
    const setPart = i.UpdateExpression.replace(/^SET /, "").split(" REMOVE ")[0];
    for (const a of setPart.split(/,\s*(?![^()]*\))/)) {
      const [lhs, rhs] = a.split(" = ").map((x) => x.trim());
      const field = n[lhs] || lhs;
      if (rhs.startsWith("list_append")) { const m = rhs.match(/:(\w+)\)$/); it[field] = [...(it[field] || []), ...v[`:${m[1]}`]]; }
      else it[field] = v[rhs];
    }
    tbl(name).set(keyOf(i.Key), it);
  }
  const ddb = { async send(c) {
    const i = c.input;
    if (c instanceof cmd.GetCommand) return { Item: tbl(i.TableName).get(keyOf(i.Key)) };
    if (c instanceof cmd.UpdateCommand) { applyUpdate(i.TableName, i); return {}; }
    if (c instanceof cmd.PutCommand) { tbl(i.TableName).set(keyOf(keyFor(i.TableName, i.Item)), i.Item); return {}; }
    if (c instanceof cmd.TransactWriteCommand) {
      for (const x of i.TransactItems) {
        if (x.Put && x.Put.ConditionExpression?.startsWith("attribute_not_exists") && tbl(x.Put.TableName).has(keyOf(keyFor(x.Put.TableName, x.Put.Item)))) throw cancel();
      }
      try { for (const x of i.TransactItems) if (x.Update) { const copy = new Map(tbl(x.Update.TableName)); try { applyUpdate(x.Update.TableName, x.Update); } catch (e) { tables[x.Update.TableName] = copy; throw e; } } }
      catch { throw cancel(); }
      for (const x of i.TransactItems) if (x.Put) tbl(x.Put.TableName).set(keyOf(keyFor(x.Put.TableName, x.Put.Item)), x.Put.Item);
      return {};
    }
    throw new Error("unsupported " + c.constructor.name);
  } };
  return { ddb, cmd };
}

test("completion is idempotent: ONE service record, voucher redeemed once, one email, only for the customer's own car", async () => {
  const tables = {};
  const { ddb, cmd } = memDdb(tables);
  const emails = [];
  const cfg = { services: { value: SVC, version: 3 }, serviceRequests: { value: SRQ, version: 1 }, voucher: { value: VCFG, version: 2 } };
  const svc = makeServiceRequests({ ddb, T: { request: "R", job: "J", voucher: "V", serviceRecord: "SRQ", vehicle: "VEH", quoteInvite: "QI" }, cmd,
    loadAll: async (keys) => Object.fromEntries(keys.map((k) => [k, cfg[k]])), getProfile: async () => null, dispatcher: () => null,
    runMatch: async () => ({}), push: async () => {}, email: async (kind) => { emails.push(kind); }, photoUrl: null,
    coverage: {}, county: () => null });
  const vin = "1HGCM82633A004352";
  tables.VEH = new Map([[JSON.stringify([["userId", "cust"], ["vin", vin]]), { vin, userId: "cust", mileage: 40000, serviceRecords: ["old"] }]]);
  tables.V = new Map([[JSON.stringify([["customerUserId", "cust"], ["entry", "voucher"]]), { customerUserId: "cust", entry: "voucher", status: "reserved", reservedFor: "srq_1", amount: 25 }]]);
  const row = { requestId: "srq_1", kind: "service", customerUserId: "cust", customerEmail: "a@e2e.carsido.com",
    draft: { serviceTypes: ["oil_change"], vehicle: { garageVehicleId: vin, year: 2003, make: "Honda", model: "Accord", mileage: 41000 } },
    pricing: { lines: [{ label: "Oil change", kind: "labor", amount: 60 }, { label: "Trip fee", kind: "trip", amount: 25 }], subtotal: 85, total: 60 },
    voucher: { status: "reserved", amount: 25 } };
  tables.R = new Map([[JSON.stringify([["requestId", "srq_1"]]), row]]);
  const job = { jobId: "job_x", requestId: "srq_1", kind: "service", masterMechanicId: "shop-1", mechanicUserId: "m1" };
  await svc.completeService(job, ST0);
  await svc.completeService(job, ST0 + 5000);  // a retry / repeated "completed"
  const records = [...(tables.SRQ || new Map()).values()];
  assert.equal(records.length, 1);
  assert.equal(records[0].serviceId, serviceRecordIdFor("job_x"));
  assert.equal(records[0].vehicleId, vin); assert.equal(records[0].mechanicId, "shop-1"); assert.deepEqual(records[0].serviceDetails, ["Oil change"]);
  const veh = [...tables.VEH.values()][0];
  assert.deepEqual(veh.serviceRecords, ["old", serviceRecordIdFor("job_x")]); assert.equal(veh.mileage, 41000);
  const vstate = [...tables.V.values()].find((x) => x.entry === "voucher");
  assert.equal(vstate.status, "redeemed");
  assert.equal([...tables.V.values()].filter((x) => x.kind === "redeemed").length, 1);
  assert.deepEqual(emails, ["completed"]);
  const saved = [...tables.R.values()][0];
  assert.equal(saved.record.serviceRecordId, serviceRecordIdFor("job_x"));

  // Not the customer's car: no record.
  tables.R.set(JSON.stringify([["requestId", "srq_2"]]), { ...row, requestId: "srq_2", voucher: null, draft: { ...row.draft, vehicle: { ...row.draft.vehicle, garageVehicleId: "SOMEONEELSE000000" } } });
  await svc.completeService({ ...job, jobId: "job_y", requestId: "srq_2" }, ST0);
  assert.equal(tables.SRQ.size, 1);
});

// ══ Round 3, backend B (Dec 24 2026): policy, offenders, reminders, live location, web push, findings ══
import { isLate, lateFeeAmount, cancelDecision, customerNoShowCheck, mechanicNoShow, proposalWindowErrors, appointmentStart } from "./policy.mjs";
import { computeStanding, consequence, effectivePolicy, offenseCopy } from "./offenders.mjs";
import { planFor, dueItems, makeReminders, reminderCopy } from "./reminders.mjs";
import { locationWindow, cleanPosition, sharingOn } from "./liveLocation.mjs";
import { encryptPayload, decryptPayload, vapidAuth, generateVapidKeys, cleanSubscription, customerPushText, b64u, unb64u } from "./webPush.mjs";
import { needsDiagnosis, cleanCredit, withDiagnosticCredit, cleanFindings } from "./findings.mjs";
import { mechanicText } from "./serviceExtras.mjs";
import { createECDH, randomBytes, verify as cverify, createPublicKey } from "node:crypto";

const R3CP = DEFAULT_CONFIG.cancellationPolicy;
const R3T0 = Date.parse("2027-01-12T18:00:00.000Z"); // appointment start
const R3HR = 3600000;

test("policy: free until exactly 24 h before; late inside", () => {
  assert.equal(isLate(R3T0, R3T0 - 24 * R3HR, R3CP), false);
  assert.equal(isLate(R3T0, R3T0 - 24 * R3HR + 1, R3CP), true);
  assert.equal(isLate(R3T0, R3T0 - 2 * R3HR, R3CP), true);
});

test("policy: late fee = max($25, 50% of the estimate subtotal before the voucher)", () => {
  assert.equal(lateFeeAmount(120, R3CP), 60);
  assert.equal(lateFeeAmount(30, R3CP), 25);
  assert.equal(lateFeeAmount(85.5, R3CP), 42.75);
  const row = { pricing: { subtotal: 85, total: 60 }, draft: { windowStart: iso(R3T0) } };
  const job = { status: "booked", startAt: iso(R3T0) };
  assert.deepEqual([cancelDecision(row, job, R3T0 - 30 * R3HR, R3CP).fee, cancelDecision(row, job, R3T0 - 30 * R3HR, R3CP).late], [0, false]);
  const late = cancelDecision(row, job, R3T0 - 3 * R3HR, R3CP);
  assert.equal(late.late, true); assert.equal(late.fee, 42.5); assert.equal(late.hoursBefore, 3);
  const waived = cancelDecision({ ...row, freeCancel: { reason: "reschedule_declined" } }, job, R3T0 - 3 * R3HR, R3CP);
  assert.equal(waived.waived, true); assert.equal(waived.fee, 0);
  assert.equal(cancelDecision(row, null, R3T0 - 3 * R3HR, R3CP).late, false, "not booked yet = always free");
  assert.equal(appointmentStart(row, null), R3T0);
});

test("policy: customer no-show only after arrival + grace; mechanic no-show = still booked at start + grace", () => {
  const arrived = { status: "arrived", arrivedAt: iso(R3T0), startAt: iso(R3T0) };
  assert.equal(customerNoShowCheck(arrived, R3T0 + 14 * 60000, R3CP).reason, "too_early_for_no_show");
  assert.equal(customerNoShowCheck(arrived, R3T0 + 15 * 60000, R3CP).ok, true);
  assert.equal(customerNoShowCheck({ status: "en_route" }, R3T0, R3CP).reason, "not_arrived");
  assert.equal(mechanicNoShow({ status: "booked", startAt: iso(R3T0) }, R3T0 + 14 * 60000, R3CP), false);
  assert.equal(mechanicNoShow({ status: "booked", startAt: iso(R3T0) }, R3T0 + 15 * 60000, R3CP), true);
  assert.equal(mechanicNoShow({ status: "en_route", startAt: iso(R3T0) }, R3T0 + 60 * 60000, R3CP), false);
});

test("policy: proposal window rules", () => {
  const eng = DEFAULT_CONFIG.engine;
  assert.deepEqual(proposalWindowErrors(iso(R3T0), iso(R3T0 + 2 * R3HR), R3T0 - R3HR, eng), []);
  assert.ok(proposalWindowErrors(iso(R3T0), iso(R3T0 + 10 * 60000), R3T0 - R3HR, eng).length);
  assert.ok(proposalWindowErrors(iso(R3T0), iso(R3T0 + 2 * R3HR), R3T0 + 1, eng).length, "past");
  assert.ok(proposalWindowErrors("x", iso(R3T0), R3T0, eng).length);
});

test("offenders: rolling 90-day count, warn at 1 and 2, block at 3, sticky until lift", () => {
  const pol = effectivePolicy(DEFAULT_CONFIG.offenderPolicy, "customer");
  const day = 86400000;
  const off = (daysAgo, kind = "late_cancel") => ({ kind, offense: true, at: iso(R3T0 - daysAgo * day) });
  assert.equal(computeStanding([], pol, R3T0).status, "ok");
  assert.equal(computeStanding([off(91)], pol, R3T0).offenses90d, 0, "older than 90 days does not count");
  const one = computeStanding([off(10)], pol, R3T0);
  assert.deepEqual([one.status, one.offenses90d], ["warned", 1]);
  assert.equal(consequence(computeStanding([], pol, R3T0), one, pol), "warn");
  const two = computeStanding([off(10), off(5)], pol, R3T0);
  assert.equal(consequence(one, two, pol), "warn");
  const three = computeStanding([off(10), off(5), off(1)], pol, R3T0);
  assert.equal(consequence(two, three, pol), "block");
  const withBlock = [off(10), off(5), off(1), { kind: "block", at: iso(R3T0 - day + 1) }];
  assert.equal(computeStanding(withBlock, pol, R3T0).status, "blocked");
  assert.equal(computeStanding(withBlock, effectivePolicy(DEFAULT_CONFIG.offenderPolicy, "mechanic"), R3T0, "mechanic").status, "paused");
  assert.equal(computeStanding(withBlock, pol, R3T0 + 200 * day).status, "blocked", "a block does not silently expire");
  const lifted = computeStanding([...withBlock, { kind: "lift", at: iso(R3T0) }], pol, R3T0 + 1000);
  assert.deepEqual([lifted.status, lifted.offenses90d], ["ok", 0], "a lift clears the block and the count");
  assert.equal(effectivePolicy({ ...DEFAULT_CONFIG.offenderPolicy, mechanic: { blockAt: 5 } }, "mechanic").blockAt, 5);
  for (const side of ["customer", "mechanic"]) for (const w of ["warn", "block"]) {
    const c = offenseCopy(side, w, "late_cancel", 2, pol);
    assert.ok(c.subject && c.push.title && !/\$|street|address/i.test(JSON.stringify(c.push)));
  }
});

test("reminders: plan = 24 h + 2 h + location window + no-show check; past items dropped; keys carry the start", () => {
  const cfg = { reminders: DEFAULT_CONFIG.reminders, liveLocation: DEFAULT_CONFIG.liveLocation, cancellationPolicy: R3CP };
  const plan = planFor(iso(R3T0), cfg, R3T0 - 48 * R3HR);
  assert.deepEqual(plan.map((p) => p.kind), ["reminder", "reminder", "location", "noshow"]);
  assert.equal(plan[0].at, iso(R3T0 - 24 * R3HR)); assert.equal(plan[1].at, iso(R3T0 - 2 * R3HR));
  assert.equal(plan[3].at, iso(R3T0 + 15 * 60000));
  assert.deepEqual(planFor(iso(R3T0), cfg, R3T0 - 5 * R3HR).map((p) => p.kind), ["reminder", "location", "noshow"], "booked 5 h ahead: no 24 h reminder");
  const moved = planFor(iso(R3T0 + 24 * R3HR), cfg, R3T0 - 48 * R3HR);
  assert.ok(moved.every((p) => !plan.some((q) => q.key === p.key)), "a reschedule never re-uses a key");
});

test("reminders: dueItems sends each key once, skips stale reminders, never skips the no-show check", () => {
  const cfg = { reminders: DEFAULT_CONFIG.reminders, liveLocation: DEFAULT_CONFIG.liveLocation, cancellationPolicy: R3CP };
  const plan = planFor(iso(R3T0), cfg, R3T0 - 48 * R3HR);
  const a = dueItems(plan, [], R3T0 - 24 * R3HR + 60000);
  assert.deepEqual(a.send.map((x) => x.offset), [1440]); assert.equal(a.nextAt, iso(R3T0 - 2 * R3HR));
  assert.equal(dueItems(plan, [a.send[0].key], R3T0 - 24 * R3HR + 120000).send.length, 0, "already sent");
  const late = dueItems(plan, [], R3T0 - 20 * R3HR);
  assert.deepEqual([late.skip.map((x) => x.offset), late.send.length], [[1440], 0]);
  const after = dueItems(plan, plan.slice(0, 3).map((x) => x.key), R3T0 + 5 * R3HR);
  assert.deepEqual(after.send.map((x) => x.kind), ["noshow"]);
  assert.ok(!/\$/.test(JSON.stringify(reminderCopy("customer", 1440, { service: "Oil change", vehicle: { year: 2019, make: "Honda", model: "Civic" }, when: "Tue 10:00 AM" }))));
});

test("reminders: two overlapping sweeps send the 24 h reminder exactly once (conditional claim)", async () => {
  const startIso = iso(R3T0);
  const db = {
    row: { requestId: "r1", status: "booked", jobId: "j1", customerUserId: "c1", customerEmail: "c@x", draft: { serviceTypes: ["oil_change"] },
      reminderPlan: planFor(startIso, { reminders: DEFAULT_CONFIG.reminders, liveLocation: DEFAULT_CONFIG.liveLocation, cancellationPolicy: R3CP }, R3T0 - 48 * R3HR), remindersSent: [] },
    job: { jobId: "j1", status: "booked", startAt: startIso, mechanicUserId: "m1" },
  };
  class C { constructor(input) { this.input = input; } }
  class GetCommand extends C {} class QueryCommand extends C {} class UpdateCommand extends C {}
  const ddb = { async send(c) {
    if (c instanceof GetCommand) return { Item: structuredClone(c.input.Key.jobId ? db.job : db.row) };
    if (c instanceof QueryCommand) return { Items: [{ requestId: "r1" }] };
    const i = c.input;
    if (i.ConditionExpression?.startsWith("NOT contains(remindersSent")) {
      const k = i.ExpressionAttributeValues[":key"];
      if (db.row.remindersSent.includes(k)) throw Object.assign(new Error("ccf"), { name: "ConditionalCheckFailedException" });
      db.row.remindersSent.push(k); return {};
    }
    return {};
  } };
  const sent = [];
  const rem = makeReminders({ ddb, T: { request: "R", job: "J" }, cmd: { GetCommand, QueryCommand, UpdateCommand },
    loadAll: async () => ({ reminders: { value: DEFAULT_CONFIG.reminders }, liveLocation: { value: DEFAULT_CONFIG.liveLocation }, cancellationPolicy: { value: R3CP } }),
    getProfile: async () => ({ timeZone: TZ }), labelsOf: async () => ["Oil change"], formatLocalTime: () => "Tue 10:00 AM",
    notifyCustomer: async (id, kind) => { sent.push(`c:${kind}`); return {}; }, pushMechanic: async (id, kind) => { sent.push(`m:${kind}`); return {}; },
    email: async (kind, to) => { sent.push(`e:${to}`); return {}; }, onMechanicNoShow: async () => ({}) });
  const at = R3T0 - 24 * R3HR + 30000;
  await Promise.all([rem.sweep(at), rem.sweep(at)]);
  await rem.sweep(at + 60000);
  assert.deepEqual(sent.sort(), ["c:reminder", "e:c@x", "m:reminder"]);
  assert.equal(db.row.remindersSent.length, 1);
});

test("live location: visible only from start - 20 min (or on the way) until arrival", () => {
  const cfg = DEFAULT_CONFIG.liveLocation;
  const job = { status: "booked", startAt: iso(R3T0) };
  const early = locationWindow(job, cfg, R3T0 - 21 * 60000);
  assert.deepEqual([early.open, early.availableAt], [false, iso(R3T0 - 20 * 60000)]);
  assert.equal(locationWindow(job, cfg, R3T0 - 20 * 60000).open, true);
  assert.equal(locationWindow({ ...job, status: "en_route" }, cfg, R3T0 - 3 * R3HR).open, true, "On my way opens it early");
  for (const s of ["arrived", "in_progress", "completed", "cancelled"]) assert.equal(locationWindow({ ...job, status: s }, cfg, R3T0).open, false, s);
  assert.equal(locationWindow(null, cfg, R3T0).open, false);
  assert.ok(cleanPosition({ lat: 91, lng: 0 }).error);
  assert.deepEqual(cleanPosition({ lat: 37.1234567, lng: -122.1, heading: 90.4, speed: 12.34 }).pos, { lat: 37.123457, lng: -122.1, heading: 90, speed: 12.3 });
  assert.equal(sharingOn({ locationSharing: { enabled: true } }), true);
  assert.equal(sharingOn({ locationConsent: true }), false, "the old home-base consent is not live-location consent");
});

test("web push: RFC 8291 test vector, round trip, VAPID ES256 JWT verifies", () => {
  const rfc = { uaPriv: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", uaPub: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg", asPriv: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", salt: "DGv6ra1nlYgDCS1FRnbzlw",
    expect: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN" };
  const out = encryptPayload({ keys: { p256dh: rfc.uaPub, auth: rfc.auth } }, "When I grow up, I want to be a watermelon", { salt: unb64u(rfc.salt), asPrivate: unb64u(rfc.asPriv) });
  assert.equal(b64u(out), rfc.expect);
  const ua = createECDH("prime256v1"); ua.generateKeys(); const auth = randomBytes(16);
  const msg = JSON.stringify({ title: "Your mechanic is on the way", body: "Tap to see them on the map." });
  assert.equal(decryptPayload(encryptPayload({ keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) } }, msg), ua.getPrivateKey(), auth), msg);
  const v = { ...generateVapidKeys(), subject: "mailto:noreply@zoooom.app" };
  const h = vapidAuth("https://fcm.googleapis.com/fcm/send/abc", v, R3T0);
  const [hd, cl, sig] = h.match(/t=([^,]+)/)[1].split(".");
  const pub = unb64u(v.publicKey);
  const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) } });
  assert.ok(cverify("sha256", Buffer.from(`${hd}.${cl}`), { key, dsaEncoding: "ieee-p1363" }, unb64u(sig)));
  const claims = JSON.parse(unb64u(cl));
  assert.equal(claims.aud, "https://fcm.googleapis.com"); assert.ok(claims.exp - R3T0 / 1000 <= 86400);
  assert.ok(h.endsWith(`k=${v.publicKey}`));
});

test("web push: only browser push services; lock-screen text never has an address or a price", () => {
  const keys = { p256dh: b64u(Buffer.concat([Buffer.from([4]), randomBytes(64)])), auth: b64u(randomBytes(16)) };
  assert.ok(cleanSubscription({ endpoint: "https://updates.push.services.mozilla.com/wpush/v2/x", keys }).sub);
  assert.ok(cleanSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys }).sub);
  assert.ok(cleanSubscription({ endpoint: "https://web.push.apple.com/x", keys }).sub);
  assert.equal(cleanSubscription({ endpoint: "https://evil.example.com/x", keys }).error, "unsupported_push_service");
  assert.equal(cleanSubscription({ endpoint: "http://fcm.googleapis.com/x", keys }).error, "unsupported_push_service");
  assert.equal(cleanSubscription({ endpoint: "https://fcm.googleapis.com.evil.com/x", keys }).error, "unsupported_push_service");
  assert.ok(cleanSubscription({ endpoint: "https://fcm.googleapis.com/x", keys: { ...keys, auth: "abc" } }).error);
  for (const k of ["request_sent", "quote_ready", "booked", "location_available", "on_the_way", "arrived", "completed", "rebooking", "no_mechanic",
    "reschedule_proposed", "reschedule_accepted", "reschedule_declined", "change_requested", "findings", "no_show", "payment_action_required", "status_changed"]) {
    const t = customerPushText(k, { when: "Tue 10:00 AM" });
    assert.ok(t?.title, k);
    assert.ok(!/\$|\d{3,} \w+ (st|ave|street|road)/i.test(`${t.title} ${t.body}`), k);
  }
  assert.equal(customerPushText("nope"), null);
  for (const k of ["reschedule_requested", "reschedule_accepted", "reschedule_declined", "mechanic_no_show"]) assert.ok(mechanicText(k, { label: "Oil change" }).title);
});

test("findings: needsDiagnosis, diagnostic fee credit applied once, findings validation", () => {
  assert.equal(needsDiagnosis({ mode: "quote", draft: { mode: "guided", serviceTypes: [] } }), true);
  assert.equal(needsDiagnosis({ mode: "quote", draft: { mode: "expert", serviceTypes: ["electrical"] } }), false);
  assert.equal(needsDiagnosis({ mode: "quote", draft: { mode: "expert", serviceTypes: ["diagnostics"] } }), true);
  assert.equal(needsDiagnosis({ mode: "instant", draft: { mode: "expert", symptom: "x", serviceTypes: ["oil_change"] } }), false);
  assert.deepEqual(cleanCredit(undefined, 99), { credit: 0 });
  assert.ok(cleanCredit(120, 99).error); assert.ok(cleanCredit(-1, 99).error);
  assert.deepEqual(cleanCredit(89, 114), { credit: 89 });
  const p0 = { lines: [{ label: "Diagnosis", kind: "labor", amount: 89 }, { label: "Brake pads", kind: "parts", amount: 200 }, { label: "Carsido $25 voucher", kind: "voucher", amount: -25 }], subtotal: 289, total: 264 };
  const p1 = withDiagnosticCredit(p0, 89);
  assert.deepEqual([p1.subtotal, p1.total, p1.lines.at(-1).kind, p1.lines.at(-2).kind], [200, 175, "voucher", "credit"]);
  assert.equal(withDiagnosticCredit(p1, 89), p1, "never twice");
  const pre = "findings/m1/j1/";
  assert.ok(cleanFindings({ notes: "Misfire cyl 1", codes: "p0301, P0300", photoKeys: [`${pre}a.jpg`] }, pre).findings.codes.includes("P0301"));
  assert.ok(cleanFindings({ notes: "", codes: [] }, pre).errors);
  assert.ok(cleanFindings({ notes: "x", photoKeys: ["findings/m2/j1/a.jpg"] }, pre).errors, "another job's photo");
  assert.ok(cleanFindings({ notes: "x", codes: ["<script>"] }, pre).errors);
});

test("round 3 config keys validate (defaults ok, bad values refused)", () => {
  for (const k of ["cancellationPolicy", "offenderPolicy", "reminders", "liveLocation"]) assert.deepEqual(validateConfig(k, DEFAULT_CONFIG[k]), [], k);
  assert.ok(validateConfig("cancellationPolicy", { ...R3CP, lateFeePct: 150 }).length);
  assert.ok(validateConfig("offenderPolicy", { windowDays: 90, warnAt: [3], blockAt: 3 }).length);
  assert.ok(validateConfig("offenderPolicy", { ...DEFAULT_CONFIG.offenderPolicy, bogus: 1 }).length);
  assert.ok(validateConfig("reminders", { offsetsMinutes: [120, 120], email: true, push: true }).length);
  assert.ok(validateConfig("liveLocation", { visibleMinutesBefore: 500, positionTtlMinutes: 120 }).length);
});

test("offenders: a lift clears events stamped later than the wall clock (lift is ordered after the newest event)", async () => {
  const { makeOffenders: mk } = await import("./offenders.mjs");
  const rows = [];
  class PutCommand { constructor(i) { this.input = i; } }
  class QueryCommand { constructor(i) { this.input = i; } }
  class UpdateCommand { constructor(i) { this.input = i; } }
  const ddb = { send: async (c) => {
    if (c instanceof PutCommand) { const i = c.input.Item; const k = rows.findIndex((r) => r.subject === i.subject && r.entry === i.entry); if (k >= 0) rows[k] = i; else rows.push(i); return {}; }
    if (c instanceof QueryCommand) { const v = c.input.ExpressionAttributeValues; return { Items: rows.filter((r) => r.subject === v[":s"] && r.entry.startsWith(v[":e"])) }; }
    return {};
  } };
  const o = mk({ ddb, T: { offense: "o", profile: "p" }, cmd: { PutCommand, QueryCommand, UpdateCommand },
    loadAll: async () => ({ offenderPolicy: { value: { windowDays: 90, warnAt: [1, 2], blockAt: 3, customer: {}, mechanic: {} } } }) });
  const now = Date.parse("2026-12-24T20:00:00Z"), future = now + 10 * 3600000;
  for (const [k, at] of [["no_show", future], ["block", future]]) rows.push({ subject: "mechanic#m1", entry: `evt#${new Date(at).toISOString()}#${k}`, at: new Date(at).toISOString(), kind: k, offense: k !== "block" });
  const r = await o.lift("mechanic", "m1", "reviewed", "staff:x", now);
  assert.equal(r.standing.status, "ok");
  assert.equal(r.standing.offenses90d, 0);
});

// ── ONE SERVICE AREA (Dec 26 2026): the shop listing's area wins; jobs radius is a tighter limit ──
import { listingArea, effectiveArea } from "./engine.mjs";

test("service area: listing area is used instead of the jobs homeBase", () => {
  const listing = listingArea({ isMobileService: true, serviceRadius: 60, serviceRadiusUnit: "miles",
    serviceAreaLatitude: SJ.lat, serviceAreaLongitude: SJ.lng, mobileServiceAddress: "San Jose, CA" });
  assert.equal(listing.radiusMiles, 60);
  // homeBase SF with 20 mi would reach the Mission; a 5 mi listing around SJ must not.
  const small = listingArea({ isMobileService: true, serviceRadius: 5, serviceAreaLatitude: SJ.lat, serviceAreaLongitude: SJ.lng });
  const r = match(req(), [{ ...mech("x"), listing: small }], config, NOW);
  assert.equal(r.rejected[0].reason, "outside_service_area");
  const ok = match(req(), [{ ...mech("y"), listing }], config, NOW);
  assert.equal(ok.matches.length, 1);
  assert.equal(ok.matches[0].areaSource, "shop_listing");
});

test("service area: jobsRadiusLimitMiles narrows the listing area, never widens it", () => {
  const listing = listingArea({ isMobileService: true, serviceRadius: 60, serviceAreaLatitude: SJ.lat, serviceAreaLongitude: SJ.lng });
  const narrowed = match(req(), [{ ...mech("x", { profile: { jobsRadiusLimitMiles: 10 } }), listing }], config, NOW);
  assert.equal(narrowed.rejected[0].reason, "outside_service_area");
  const a = effectiveArea({ jobsRadiusLimitMiles: 90 }, listing, config.engine);
  assert.equal(a.radiusMiles, 60);
  assert.equal(a.limitMiles, null);
  assert.equal(effectiveArea({ jobsRadiusLimitMiles: 10 }, listing, config.engine).radiusMiles, 10);
});

test("service area: km listing converts; no listing falls back to homeBase; none -> no_home_base", () => {
  const km = listingArea({ mobile: true, serviceRadius: 16.09344, serviceRadiusUnit: "km", latitude: SF.lat, longitude: SF.lng });
  assert.equal(km.radiusMiles, 10);
  assert.equal(km.pinned, false);
  assert.equal(listingArea({ isMobileService: false, serviceRadius: 10, latitude: 1, longitude: 1 }), null);
  assert.equal(listingArea({ isMobileService: true, latitude: 1, longitude: 1 }), null);
  const fb = effectiveArea({ homeBase: SF, serviceRadiusMiles: 20 }, null, config.engine);
  assert.equal(fb.source, "jobs_setting");
  assert.equal(fb.radiusMiles, 20);
  const none = match(req(), [mech("n", { profile: { homeBase: null } })], config, NOW);
  assert.equal(none.rejected[0].reason, "no_home_base");
  // listing area and no homeBase: the listing center is the start point
  const listing = listingArea({ isMobileService: true, serviceRadius: 20, serviceAreaLatitude: SF.lat, serviceAreaLongitude: SF.lng });
  const r = match(req(), [{ ...mech("h", { profile: { homeBase: null } }), listing }], config, NOW);
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].origin, "home_base");
});

// ── Phone push to the consumer app (Dec 26 2026, phonePush.mjs) ──
import { makePhonePush, phoneMessage, servicePath, phonePushOn } from "./phonePush.mjs";

test("phone push: payloads carry the deep link + push tracking ids, iOS and Android", () => {
  const ids = { pushId: "p_1", campaignId: "svc_quote_ready" };
  const text = { title: "Your quote is ready", body: "Tap" };
  const ios = phoneMessage("ios", text, "quote_ready", { requestId: "r 1" }, ids);
  const apns = JSON.parse(JSON.parse(ios.Message).APNS);
  assert.equal(apns.aps.alert.title, "Your quote is ready");
  assert.equal(apns.url, "/dashboard/service/requests/r%201");
  assert.equal(apns.body.pushId, "p_1");
  assert.equal(apns.requestId, "r 1");
  assert.equal(ios.MessageAttributes["AWS.SNS.MOBILE.APNS.PUSH_TYPE"].StringValue, "alert");
  const and = phoneMessage("android", text, "quote_ready", {}, ids);
  const fcm = JSON.parse(JSON.parse(and.Message).GCM).fcmV1Message.message;
  assert.equal(fcm.data.campaignId, "svc_quote_ready");
  assert.equal(fcm.data.url, "/dashboard/service/appointments");
  assert.ok(Object.values(fcm.data).every((v) => typeof v === "string"));
  assert.equal(servicePath({}), "/dashboard/service/appointments");
  assert.equal(phonePushOn(null), true);
  assert.equal(phonePushOn({ servicePush: false }), false);
});

test("phone push: opt-out, no devices, send + event row, stale endpoint cleanup", async () => {
  const sent = [], ddbCalls = [];
  const cmd = Object.fromEntries(["QueryCommand", "DeleteCommand", "PutCommand", "UpdateCommand"].map((n) => [n, class { constructor(i) { this.n = n; this.i = i; } }]));
  let devices = [];
  const ddb = { send: async (c) => { ddbCalls.push(c); return c.n === "QueryCommand" ? { Items: devices } : {}; } };
  const sns = { send: async (c) => { sent.push(c); if (c.i.TargetArn === "arn:aws:sns:x:dead") { const e = new Error("x"); e.name = "EndpointDisabledException"; throw e; } return { MessageId: "m1" }; } };
  let prefs = { servicePush: false };
  const pp = makePhonePush({ ddb, T: { mobileToken: "Tok", pushEvent: "Ev", user: "U" }, cmd, sns,
    PublishCommand: class { constructor(i) { this.i = i; } }, DeleteEndpointCommand: class { constructor(i) { this.i = i; this.del = true; } },
    prefsFor: async () => prefs, newId: () => "p_x" });
  assert.equal((await pp.sendToCustomer("u1", "booked", { requestId: "r1" })).reason, "opted_out");
  prefs = {};
  assert.equal((await pp.sendToCustomer("u1", "booked", {})).reason, "no_devices");
  assert.equal((await pp.sendToCustomer("u1", "nope", {})).reason, "no_template");
  devices = [{ userId: "u1", token: "t1", platform: "ios", endpointArn: "arn:aws:sns:x:ok" }, { userId: "u1", token: "t2", platform: "android", endpointArn: "arn:aws:sns:x:dead" }];
  const r = await pp.sendToCustomer("u1", "booked", { requestId: "r1" });
  assert.deepEqual(r, { sent: 1, of: 2 });
  assert.ok(sent.some((c) => c.del && c.i.EndpointArn === "arn:aws:sns:x:dead"));
  assert.ok(ddbCalls.some((c) => c.n === "DeleteCommand" && c.i.Key.token === "t2"));
  const evRows = ddbCalls.filter((c) => c.n === "PutCommand" && c.i.TableName === "Ev").map((c) => c.i.Item);
  assert.equal(evRows.length, 2);
  assert.equal(evRows[0].kind, "send");
  assert.equal(evRows[0].campaignId, "svc_booked");
  assert.ok(evRows.some((x) => x.status === "sent" && x.messageId === "m1"));
});

// ══ Dec 26 2026: address privacy before a mechanic accepts ══
import { approxLocation, offerView as dispatchOfferView } from "./serviceRequests.mjs";

test("privacy: approxLocation rounds to ~1 km and flags it; junk -> null", () => {
  assert.deepEqual(approxLocation({ lat: 37.759912, lng: -122.414834 }), { lat: 37.76, lng: -122.41, approximate: true });
  assert.equal(approxLocation(null), null);
  assert.equal(approxLocation({ lat: "37", lng: 1 }), null);
  assert.equal(approxLocation({ lat: NaN, lng: 1 }), null);
});

test("privacy: an offer (any kind) carries no street address, no addressLabel, only the rounded area", () => {
  const legacy = dispatchOfferView({ requestId: "req_1", status: "offered", offerArrivalAt: "2027-01-12T18:00:00Z", offerExpiresAt: "2027-01-12T17:30:00Z",
    request: { serviceType: "oil_change", vehicleType: "car", addressLabel: "123 Secret St, San Francisco", location: { lat: 37.759912, lng: -122.414834 },
      windowStart: "2027-01-12T18:00:00Z", windowEnd: "2027-01-12T20:00:00Z", notes: "gate code 4411" } });
  assert.equal(legacy.addressLabel, undefined);
  assert.deepEqual(legacy.location, { lat: 37.76, lng: -122.41, approximate: true });
  assert.doesNotMatch(JSON.stringify(legacy), /Secret St|37\.7599|122\.4148/);

  const svc = dispatchOfferView({ requestId: "srq_1", kind: "service", status: "offered", offerArrivalAt: "2027-01-12T18:00:00Z", offerExpiresAt: "x",
    request: { serviceType: "oil_change", serviceTypes: ["oil_change"], location: { lat: 37.76531, lng: -122.39771 }, windowStart: "a", windowEnd: "b" },
    privateAddress: { address: "1 Hidden Ave", addressNotes: "blue door" }, customerUserId: "cust-secret", customerFirstName: "Ann",
    draft: { zip: "94107", city: "San Francisco", vehicle: { year: 2020, make: "Honda", model: "Civic", vin: "1HGCM82633A004352" } },
    pricing: { lines: [{ label: "Oil", kind: "labor", amount: 60 }, { label: "Voucher", kind: "voucher", amount: -25 }], subtotal: 60 } });
  assert.equal(svc.zip, "94107"); assert.equal(svc.city, "San Francisco");
  assert.deepEqual(svc.location, { lat: 37.77, lng: -122.4, approximate: true });
  assert.doesNotMatch(JSON.stringify(svc), /Hidden|blue door|cust-secret|Ann|1HGCM|voucher/i);
});

test("privacy: quoteRequests[] carry ZIP + city + rounded area, never the address", async () => {
  const tables = {};
  const { ddb: base, cmd } = memDdb(tables);
  const row = { requestId: "srq_p", kind: "service", status: "awaiting_quote", openOffer: "q", offerExpiresAt: "2027-01-13T00:00:00Z", createdAt: "2027-01-12T00:00:00Z",
    customerUserId: "cust-secret", customerFirstName: "Ann", privateAddress: { address: "9 Quiet Ln", addressNotes: "side gate" },
    request: { serviceType: "diagnostics", location: { lat: 37.765312, lng: -122.397711 } },
    draft: { zip: "94107", city: "San Francisco", serviceTypes: ["diagnostics"], vehicle: { year: 2018, make: "Ford", model: "F-150", vin: "1FTFW1E50JFA00000" },
      windowStart: "2027-01-12T18:00:00Z", windowEnd: "2027-01-12T20:00:00Z" }, quotes: {} };
  const ddb = { async send(c) {
    if (c instanceof cmd.QueryCommand) return { Items: [{ mechanicUserId: "m1", requestId: "srq_p", status: "invited", createdAt: "2027-01-12T00:00:00Z", expiresAt: "2027-01-13T00:00:00Z" }] };
    if (c instanceof cmd.BatchGetCommand) return { Responses: { R: [row] } };
    return base.send(c);
  } };
  const svc = makeServiceRequests({ ddb, T: { request: "R", job: "J", quoteInvite: "QI" }, cmd, loadAll: async () => ({}), getProfile: async () => null,
    dispatcher: () => null, runMatch: async () => ({}), push: async () => {}, email: async () => {}, photoUrl: null, coverage: {}, county: () => null });
  const out = await svc.quoteRequestsFor("m1", Date.parse("2027-01-12T01:00:00Z"));
  assert.equal(out.length, 1);
  assert.equal(out[0].zip, "94107"); assert.equal(out[0].city, "San Francisco");
  assert.deepEqual(out[0].location, { lat: 37.77, lng: -122.4, approximate: true });
  assert.doesNotMatch(JSON.stringify(out), /Quiet Ln|side gate|cust-secret|Ann|1FTFW|37\.7653/);
});

// ── profile photo required to take jobs (owner, Dec 27 2026) ──
import { profilePhotoRequired, profilePhotoMissing } from "./onboarding.mjs";
import { makeExtras } from "./serviceExtras.mjs";

test("profile photo rule: default ON, absent key = ON, false turns it off", () => {
  assert.equal(DEFAULT_CONFIG.identity.profilePhotoRequiredToTakeJobs, true);
  assert.equal(profilePhotoRequired(DEFAULT_CONFIG.identity), true);
  const { profilePhotoRequiredToTakeJobs, ...older } = DEFAULT_CONFIG.identity;
  assert.equal(profilePhotoRequired(older), true, "a seeded config row without the key still requires a photo");
  assert.equal(profilePhotoRequired({ ...DEFAULT_CONFIG.identity, profilePhotoRequiredToTakeJobs: false }), false);
});

test("profile photo rule: only an APPROVED photo counts", () => {
  const cfg = DEFAULT_CONFIG.identity;
  assert.equal(profilePhotoMissing({}, cfg), true);
  assert.equal(profilePhotoMissing(null, cfg), true);
  for (const status of ["review", "rejected", "pending"]) assert.equal(profilePhotoMissing({ profilePhoto: { status } }, cfg), true, status);
  assert.equal(profilePhotoMissing({ profilePhoto: { status: "approved" } }, cfg), false);
  assert.equal(profilePhotoMissing({}, { ...cfg, profilePhotoRequiredToTakeJobs: false }), false, "flag off = never missing");
});

test("identity config: profilePhotoRequiredToTakeJobs must be a boolean when set", () => {
  assert.deepEqual(validateConfig("identity", DEFAULT_CONFIG.identity), []);
  assert.deepEqual(validateConfig("identity", { ...DEFAULT_CONFIG.identity, profilePhotoRequiredToTakeJobs: false }), []);
  assert.ok(validateConfig("identity", { ...DEFAULT_CONFIG.identity, profilePhotoRequiredToTakeJobs: "yes" }).length);
});

test("takeJobsGate: no approved photo -> profile_photo_required (after paused/location), off by config", async () => {
  let identity = DEFAULT_CONFIG.identity;
  const x = makeExtras({ ddb: null, T: { env: "test" }, cmd: {}, env: "test", loadAll: async () => ({ identity: { value: identity } }),
    getProfile: async () => null, pushMechanic: async () => null, email: async () => null });
  const base = { mechanicUserId: "m1", standing: "active", locationSharing: { enabled: true } };
  assert.equal(await x.takeJobsGateNow({ ...base, locationSharing: { enabled: false } }), "location_sharing_required", "location still checked first");
  assert.equal(x.takeJobsGate(base), null, "no config passed = old behaviour");
  assert.equal(x.takeJobsGate(base, identity), "profile_photo_required");
  assert.equal(await x.takeJobsGateNow(base), "profile_photo_required");
  assert.equal(await x.takeJobsGateNow({ ...base, profilePhoto: { status: "review" } }), "profile_photo_required");
  assert.equal(await x.takeJobsGateNow({ ...base, profilePhoto: { status: "approved" } }), null);
  assert.equal(await x.takeJobsGateNow({ ...base, standing: "paused" }), "mechanic_paused", "paused still wins");
  identity = { ...DEFAULT_CONFIG.identity, profilePhotoRequiredToTakeJobs: false };
  assert.equal(await x.takeJobsGateNow(base), null, "flag off");
});
