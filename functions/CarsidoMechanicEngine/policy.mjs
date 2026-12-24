/**
 * Cancellation + reschedule policy for customer service requests (Round 3, Dec 24 2026, DEV).
 * Pure rules (exported, unit-tested) + makePolicy() for the I/O. Config key `cancellationPolicy`
 * {freeUntilHours, lateFeePct, lateFeeMinUsd, noShowGraceMinutes}; never hardcoded.
 *
 *   free         cancel/reschedule until freeUntilHours (24) before the appointment start
 *   customer     late cancel  -> needs confirmLateFee:true, then late fee + offense (late_cancel)
 *                late reschedule proposal -> offense (late_reschedule), no fee
 *                no-show (mechanic arrived, waited noShowGraceMinutes) -> late fee + offense (no_show)
 *   mechanic     late cancel -> offense (late_cancel) + automatic customer re-dispatch, never charged
 *                (recorded by dispatch.mechanicCancel through hooks.onMechanicCancel)
 *                no-show (still "booked" at start + grace) -> offense (no_show) + re-dispatch (reminders sweep)
 *                late reschedule proposal -> offense (late_reschedule)
 *   waived       the late fee is waived when the OTHER side declined a reschedule (request.freeCancel)
 *
 * LATE FEE = max(lateFeeMinUsd, lateFeePct% of the estimate subtotal before the voucher), charged on the
 * mechanic's connected account by backend A (`chargeLateFee`). Until A's function exists the fee is
 * recorded on the request as lateFee.status "pending_charge" (hook: deps.chargeLateFee).
 *
 * RESCHEDULE (both ways). One live proposal per job, stored on the JOB (mechanic GET shows it) and mirrored
 * on the request as `rescheduleRequest` (customer status reschedule_requested). Accept re-runs the engine's
 * on-time check for that mechanic against the new window (ignoring the job being moved) and moves the job
 * in ONE TransactWrite guarded by the mechanic's bookingSeq, like a booking: no double-booking.
 */
import { randomUUID } from "node:crypto";

const iso = (t) => new Date(t).toISOString();
const cents = (x) => Math.round(x * 100) / 100;
const H = 3600000, MIN = 60000;
const str = (v, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : undefined);
const ev = (kind, now, extra = {}) => ({ kind, at: iso(now), ...extra });
const err = (http, error, extra = {}) => ({ http, error, ...extra });

// ── pure rules ──────────────────────────────────────────────────────────────
/** When the appointment starts: the booked job's arrival time, else the customer's window start. */
export function appointmentStart(row, job) {
  return Date.parse(job?.startAt || row?.request?.windowStart || row?.draft?.windowStart);
}

/** Inside the late window? (start - now < freeUntilHours) */
export const isLate = (startMs, now, cp) => Number.isFinite(startMs) && startMs - now < cp.freeUntilHours * H;

/** The late fee for an estimate subtotal (before any voucher). */
export function lateFeeAmount(subtotal, cp) {
  const pct = cents((Number(subtotal) || 0) * cp.lateFeePct / 100);
  return cents(Math.max(cp.lateFeeMinUsd, pct));
}

/** Customer cancel: {late, hoursBefore, fee, waived}. fee is 0 when not late or waived. */
export function cancelDecision(row, job, now, cp) {
  const start = appointmentStart(row, job);
  const booked = !!job && ["booked", "en_route", "arrived"].includes(job.status);
  const late = booked && isLate(start, now, cp);
  const waived = late && !!row.freeCancel;
  const subtotal = row.pricing?.subtotal ?? 0;
  return { late, waived, hoursBefore: Number.isFinite(start) ? Math.round(((start - now) / H) * 10) / 10 : null,
    fee: late && !waived ? lateFeeAmount(subtotal, cp) : 0, subtotal };
}

/** May the mechanic mark the customer absent? Arrived and waited the grace period. */
export function customerNoShowCheck(job, now, cp) {
  if (job.status !== "arrived" || !job.arrivedAt) return { ok: false, reason: "not_arrived" };
  const at = Date.parse(job.arrivedAt) + cp.noShowGraceMinutes * MIN;
  return now >= at ? { ok: true } : { ok: false, reason: "too_early_for_no_show", availableAt: iso(at) };
}

/** Did the mechanic not show? Still "booked" (never left) at start + grace. */
export const mechanicNoShow = (job, now, cp) => job?.status === "booked" && now >= Date.parse(job.startAt) + cp.noShowGraceMinutes * MIN;

/** A proposed window: future, >= minWindowMinutes, <= maxWindowHours, <= maxDaysAhead (engine config). */
export function proposalWindowErrors(ws, we, now, eng) {
  const s = Date.parse(ws), e = Date.parse(we), out = [];
  if (!(Number.isFinite(s) && Number.isFinite(e) && s < e)) return ["windowStart < windowEnd (ISO times)"];
  if (s <= now) out.push("window must start in the future");
  if ((e - s) / MIN < (eng.minWindowMinutes ?? 30)) out.push(`window at least ${eng.minWindowMinutes ?? 30} minutes`);
  if (e - s > (eng.maxWindowHours ?? 8) * H) out.push(`window at most ${eng.maxWindowHours ?? 8} hours`);
  if (s > now + (eng.maxDaysAhead ?? 30) * 86400000) out.push(`at most ${eng.maxDaysAhead ?? 30} days ahead`);
  return out;
}

/** A new proposal object (stored on the job + mirrored on the request). */
export function newProposal(by, { windowStart, windowEnd, slotLabel, reason }, late, now) {
  return { proposalId: `rp_${randomUUID()}`, by, windowStart: iso(Date.parse(windowStart)), windowEnd: iso(Date.parse(windowEnd)),
    slotLabel: str(slotLabel, 60) || null, reason: str(reason, 300) || null, status: "pending", late: !!late, at: iso(now) };
}

/** Customer-facing view of a proposal. */
export const proposalView = (p) => (p ? { proposalId: p.proposalId, by: p.by, windowStart: p.windowStart, windowEnd: p.windowEnd,
  slotLabel: p.slotLabel || null, reason: p.reason || null, status: p.status, late: !!p.late, at: p.at, decidedAt: p.decidedAt || null } : null);

// ── I/O ─────────────────────────────────────────────────────────────────────
/**
 * deps: ddb, T, cmd {GetCommand, UpdateCommand, TransactWriteCommand}, loadAll, getProfile,
 * runMatchFor(request, now, profile) (engine on-time check for ONE mechanic; request.ignoreJobId honoured),
 * dispatcher() (re-dispatch), offenders, reminders, notify {customer(id, kind, data), mechanic(id, kind, text)},
 * chargeLateFee(requestId, reason, amount) | null, onRequestEnded(row, status, now)
 */
export function makePolicy(deps) {
  const { ddb, T, cmd, loadAll, getProfile, runMatchFor, offenders, reminders, notify } = deps;
  const { GetCommand, UpdateCommand, TransactWriteCommand } = cmd;
  const getRow = async (id) => (id ? (await ddb.send(new GetCommand({ TableName: T.request, Key: { requestId: id } }))).Item || null : null);
  const getJob = async (id) => (id ? (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId: id } }))).Item || null : null);
  const cfg = async () => (await loadAll(["cancellationPolicy"])).cancellationPolicy.value;
  const ccf = (e) => e.name === "ConditionalCheckFailedException";

  async function appendRequest(requestId, set, timeline = [], remove = []) {
    const names = { "#tl": "timeline" }, values = { ":tl": timeline, ":e": [] }, parts = ["#tl = list_append(if_not_exists(#tl, :e), :tl)"];
    for (const [k, v] of Object.entries(set)) { names[`#${k}`] = k; values[`:${k}`] = v; parts.push(`#${k} = :${k}`); }
    const rem = remove.filter((k) => !(k in set)).map((k) => { names[`#${k}`] = k; return `#${k}`; });
    await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId }, ExpressionAttributeNames: names, ExpressionAttributeValues: values,
      UpdateExpression: `SET ${parts.join(", ")}${rem.length ? ` REMOVE ${rem.join(", ")}` : ""}` }));
  }

  /** Record + charge a late fee. A's chargeLateFee does the Stripe part when it exists. */
  async function lateFee(row, reason, amount, now) {
    const fee = { amount, currency: "USD", reason, status: "pending_charge", at: iso(now) };
    await appendRequest(row.requestId, { lateFee: fee, updatedAt: iso(now) }, [ev("late_fee", now, { amount, reason })]);
    if (deps.chargeLateFee) {
      try {
        const r = await deps.chargeLateFee(row.requestId, reason, amount);
        if (r && r.status) { fee.status = r.status; await appendRequest(row.requestId, { lateFee: { ...fee, ...r } }); }
      } catch (e) { console.warn(JSON.stringify({ lateFee: "charge_failed", requestId: row.requestId, error: e.message })); }
    }
    return fee;
  }

  // ── customer cancel ──
  /** Before cancelling: a late cancel without confirmLateFee answers a preview instead. */
  async function cancelCheck(row, b, now) {
    const job = await getJob(row.jobId);
    const cp = await cfg();
    const d = cancelDecision(row, job, now, cp);
    if (d.late && !d.waived && b.confirmLateFee !== true) {
      return { preview: { amount: d.fee, currency: "USD", hoursBefore: d.hoursBefore, freeUntilHours: cp.freeUntilHours,
        reason: "late_cancel", text: `You'll be charged $${d.fee.toFixed(2)}` } };
    }
    return { decision: d, job };
  }

  /** After the cancel committed: offense + fee for a late cancel; reminders off. */
  async function afterCustomerCancel(row, decision, now) {
    await reminders.disarm(row.requestId).catch(() => {});
    if (!decision?.late) return { lateFee: null, waived: false };
    if (decision.waived) {
      await appendRequest(row.requestId, { updatedAt: iso(now) }, [ev("late_fee_waived", now, { reason: row.freeCancel?.reason || "free_cancel" })]);
      return { lateFee: null, waived: true };
    }
    const standing = await offenders.record("customer", row.customerUserId, { kind: "late_cancel", requestId: row.requestId,
      jobId: row.jobId, hoursBefore: decision.hoursBefore, email: row.customerEmail, firstName: row.customerFirstName }, now);
    return { lateFee: await lateFee(row, "late_cancel", decision.fee, now), standing: standing?.status };
  }

  // ── moving a booked job to a new window ──
  async function moveJob(row, job, p, now) {
    const profile = await getProfile(job.mechanicUserId);
    if (!profile) return { ok: false, reason: "no_profile" };
    const seen = profile.bookingSeq ?? 0;
    const check = await runMatchFor({ ...row.request, windowStart: p.windowStart, windowEnd: p.windowEnd, ignoreJobId: job.jobId,
      excludeMechanicIds: undefined, preferredMechanicUserId: undefined }, now, profile);
    const m = check.matches?.[0];
    if (!m) return { ok: false, reason: check.rejected?.[0]?.reason || check.error || "not_on_time" };
    const accepted = { ...p, status: "accepted", decidedAt: iso(now) };
    const draft = { ...row.draft, windowStart: p.windowStart, windowEnd: p.windowEnd, slotLabel: p.slotLabel || row.draft?.slotLabel || null };
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: [
        { Update: { TableName: T.profile, Key: { mechanicUserId: job.mechanicUserId }, UpdateExpression: "SET bookingSeq = :next",
          ConditionExpression: seen === 0 ? "attribute_not_exists(bookingSeq) OR bookingSeq = :seen" : "bookingSeq = :seen",
          ExpressionAttributeValues: { ":next": seen + 1, ":seen": seen } } },
        { Update: { TableName: T.job, Key: { jobId: job.jobId },
          UpdateExpression: "SET startAt = :s, endAt = :e, driveMinutes = :d, windowStart = :ws, windowEnd = :we, rescheduleProposal = :p, updatedAt = :now, timeline = list_append(timeline, :tl)",
          ConditionExpression: "#s = :booked AND startAt = :old AND rescheduleProposal.proposalId = :pid",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":s": m.arrivalAt, ":e": m.endAt, ":d": m.driveMinutes, ":ws": p.windowStart, ":we": p.windowEnd, ":p": accepted,
            ":now": iso(now), ":booked": "booked", ":old": job.startAt, ":pid": p.proposalId,
            ":tl": [ev("rescheduled", now, { from: job.startAt, to: m.arrivalAt, by: p.by })] } } },
        { Update: { TableName: T.request, Key: { requestId: row.requestId },
          UpdateExpression: "SET draft = :d, #rq.windowStart = :ws, #rq.windowEnd = :we, rescheduleRequest = :p, updatedAt = :now, #tl = list_append(if_not_exists(#tl, :e), :tl) REMOVE freeCancel",
          ExpressionAttributeNames: { "#rq": "request", "#tl": "timeline" },
          ExpressionAttributeValues: { ":d": draft, ":ws": p.windowStart, ":we": p.windowEnd, ":p": accepted, ":now": iso(now), ":e": [],
            ":tl": [ev("rescheduled", now, { by: p.by })] } } },
      ] }));
    } catch (e) {
      if (e.name === "TransactionCanceledException") return { ok: false, reason: "calendar_changed", retry: true };
      throw e;
    }
    await reminders.arm(row.requestId, m.arrivalAt, now).catch((e) => console.warn("reminders.arm", e.message));
    return { ok: true, startAt: m.arrivalAt, endAt: m.endAt };
  }

  async function saveProposal(row, job, p, now, timelineKind) {
    await ddb.send(new TransactWriteCommand({ TransactItems: [
      { Update: { TableName: T.job, Key: { jobId: job.jobId }, UpdateExpression: "SET rescheduleProposal = :p, updatedAt = :now",
        ConditionExpression: "#s IN (:b, :e)", ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":p": p, ":now": iso(now), ":b": "booked", ":e": "en_route" } } },
      { Update: { TableName: T.request, Key: { requestId: row.requestId },
        UpdateExpression: "SET rescheduleRequest = :p, updatedAt = :now, #tl = list_append(if_not_exists(#tl, :e), :tl)",
        ExpressionAttributeNames: { "#tl": "timeline" },
        ExpressionAttributeValues: { ":p": p, ":now": iso(now), ":e": [], ":tl": [ev(timelineKind, now, { by: p.by })] } } },
    ] }));
  }

  async function decide(row, job, p, decision, now, extraReq = {}) {
    const d = { ...p, status: decision, decidedAt: iso(now) };
    const names = { "#tl": "timeline" }, vals = { ":p": d, ":now": iso(now), ":e": [], ":tl": [ev(`reschedule_${decision}`, now, { by: p.by === "customer" ? "mechanic" : "customer" })] };
    let extra = "";
    for (const [k, v] of Object.entries(extraReq)) { names[`#x_${k}`] = k; vals[`:x_${k}`] = v; extra += `, #x_${k} = :x_${k}`; }
    await ddb.send(new TransactWriteCommand({ TransactItems: [
      { Update: { TableName: T.job, Key: { jobId: job.jobId }, UpdateExpression: "SET rescheduleProposal = :p, updatedAt = :now",
        ConditionExpression: "rescheduleProposal.proposalId = :pid AND rescheduleProposal.#st = :pending",
        ExpressionAttributeNames: { "#st": "status" }, ExpressionAttributeValues: { ":p": d, ":now": iso(now), ":pid": p.proposalId, ":pending": "pending" } } },
      { Update: { TableName: T.request, Key: { requestId: row.requestId },
        UpdateExpression: `SET rescheduleRequest = :p, updatedAt = :now, #tl = list_append(if_not_exists(#tl, :e), :tl)${extra}`,
        ExpressionAttributeNames: names, ExpressionAttributeValues: vals } },
    ] }));
    return d;
  }

  /** Customer asks for a new time on a booked job. Late = offense (no fee). */
  async function customerPropose(row, b, now) {
    const job = await getJob(row.jobId);
    if (!job || !["booked", "en_route"].includes(job.status)) return err(409, "too_late_to_reschedule");
    const { engine } = await loadAll(["engine"]);
    const we = proposalWindowErrors(b.windowStart, b.windowEnd, now, engine.value);
    if (we.length) return err(400, "invalid_window", { details: we });
    const cp = await cfg();
    const late = isLate(appointmentStart(row, job), now, cp);
    const p = newProposal("customer", b, late, now);
    await saveProposal(row, job, p, now, "reschedule_requested");
    let standing = null;
    if (late) standing = await offenders.record("customer", row.customerUserId, { kind: "late_reschedule", requestId: row.requestId, jobId: job.jobId,
      email: row.customerEmail, firstName: row.customerFirstName }, now);
    await notify.mechanic(job.mechanicUserId, "reschedule_requested", { jobId: job.jobId, serviceTypes: row.request?.serviceTypes });
    return { http: 200, proposal: p, lateOffense: late, standing: standing?.status || null };
  }

  /** Mechanic proposes a new time. They must be free then; late = mechanic offense. */
  async function mechanicPropose(mechanicUserId, b, now) {
    const job = await getJob(str(b.jobId, 80));
    if (!job || job.mechanicUserId !== mechanicUserId || job.kind !== "service") return err(404, "not_found");
    if (!["booked", "en_route"].includes(job.status)) return err(409, "too_late_to_reschedule", { status: job.status });
    const row = await getRow(job.requestId);
    if (!row || row.jobId !== job.jobId) return err(409, "request_changed");
    if (!str(b.reason, 300)) return err(400, "reason required");
    const { engine } = await loadAll(["engine"]);
    const we = proposalWindowErrors(b.windowStart, b.windowEnd, now, engine.value);
    if (we.length) return err(400, "invalid_window", { details: we });
    const profile = await getProfile(mechanicUserId);
    const check = await runMatchFor({ ...row.request, windowStart: iso(Date.parse(b.windowStart)), windowEnd: iso(Date.parse(b.windowEnd)), ignoreJobId: job.jobId }, now, profile);
    if (!check.matches?.[0]) return err(409, "not_available_at_new_time", { reason: check.rejected?.[0]?.reason || check.error || "not_on_time" });
    const cp = await cfg();
    const late = isLate(appointmentStart(row, job), now, cp);
    const p = newProposal("mechanic", b, late, now);
    await saveProposal(row, job, p, now, "reschedule_proposed");
    let standing = null;
    if (late) standing = await offenders.record("mechanic", mechanicUserId, { kind: "late_reschedule", requestId: row.requestId, jobId: job.jobId }, now);
    await notify.customer(row.customerUserId, "reschedule_proposed", { requestId: row.requestId });
    return { http: 200, jobId: job.jobId, proposal: p, lateOffense: late, standing: standing?.status || null };
  }

  /** Mechanic answers a customer's proposal. */
  async function mechanicRespond(mechanicUserId, b, accept, now) {
    const job = await getJob(str(b.jobId, 80));
    if (!job || job.mechanicUserId !== mechanicUserId) return err(404, "not_found");
    const p = job.rescheduleProposal;
    if (!p || p.proposalId !== str(b.proposalId, 80) || p.by !== "customer") return err(404, "proposal_not_found");
    if (p.status !== "pending") return p.status === (accept ? "accepted" : "declined") ? { http: 200, idempotent: true, jobId: job.jobId, proposal: p } : err(409, "proposal_already_decided", { status: p.status });
    const row = await getRow(job.requestId);
    if (accept) {
      const r = await moveJob(row, job, p, now);
      if (!r.ok) return err(409, r.retry ? "calendar_changed_retry" : "not_available_at_new_time", { reason: r.reason });
      await notify.customer(row.customerUserId, "reschedule_accepted", { requestId: row.requestId });
      return { http: 200, jobId: job.jobId, status: "rescheduled", startAt: r.startAt, endAt: r.endAt };
    }
    // Declined: the customer keeps the original slot, or cancels free.
    try {
      const d = await decide(row, job, p, "declined", now, { freeCancel: { reason: "reschedule_declined", at: iso(now) } });
      await notify.customer(row.customerUserId, "reschedule_declined", { requestId: row.requestId });
      return { http: 200, jobId: job.jobId, proposal: d };
    } catch (e) { if (e.name === "TransactionCanceledException") return err(409, "proposal_already_decided"); throw e; }
  }

  /** Customer answers a mechanic's proposal (accept-reschedule / decline-reschedule). */
  async function customerRespond(row, b, accept, now) {
    const job = await getJob(row.jobId);
    const p = job?.rescheduleProposal;
    if (!p || p.proposalId !== str(b.proposalId, 80) || p.by !== "mechanic") return err(404, "proposal_not_found");
    if (p.status !== "pending") return p.status === (accept ? "accepted" : "declined") ? { http: 200, idempotent: true } : err(409, "proposal_already_decided", { status: p.status });
    if (accept) {
      const r = await moveJob(row, job, p, now);
      if (!r.ok) return err(409, r.retry ? "calendar_changed_retry" : "not_available_at_new_time", { reason: r.reason });
      await notify.mechanic(job.mechanicUserId, "reschedule_accepted", { jobId: job.jobId, serviceTypes: row.request?.serviceTypes, arrivalAt: r.startAt });
      return { http: 200 };
    }
    // Declined: original slot stands; the customer may cancel free. A late proposal already counted
    // against the MECHANIC when it was made, never the customer.
    try {
      await decide(row, job, p, "declined", now, { freeCancel: { reason: "mechanic_reschedule_declined", at: iso(now) } });
    } catch (e) { if (e.name === "TransactionCanceledException") return err(409, "proposal_already_decided"); throw e; }
    await notify.mechanic(job.mechanicUserId, "reschedule_declined", { jobId: job.jobId, serviceTypes: row.request?.serviceTypes });
    return { http: 200 };
  }

  // ── no-shows ──
  /** Mechanic: the customer is not there (arrived + grace). Late fee + customer offense. */
  async function customerNoShow(mechanicUserId, b, now) {
    const job = await getJob(str(b.jobId, 80));
    if (!job || job.mechanicUserId !== mechanicUserId || job.kind !== "service") return err(404, "not_found");
    if (job.status === "cancelled" && job.cancelledBy === "customer_no_show") return { http: 200, idempotent: true, jobId: job.jobId, status: "cancelled" };
    const cp = await cfg();
    const c = customerNoShowCheck(job, now, cp);
    if (!c.ok) return err(409, c.reason, c.availableAt ? { availableAt: c.availableAt } : {});
    try {
      await ddb.send(new UpdateCommand({ TableName: T.job, Key: { jobId: job.jobId },
        UpdateExpression: "SET #s = :c, cancelledBy = :who, updatedAt = :now, timeline = list_append(timeline, :tl)",
        ConditionExpression: "#s = :arrived AND mechanicUserId = :me", ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":c": "cancelled", ":who": "customer_no_show", ":now": iso(now), ":arrived": "arrived", ":me": mechanicUserId,
          ":tl": [ev("customer_no_show", now)] } }));
    } catch (e) { if (ccf(e)) return err(409, "job_changed"); throw e; }
    const row = await getRow(job.requestId);
    await appendRequest(row.requestId, { status: "cancelled", cancelledBy: "customer_no_show", updatedAt: iso(now) }, [ev("no_show", now, { by: "customer" })],
      ["openOffer", "offeredTo", "offerExpiresAt"]);
    await reminders.disarm(row.requestId).catch(() => {});
    if (deps.onRequestEnded) await deps.onRequestEnded(row, "cancelled", now).catch((e) => console.warn("onRequestEnded", e.message));
    await offenders.record("customer", row.customerUserId, { kind: "no_show", requestId: row.requestId, jobId: job.jobId,
      email: row.customerEmail, firstName: row.customerFirstName }, now);
    const fee = await lateFee(row, "no_show", lateFeeAmount(row.pricing?.subtotal ?? 0, cp), now);
    await notify.customer(row.customerUserId, "no_show", { requestId: row.requestId });
    return { http: 200, jobId: job.jobId, status: "cancelled", lateFee: { amount: fee.amount, status: fee.status } };
  }

  /** Sweep: a mechanic still "booked" at start + grace never came. Offense + re-dispatch. */
  async function mechanicNoShowSweep(row, job, now) {
    const cp = await cfg();
    if (!mechanicNoShow(job, now, cp)) return { skipped: true };
    try {
      await ddb.send(new UpdateCommand({ TableName: T.job, Key: { jobId: job.jobId },
        UpdateExpression: "SET #s = :c, cancelledBy = :who, cancelReason = :r, updatedAt = :now, timeline = list_append(timeline, :tl)",
        ConditionExpression: "#s = :b AND startAt = :st", ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":c": "cancelled", ":who": "system", ":r": "mechanic_no_show", ":now": iso(now), ":b": "booked", ":st": job.startAt,
          ":tl": [ev("cancelled", now, { by: "system", reason: "mechanic_no_show" })] } }));
    } catch (e) { if (ccf(e)) return { skipped: true }; throw e; }
    await offenders.record("mechanic", job.mechanicUserId, { kind: "no_show", requestId: row.requestId, jobId: job.jobId }, now);
    await notify.mechanic(job.mechanicUserId, "mechanic_no_show", { jobId: job.jobId, serviceTypes: row.request?.serviceTypes });
    let next = null;
    if (row.status === "booked" && row.jobId === job.jobId) {
      await notify.customer(row.customerUserId, "rebooking", { requestId: row.requestId });
      const tried = [...new Set([...(row.tried || []), job.mechanicUserId])];
      const d = deps.dispatcher();
      next = await d.dispatch({ ...row, tried, status: "booked" }, now, { cond: "#s = :b AND jobId = :j", values: { ":b": "booked", ":j": job.jobId } });
      await d.flush();
    }
    return { noShow: job.jobId, redispatch: next?.status ?? null };
  }

  /** dispatch.mechanicCancel hook: late = offense; any cancel is in the ledger (the old strike log). */
  async function onMechanicCancel(job, hoursBefore, reason, now) {
    const cp = await cfg();
    const late = hoursBefore < cp.freeUntilHours;
    if (late) return offenders.record("mechanic", job.mechanicUserId, { kind: "late_cancel", requestId: job.requestId, jobId: job.jobId, hoursBefore, reason }, now);
    return offenders.note("mechanic", job.mechanicUserId, { kind: "cancel", requestId: job.requestId, jobId: job.jobId, hoursBefore, reason }, now);
  }

  return { cancelCheck, afterCustomerCancel, customerPropose, mechanicPropose, mechanicRespond, customerRespond, customerNoShow,
    mechanicNoShowSweep, onMechanicCancel, moveJob, lateFee };
}
