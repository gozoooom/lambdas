// node --test functions/CarsidoMechanicEngine/test.mjs   (no deps; excluded from the deploy zip)
import test from "node:test";
import assert from "node:assert/strict";
import { match, driveMinutes } from "./engine.mjs";
import { effectivePlan, customerFeeLines } from "./plans.mjs";
import { zonedToUtc } from "./tz.mjs";
import { DEFAULT_CONFIG } from "./defaults.mjs";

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
import { validateConfig } from "./validate.mjs";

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
