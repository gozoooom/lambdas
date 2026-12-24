/**
 * Offender ledger + standing for customers and mechanics (Round 3, Dec 24 2026, DEV).
 * Config key `offenderPolicy` {windowDays:90, warnAt:[1,2], blockAt:3, customer?:{...}, mechanic?:{...}}
 * (per-side overrides win).
 *
 * STORAGE  CarsidoServiceOffense_{env}
 *   subject (HASH) "customer#<sub>" | "mechanic#<sub>",  entry (RANGE)
 *   entry "evt#<iso>#<rand>"  APPEND-ONLY ledger rows (who/when/why): an offense (offense:true:
 *                             late_cancel | late_reschedule | no_show), a non-offense note (e.g. a
 *                             mechanic cancel outside 24 h: this IS the old profile.strikes log, folded in),
 *                             a "block" (threshold reached) or a "lift" (staff, with note). Written with
 *                             attribute_not_exists and never updated or deleted by the engine.
 *   entry "standing"          the derived summary (status, offenses90d, lastAt) for staff lists;
 *                             GSI StandingIndex (subjectType HASH, lastAt RANGE) - only standing rows carry
 *                             subjectType, so the index is sparse.
 *
 * RULES (computeStanding, pure)
 *   counted  = offenses inside the rolling window AND after the last staff lift
 *   blocked  = a "block" row after the last lift. Written when counted reaches blockAt. Sticky until a
 *              staff lift (it does not silently expire). customer -> "blocked" (submit 403 customer_blocked),
 *              mechanic -> "paused" (profile.standing "paused": the engine's standing filter gives no offers,
 *              accept/send-quote answer 403 mechanic_paused).
 *   warned   = counted >= min(warnAt). A warning email (+push) goes out when the count hits a warnAt value.
 */
import { randomUUID } from "node:crypto";

const iso = (t) => new Date(t).toISOString();
const DAY = 86400000;
export const OFFENSES = { customer: ["late_cancel", "late_reschedule", "no_show"], mechanic: ["late_cancel", "late_reschedule", "no_show"] };
export const subjectKey = (side, id) => `${side}#${id}`;

/** The policy for one side: base values with that side's overrides. */
export function effectivePolicy(cfg, side) {
  const { customer, mechanic, ...base } = cfg || {};
  return { windowDays: 90, warnAt: [1, 2], blockAt: 3, ...base, ...((side === "mechanic" ? mechanic : customer) || {}) };
}

/** Standing from ledger rows. status ok | warned | blocked (customer) | paused (mechanic). */
export function computeStanding(events, pol, now, side = "customer") {
  const ts = (e) => Date.parse(e.at);
  const lastLift = Math.max(-Infinity, ...events.filter((e) => e.kind === "lift").map(ts));
  const since = now - pol.windowDays * DAY;
  const counted = events.filter((e) => e.offense === true && ts(e) > since && ts(e) > lastLift).sort((a, b) => ts(a) - ts(b));
  const blockedRow = events.filter((e) => e.kind === "block" && ts(e) > lastLift).sort((a, b) => ts(b) - ts(a))[0] || null;
  const n = counted.length;
  const status = blockedRow ? (side === "mechanic" ? "paused" : "blocked") : n >= Math.min(...pol.warnAt, pol.blockAt) ? "warned" : "ok";
  return { status, offenses90d: n, blockedAt: blockedRow?.at || null, liftedAt: Number.isFinite(lastLift) ? iso(lastLift) : null,
    lastAt: counted.length ? counted[n - 1].at : null, counted };
}

/** What a new offense triggers: "block" | "warn" | null. `before` = standing before it, `after` = with it. */
export function consequence(before, after, pol) {
  if (before.status !== "blocked" && before.status !== "paused" && after.offenses90d >= pol.blockAt) return "block";
  if (pol.warnAt.includes(after.offenses90d) && after.offenses90d > before.offenses90d) return "warn";
  return null;
}

/** Public shape for the app: {status, offenses90d} (+ blockedAt). */
export const standingView = (s) => ({ status: s.status, offenses90d: s.offenses90d, ...(s.blockedAt ? { since: s.blockedAt } : {}) });

const KIND_TEXT = { late_cancel: "a late cancellation", late_reschedule: "a late reschedule", no_show: "a missed appointment" };

/** Warning / block copy. No prices, no addresses. */
export function offenseCopy(side, what, kind, n, pol) {
  const thing = KIND_TEXT[kind] || "a late change";
  if (what === "warn") {
    return side === "customer"
      ? { subject: "A heads-up about your Carsido booking", heading: "Please give mechanics more notice",
        body: `We recorded ${thing}. That's ${n} in the last ${pol.windowDays} days. At ${pol.blockAt}, booking is paused until our team reviews your account. Changes more than 24 hours ahead are always free.`,
        cta: "See your appointments", push: { title: "Heads-up from Carsido", body: `We recorded ${thing}. ${n} of ${pol.blockAt} allowed in ${pol.windowDays} days.` } }
      : { subject: "A heads-up about a Carsido job", heading: "Customers count on you showing up",
        body: `We recorded ${thing}. That's ${n} in the last ${pol.windowDays} days. At ${pol.blockAt}, new jobs pause until our team reviews your account.`,
        cta: "Open Carsido Mechanic", push: { title: "Heads-up from Carsido", body: `We recorded ${thing}. ${n} of ${pol.blockAt} allowed in ${pol.windowDays} days.` } };
  }
  return side === "customer"
    ? { subject: "Booking is paused on your Carsido account", heading: "Booking is paused",
      body: `After ${pol.blockAt} late changes or missed appointments in ${pol.windowDays} days, new bookings are paused. Our team will review your account; reply to this email if something went wrong.`,
      cta: "See your appointments", push: { title: "Booking is paused", body: "Our team will review your account." } }
    : { subject: "New Carsido jobs are paused", heading: "New jobs are paused",
      body: `After ${pol.blockAt} late cancellations, reschedules or missed jobs in ${pol.windowDays} days, new jobs are paused. Our team will review your account. Your booked jobs stay on your schedule.`,
      cta: "Open Carsido Mechanic", push: { title: "New jobs are paused", body: "Our team will review your account." } };
}

/**
 * deps: ddb, T (T.offense, T.profile), cmd {PutCommand, QueryCommand, UpdateCommand, GetCommand}, loadAll,
 * notifyCustomer(id, kind, data), pushMechanic(id, kind, payload), email(kind, to, userId, p), getProfile
 */
export function makeOffenders(deps) {
  const { ddb, T, cmd, loadAll } = deps;
  const { PutCommand, QueryCommand, UpdateCommand } = cmd;
  const pol = async (side) => effectivePolicy((await loadAll(["offenderPolicy"])).offenderPolicy.value, side);

  async function events(side, id) {
    const out = [];
    let ExclusiveStartKey;
    do {
      const r = await ddb.send(new QueryCommand({ TableName: T.offense, KeyConditionExpression: "subject = :s AND begins_with(entry, :e)",
        ExpressionAttributeValues: { ":s": subjectKey(side, id), ":e": "evt#" }, ExclusiveStartKey }));
      out.push(...(r.Items || []));
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey && out.length < 2000);
    return out;
  }

  async function append(side, id, row, now) {
    const item = { subject: subjectKey(side, id), entry: `evt#${iso(now)}#${randomUUID().slice(0, 8)}`, side, subjectId: id, at: iso(now), ...row };
    await ddb.send(new PutCommand({ TableName: T.offense, Item: item, ConditionExpression: "attribute_not_exists(entry)" }));
    return item;
  }

  async function saveStanding(side, id, s, now) {
    await ddb.send(new PutCommand({ TableName: T.offense, Item: { subject: subjectKey(side, id), entry: "standing", subjectType: side, subjectId: id,
      status: s.status, offenses90d: s.offenses90d, lastAt: s.lastAt || s.blockedAt || iso(now), blockedAt: s.blockedAt, liftedAt: s.liftedAt, updatedAt: iso(now) } }));
  }

  async function standing(side, id, now) {
    if (!id) return { status: "ok", offenses90d: 0 };
    return computeStanding(await events(side, id), await pol(side), now, side);
  }

  async function warnOrBlock(side, id, what, kind, s, p, ctx) {
    const c = offenseCopy(side, what, kind, s.offenses90d, p);
    if (side === "customer") {
      if (deps.notifyCustomer) await deps.notifyCustomer(id, what === "warn" ? "offense_warning" : "blocked", { text: c.push }).catch(() => {});
      if (ctx.email && deps.email) await deps.email("policy", ctx.email, id, { firstName: ctx.firstName, copy: c }).catch(() => {});
    } else {
      if (deps.pushMechanic) await deps.pushMechanic(id, what === "warn" ? "offense_warning" : "paused", { text: { ...c.push, data: { type: "standing" } } }).catch(() => {});
      const prof = deps.getProfile ? await deps.getProfile(id).catch(() => null) : null;
      if (prof?.contactEmail && deps.email) await deps.email("policy", prof.contactEmail, id, { firstName: (prof.contactName || "").split(/\s+/)[0] || null, copy: { ...c, mechanic: true } }).catch(() => {});
    }
  }

  /** An offense. Returns the new standing (+ what it triggered). */
  async function record(side, id, { kind, requestId, jobId, hoursBefore, reason, by = "system", email, firstName }, now) {
    if (!OFFENSES[side]?.includes(kind)) throw Object.assign(new Error(`unknown offense ${side}/${kind}`), { code: "bad_offense" });
    const p = await pol(side);
    const evs = await events(side, id);
    const before = computeStanding(evs, p, now, side);
    const row = await append(side, id, { kind, offense: true, requestId: requestId || null, jobId: jobId || null,
      hoursBefore: hoursBefore ?? null, reason: reason || null, by }, now);
    let after = computeStanding([...evs, row], p, now, side);
    const what = consequence(before, after, p);
    if (what === "block") {
      const blk = await append(side, id, { kind: "block", offense: false, by: "system", reason: `${after.offenses90d} offenses in ${p.windowDays} days`, requestId: requestId || null }, now + 1);
      after = computeStanding([...evs, row, blk], p, now + 1, side);
      if (side === "mechanic") {
        await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: id },
          UpdateExpression: "SET standing = :p, standingReason = :r, updatedAt = :now", ConditionExpression: "attribute_exists(mechanicUserId) AND (attribute_not_exists(standing) OR standing = :a)",
          ExpressionAttributeValues: { ":p": "paused", ":a": "active", ":r": "offenses", ":now": iso(now) } })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; });
      }
    }
    await saveStanding(side, id, after, now);
    console.log(JSON.stringify({ offense: kind, side, subjectId: id, count: after.offenses90d, status: after.status, triggered: what }));
    if (what) await warnOrBlock(side, id, what, kind, after, p, { email, firstName });
    return { ...standingView(after), triggered: what };
  }

  /** A non-offense ledger note (e.g. a mechanic cancel with enough notice). */
  async function note(side, id, { kind, requestId, jobId, hoursBefore, reason }, now) {
    await append(side, id, { kind, offense: false, requestId: requestId || null, jobId: jobId || null, hoursBefore: hoursBefore ?? null, reason: reason || null, by: "system" }, now);
    return standingView(await standing(side, id, now));
  }

  /** Staff lift (with note). Unpauses a mechanic paused for offenses. Audited in the ledger. */
  async function lift(side, id, note, by, now) {
    if (!["customer", "mechanic"].includes(side)) return { error: "type: customer | mechanic" };
    if (!id) return { error: "subjectId required" };
    if (!note || note.length < 3) return { error: "note required" };
    if (!by) return { error: "by required" };
    // A lift clears everything already on the ledger, so stamp it after the newest event
    // (an event can be later than the wall clock: an injected test clock, or clock skew between writers).
    const newest = Math.max(-Infinity, ...(await events(side, id)).map((e) => Date.parse(e.at)).filter(Number.isFinite));
    if (newest >= now) now = newest + 1;
    const before = await standing(side, id, now);
    await append(side, id, { kind: "lift", offense: false, by, note: note.slice(0, 500), previousStatus: before.status, previousCount: before.offenses90d }, now);
    if (side === "mechanic") {
      await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: id },
        UpdateExpression: "SET standing = :a, updatedAt = :now REMOVE standingReason", ConditionExpression: "standing = :p AND standingReason = :r",
        ExpressionAttributeValues: { ":a": "active", ":p": "paused", ":r": "offenses", ":now": iso(now) } })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; });
    }
    const after = await standing(side, id, now + 1);
    await saveStanding(side, id, after, now);
    console.log(JSON.stringify({ audit: "offender-lift", side, subjectId: id, by, previousStatus: before.status, at: iso(now) }));
    return { ok: true, subjectId: id, type: side, previous: standingView(before), standing: standingView(after) };
  }

  /** Staff list: everyone with a standing row, newest offense first, with their recent ledger rows. */
  async function list(side, now, limit = 100) {
    if (!["customer", "mechanic"].includes(side)) return { error: "type: customer | mechanic" };
    const r = await ddb.send(new QueryCommand({ TableName: T.offense, IndexName: "StandingIndex", KeyConditionExpression: "subjectType = :t",
      ExpressionAttributeValues: { ":t": side }, ScanIndexForward: false, Limit: Math.min(limit, 200) }));
    const out = [];
    for (const s of r.Items || []) {
      const evs = await events(side, s.subjectId);
      const st = computeStanding(evs, await pol(side), now, side);
      let legacyStrikes;
      if (side === "mechanic" && deps.getProfile) legacyStrikes = ((await deps.getProfile(s.subjectId).catch(() => null))?.strikes || []).length;
      // Display fields for staff (internal tool): customer name + email; mechanic name + shop name.
      const display = deps.displayFor ? await deps.displayFor(side, s.subjectId).catch(() => null) : null;
      const recent = evs.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 25);
      const fees = {};
      if (deps.requestFee) for (const rid of [...new Set(recent.map((e) => e.requestId).filter(Boolean))]) fees[rid] = await deps.requestFee(rid).catch(() => null);
      out.push({ subjectId: s.subjectId, type: side, name: display?.name || null, email: display?.email || null,
        ...(side === "mechanic" ? { shopName: display?.shopName || null } : {}), ...standingView(st), lastAt: s.lastAt, liftedAt: st.liftedAt,
        ...(legacyStrikes ? { legacyStrikes } : {}),
        events: recent.map((e) => ({ at: e.at, kind: e.kind, offense: !!e.offense,
          requestId: e.requestId || null, jobId: e.jobId || null, hoursBefore: e.hoursBefore ?? null, reason: e.reason || null, by: e.by || null, note: e.note || null,
          lateFee: e.requestId && fees[e.requestId] && (side === "customer") ? fees[e.requestId] : null })) });
    }
    return { type: side, offenders: out };
  }

  return { record, note, lift, list, standing: async (side, id, now) => standingView(await standing(side, id, now)), events };
}
