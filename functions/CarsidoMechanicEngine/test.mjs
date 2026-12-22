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
