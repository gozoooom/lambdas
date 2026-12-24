/**
 * Booking + dispatch. Turns a match into a booked job.
 *
 *   book(request)        -> match -> instant mechanic: job created now
 *                                 -> confirm mechanic: offer with a deadline (engine.confirmTimeoutMinutes)
 *   accept / decline     -> by the offered mechanic only
 *   sweep                -> expired offers move to the next mechanic (EventBridge, every minute)
 *   mechanic cancels     -> strike recorded, the customer is re-dispatched automatically
 *
 * NO DOUBLE-BOOKING. Two customers can match the same free mechanic at the same
 * moment. Every booking is ONE TransactWrite: bump the mechanic's bookingSeq
 * (conditional on the value read BEFORE their calendar was read), put the job, and
 * flip the request. If anything changed the mechanic's calendar in between, the
 * transaction fails and the loser is re-matched against the fresh calendar. A
 * check-then-write would pass both.
 *
 * ON-TIME IS RE-CHECKED AT BOOKING. An offer can sit for 30 minutes; traffic, a new
 * job or the clock may make it impossible by the time the mechanic taps Accept.
 * Accept re-runs the full engine for that one mechanic and refuses if they would now
 * be late, then re-dispatches the customer.
 *
 * Notifications: `notify` writes the request timeline + a log line, and queues a
 * push for MECHANIC targets (Expo, push.mjs). Pushes are sent by `flush()` AFTER
 * the booking is saved, so a slow push service can never hold up or undo a booking.
 * Customer-side delivery arrives with the Carsido app booking (phase 5).
 *
 * CUSTOMER SERVICE REQUESTS (Dec 24 2026, serviceRequestsStore.mjs) plug in through
 * `hooks`, so this file keeps one booking path for every kind of request:
 *   bookExtras(row, now)        -> {items, requestSet} extra TransactWrite items (voucher
 *                                  reservation) that commit WITH the booking, or nothing
 *   onBooked(row, job, now)     after a booking committed (customer email)
 *   onRequestEnded(row, status, now)   no_match / cancelled (voucher release)
 *   onServiceJobCompleted(job, now)    completion side effects; re-run on a repeated
 *                                      completion, so they must be idempotent
 *   (Round 3, backend B)
 *   bookGate(profile, row)      -> null | reason: a mechanic who may not take jobs (paused for offenses,
 *                                  location sharing off) is skipped like one who is not on time
 *   customerPush(customerUserId, kind, payload)   web push for customer notify() targets (sent in flush)
 *   onMechanicCancel(job, hoursBefore, reason, now)   the offender ledger (replaces profile.strikes)
 * A service row (kind "service") keeps the exact address OUT of `request` (which offers
 * show) in `privateAddress`; only the booked job, seen by its own mechanic, gets it.
 */
import { randomUUID } from "node:crypto";
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { canTransition, nextStep, REQUEST_FINAL, JOB_TRANSITIONS, withCustomerContext } from "./jobs.mjs";
import { ratingView } from "./ratings.mjs";
import { publicVehicle } from "./serviceRequests.mjs";
export { publicVehicle };

const iso = (t) => new Date(t).toISOString();

export function makeDispatch({ ddb, T, loadAll, matchFor, getProfile, push, ratings, onJobCompleted, hooks = {} }) {
  const event = (kind, now, extra = {}) => ({ kind, at: iso(now), ...extra });
  const outbox = [];

  function notify(kind, to, payload, now) {
    console.log(JSON.stringify({ notify: kind, to, ...payload, at: iso(now) }));
    if (to.mechanicUserId && push) outbox.push({ mechanicUserId: to.mechanicUserId, kind, payload });
    if (to.customerUserId && hooks.customerPush) outbox.push({ customerUserId: to.customerUserId, kind, payload });
    return event(`notify:${kind}`, now, { to });
  }

  /** Send queued pushes. Called by the handler once the action has been saved. */
  async function flush() {
    if (!outbox.length) return [];
    const all = outbox.splice(0);
    const items = all.filter((it) => it.mechanicUserId);
    const toCustomers = all.filter((it) => it.customerUserId).map((it) => hooks.customerPush(it.customerUserId, it.kind, it.payload));
    const { services } = await loadAll(["services"]);
    return Promise.allSettled([...toCustomers, ...items.map((it) => push(it.mechanicUserId, it.kind, {
      ...it.payload, label: services.value[it.payload.serviceType]?.label || "Service",
    }))]);
  }

  async function getRequest(requestId) {
    const r = await ddb.send(new GetCommand({ TableName: T.request, Key: { requestId } }));
    return r.Item || null;
  }
  async function getJob(jobId) {
    const r = await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId } }));
    return r.Item || null;
  }

  /**
   * Update a request. DynamoDB refuses unused placeholders, so names/values are
   * only added when used. `cond` may reference #s (status) and its own values.
   */
  async function saveRequest(row, set, remove = [], cond, condValues = {}, timeline = []) {
    const names = {}, values = { ...condValues };
    const parts = [];
    for (const [k, v] of Object.entries(set)) {
      names[`#${k}`] = k; values[`:${k}`] = v; parts.push(`#${k} = :${k}`);
    }
    if (timeline.length) {
      names["#tl"] = "timeline"; values[":tl"] = timeline; values[":empty"] = [];
      parts.push("#tl = list_append(if_not_exists(#tl, :empty), :tl)");
    }
    if (cond && cond.includes("#s")) names["#s"] = "status";
    const rem = remove.filter((k) => !(k in set)).map((k) => { names[`#${k}`] = k; return `#${k}`; });
    await ddb.send(new UpdateCommand({
      TableName: T.request, Key: { requestId: row.requestId },
      UpdateExpression: `SET ${parts.join(", ")}${rem.length ? ` REMOVE ${rem.join(", ")}` : ""}`,
      ConditionExpression: cond,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: Object.keys(values).length ? values : undefined,
    }));
  }

  /**
   * Create the job for one mechanic, atomically. `expect` guards the request state
   * (e.g. still offered to this mechanic). Returns { ok, job } or { ok:false, reason }.
   */
  async function bookFor(row, mechanicUserId, now, expect, opts = {}) {
    const profile = await getProfile(mechanicUserId); // read bookingSeq BEFORE the calendar
    if (!profile) return { ok: false, reason: "no_profile" };
    const gate = hooks.bookGate ? hooks.bookGate(profile, row) : null;
    if (gate) return { ok: false, reason: gate };
    const seen = profile.bookingSeq ?? 0;
    const check = await matchFor(row.request, now, profile);
    const m = check.matches?.[0];
    if (!m) return { ok: false, reason: check.rejected?.[0]?.reason || check.error || "not_on_time" };

    const job = {
      jobId: `job_${randomUUID()}`, requestId: row.requestId, customerUserId: row.customerUserId,
      mechanicUserId, masterMechanicId: profile.masterMechanicId,
      serviceType: row.request.serviceType, vehicleType: row.request.vehicleType,
      location: row.request.location, addressLabel: row.privateAddress?.address || row.request.addressLabel, notes: row.request.notes,
      ...(row.kind === "service" ? serviceJobFields(row) : {}),
      windowStart: row.request.windowStart, windowEnd: row.request.windowEnd,
      startAt: m.arrivalAt, endAt: m.endAt, driveMinutes: m.driveMinutes,
      bookingMode: m.bookingMode, status: "booked", createdAt: iso(now), updatedAt: iso(now),
      timeline: [event("booked", now, { mechanicUserId })],
    };
    const reqNames = { "#s": "status", "#tl": "timeline" };
    const reqValues = {
      ":booked": "booked", ":job": job.jobId, ":mech": mechanicUserId, ":now": iso(now),
      ":tl": [event("booked", now, { mechanicUserId, jobId: job.jobId, arrivalAt: m.arrivalAt })], ":empty": [],
      ...expect.values,
    };
    const extras = (hooks.bookExtras ? await hooks.bookExtras(row, now, { withoutItems: !!opts.noExtras }) : null) || { items: [], requestSet: {} };
    let extraSet = "";
    for (const [k, v] of Object.entries(extras.requestSet || {})) {
      reqNames[`#x_${k}`] = k; reqValues[`:x_${k}`] = v; extraSet += `, #x_${k} = :x_${k}`;
    }
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          { Update: {
            TableName: T.profile, Key: { mechanicUserId },
            UpdateExpression: "SET bookingSeq = :next",
            ConditionExpression: seen === 0 ? "attribute_not_exists(bookingSeq) OR bookingSeq = :seen" : "bookingSeq = :seen",
            ExpressionAttributeValues: { ":next": seen + 1, ":seen": seen },
          } },
          { Put: { TableName: T.job, Item: job, ConditionExpression: "attribute_not_exists(jobId)" } },
          { Update: {
            TableName: T.request, Key: { requestId: row.requestId },
            UpdateExpression: "SET #s = :booked, jobId = :job, mechanicUserId = :mech, bookedAt = :now, updatedAt = :now, "
              + `#tl = list_append(if_not_exists(#tl, :empty), :tl)${extraSet} REMOVE openOffer, offeredTo, offerExpiresAt`,
            ConditionExpression: expect.cond,
            ExpressionAttributeNames: { ...reqNames, ...(expect.names || {}) },
            ExpressionAttributeValues: reqValues,
          } },
          ...extras.items,
        ],
      }));
    } catch (e) {
      if (e.name === "TransactionCanceledException") {
        const reasons = (e.CancellationReasons || []).map((r) => r.Code);
        // Only an extra (the voucher) failed: book without it rather than lose the slot.
        if (extras.items.length && reasons.slice(0, 3).every((c) => !c || c === "None") && reasons.slice(3).some((c) => c === "ConditionalCheckFailed")) {
          return bookFor(row, mechanicUserId, now, expect, { noExtras: true });
        }
        return { ok: false, reason: reasons[0] === "ConditionalCheckFailed" ? "calendar_changed" : "request_changed", retry: true, codes: reasons };
      }
      throw e;
    }
    const tl = [
      notify(row.mode === "quote" ? "quote_accepted" : "job_booked", { mechanicUserId }, { jobId: job.jobId, requestId: row.requestId, arrivalAt: job.startAt, serviceType: job.serviceType }, now),
      notify("job_booked", { customerUserId: row.customerUserId }, { jobId: job.jobId, arrivalAt: job.startAt }, now),
    ];
    await saveRequest(row, { updatedAt: iso(now) }, [], undefined, {}, tl).catch(() => {});
    if (hooks.onBooked) await hooks.onBooked({ ...row, ...(extras.requestSet || {}) }, job, now).catch((e) => console.warn("onBooked", e.message));
    return { ok: true, job };
  }

  /**
   * Run dispatch rounds until the request is booked, offered, or out of options.
   * `row` must be the fresh request row; `guard` is the state we expect it to be in.
   */
  async function dispatch(row, now, guard = { cond: "#s = :st", values: { ":st": row.status } }) {
    const { engine } = await loadAll(["engine"]);
    const maxRounds = engine.value.maxOfferRounds ?? 5;
    let tried = [...(row.tried || [])];

    for (let attempt = 0; attempt < maxRounds + 3; attempt++) {
      const result = await matchFor({ ...row.request, excludeMechanicIds: tried }, now);
      const step = nextStep(tried.length, result, row.request.ifPreferredUnavailable, maxRounds);

      if (step.kind === "book") {
        const r = await bookFor({ ...row, tried }, step.match.mechanicUserId, now, guard);
        if (r.ok) return { status: "booked", requestId: row.requestId, job: r.job };
        if (r.reason === "request_changed") return { status: "conflict", requestId: row.requestId, reason: r.reason };
        if (r.retry) continue;              // calendar changed under us: re-match against the fresh one
        tried.push(step.match.mechanicUserId); // no longer on time: try the next mechanic
        continue;
      }

      if (step.kind === "offer") {
        const m = step.match;
        tried.push(m.mechanicUserId);
        const expiresAt = iso(now + (engine.value.confirmTimeoutMinutes ?? 30) * 60000);
        const tl = [
          event("offered", now, { mechanicUserId: m.mechanicUserId, expiresAt, round: tried.length }),
          notify("job_offer", { mechanicUserId: m.mechanicUserId }, { requestId: row.requestId, arrivalAt: m.arrivalAt, expiresAt, serviceType: row.request.serviceType }, now),
        ];
        await saveRequest(row, {
          status: "offered", offeredTo: m.mechanicUserId, offerExpiresAt: expiresAt, openOffer: "1",
          offerArrivalAt: m.arrivalAt, tried, updatedAt: iso(now),
        }, ["jobId", "mechanicUserId"], guard.cond, guard.values, tl);
        return { status: "offered", requestId: row.requestId, offeredTo: m.mechanicUserId, offerExpiresAt: expiresAt, arrivalAt: m.arrivalAt };
      }

      // needs_choice / waiting_for_preferred / no_match
      const status = step.kind;
      const tl = [event(status, now, { reason: step.reason, preferred: step.preferred })];
      if (status === "no_match") tl.push(notify("no_match", { customerUserId: row.customerUserId }, { requestId: row.requestId, reason: step.reason }, now));
      await saveRequest(row, { status, tried, updatedAt: iso(now), ...(step.reason ? { reason: step.reason } : {}) },
        ["openOffer", "offeredTo", "offerExpiresAt", "jobId", "mechanicUserId"], guard.cond, guard.values, tl);
      if (status === "no_match" && hooks.onRequestEnded) await hooks.onRequestEnded(row, status, now);
      return { status, requestId: row.requestId, reason: step.reason, preferred: step.preferred };
    }
    await saveRequest(row, { status: "no_match", reason: "retries_exhausted", tried, updatedAt: iso(now) },
      ["openOffer", "offeredTo", "offerExpiresAt", "jobId", "mechanicUserId"], guard.cond, guard.values);
    if (hooks.onRequestEnded) await hooks.onRequestEnded(row, "no_match", now);
    return { status: "no_match", requestId: row.requestId, reason: "retries_exhausted" };
  }

  // ── customer (direct invoke today; a consumer route in phase 5) ──────────────
  async function book(customerUserId, requestIn, now, extra = {}) {
    // Blocks, history and the preferred mechanic come from this customer's past jobs.
    const ctx = ratings ? await ratings.customerContext(customerUserId) : null;
    const request = withCustomerContext(requestIn, ctx);
    const row = {
      requestId: `req_${randomUUID()}`, customerUserId, request, status: "new", tried: [],
      createdAt: iso(now), updatedAt: iso(now), timeline: [event("created", now)], ...extra,
    };
    await ddb.send(new PutCommand({ TableName: T.request, Item: row, ConditionExpression: "attribute_not_exists(requestId)" }));
    return dispatch(row, now);
  }

  /** Customer answers the preferred-mechanic question. */
  async function choose(requestId, customerUserId, choice, now) {
    const row = await getRequest(requestId);
    if (!row || row.customerUserId !== customerUserId) return { error: "not_found" };
    if (!["needs_choice", "waiting_for_preferred"].includes(row.status)) return { error: "not_waiting_for_choice", status: row.status };
    if (!["someone_now", "wait"].includes(choice)) return { error: 'choice: "someone_now" | "wait"' };
    row.request = { ...row.request, ifPreferredUnavailable: choice };
    await saveRequest(row, { request: row.request, updatedAt: iso(now) }, [], "#s = :st", { ":st": row.status },
      [event("customer_choice", now, { choice })]);
    return dispatch(row, now);
  }

  async function customerCancel(requestId, customerUserId, now) {
    const row = await getRequest(requestId);
    if (!row || row.customerUserId !== customerUserId) return { error: "not_found" };
    if (row.status === "cancelled") return { status: "cancelled", requestId };
    if (row.jobId) {
      const job = await getJob(row.jobId);
      if (job && !canTransition(job.status, "cancelled")) return { error: "too_late_to_cancel", jobStatus: job.status };
      // Fees and the free-cancel window come with the cancellation policy (numbers TBD).
      await ddb.send(new UpdateCommand({
        TableName: T.job, Key: { jobId: row.jobId },
        UpdateExpression: "SET #s = :c, cancelledBy = :who, updatedAt = :now, timeline = list_append(timeline, :tl)",
        ConditionExpression: "#s IN (:b, :e, :a)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":c": "cancelled", ":who": "customer", ":now": iso(now), ":b": "booked", ":e": "en_route", ":a": "arrived",
          ":tl": [event("cancelled", now, { by: "customer" })] },
      }));
      if (job) notify("job_cancelled", { mechanicUserId: job.mechanicUserId }, { jobId: row.jobId, by: "customer", arrivalAt: job.startAt, serviceType: job.serviceType }, now);
    }
    await saveRequest(row, { status: "cancelled", cancelledBy: "customer", updatedAt: iso(now) },
      ["openOffer", "offeredTo", "offerExpiresAt"], undefined, {}, [event("cancelled", now, { by: "customer" })]);
    if (hooks.onRequestEnded) await hooks.onRequestEnded(row, "cancelled", now);
    return { status: "cancelled", requestId };
  }

  // ── mechanic ────────────────────────────────────────────────────────────────
  async function accept(requestId, mechanicUserId, now) {
    const row = await getRequest(requestId);
    if (!row || row.offeredTo !== mechanicUserId || row.status !== "offered") return { http: 404, error: "no_open_offer" };
    if (Date.parse(row.offerExpiresAt) <= now) return { http: 410, error: "offer_expired" };
    const guard = {
      cond: "#s = :offered AND offeredTo = :me AND offerExpiresAt = :exp",
      values: { ":offered": "offered", ":me": mechanicUserId, ":exp": row.offerExpiresAt },
    };
    const r = await bookFor(row, mechanicUserId, now, guard);
    if (ratings) await ratings.onOffer(mechanicUserId, true);
    if (r.ok) return { http: 200, status: "booked", job: r.job };
    if (r.reason === "request_changed") return { http: 409, error: "offer_no_longer_open" };
    // Accepting would now make them late (or their calendar changed): pass it on.
    const fresh = await getRequest(requestId);
    const next = await dispatch(fresh, now, guard);
    return { http: 409, error: "no_longer_on_time", reason: r.reason, request: next.status };
  }

  async function decline(requestId, mechanicUserId, reason, now) {
    const row = await getRequest(requestId);
    if (!row || row.offeredTo !== mechanicUserId || row.status !== "offered") return { http: 404, error: "no_open_offer" };
    await saveRequest(row, { updatedAt: iso(now) }, [], undefined, {},
      [event("declined", now, { mechanicUserId, reason: reason || null })]);
    if (ratings) await ratings.onOffer(mechanicUserId, true);
    const next = await dispatch(row, now, {
      cond: "#s = :offered AND offeredTo = :me", values: { ":offered": "offered", ":me": mechanicUserId },
    });
    return { http: 200, status: "declined", request: next.status };
  }

  /** EventBridge, every minute: expired offers go to the next mechanic. */
  async function sweep(now) {
    const r = await ddb.send(new QueryCommand({
      TableName: T.request, IndexName: "OpenOfferIndex",
      KeyConditionExpression: "openOffer = :o AND offerExpiresAt <= :now",
      ExpressionAttributeValues: { ":o": "1", ":now": iso(now) }, Limit: 50,
    }));
    const out = [];
    for (const item of r.Items || []) {
      const row = await getRequest(item.requestId);
      if (!row || row.status !== "offered") continue;
      const guard = {
        cond: "#s = :offered AND offeredTo = :me AND offerExpiresAt = :exp",
        values: { ":offered": "offered", ":me": row.offeredTo, ":exp": row.offerExpiresAt },
      };
      try {
        await saveRequest(row, { updatedAt: iso(now) }, [], guard.cond, guard.values,
          [event("offer_expired", now, { mechanicUserId: row.offeredTo })]);
        if (ratings) await ratings.onOffer(row.offeredTo, false);
        const next = await dispatch(row, now, guard);
        out.push({ requestId: row.requestId, expired: row.offeredTo, now: next.status });
      } catch (e) {
        if (e.name !== "ConditionalCheckFailedException") throw e; // accepted/declined meanwhile: fine
      }
    }
    const revealed = ratings ? await ratings.sweepReveals(now) : 0;
    return { swept: out.length, results: out, ratingsRevealed: revealed };
  }

  async function myOffersAndJobs(mechanicUserId, fromIso, toIso, now) {
    const [offers, jobs] = await Promise.all([
      ddb.send(new QueryCommand({
        TableName: T.request, IndexName: "OfferedToIndex",
        KeyConditionExpression: "offeredTo = :m AND offerExpiresAt > :now",
        ExpressionAttributeValues: { ":m": mechanicUserId, ":now": iso(now) },
      })),
      ddb.send(new QueryCommand({
        TableName: T.job, IndexName: "MechanicStartIndex",
        KeyConditionExpression: "mechanicUserId = :m AND startAt BETWEEN :a AND :b",
        ExpressionAttributeValues: { ":m": mechanicUserId, ":a": fromIso, ":b": toIso },
      })),
    ]);
    // A mechanic sees the job, the window and the address; never the customer's id or history.
    const offerView = (o) => (o.kind === "service"
      // Customer service request: ZIP + city only until booked, never the address or who.
      ? { requestId: o.requestId, serviceType: o.request.serviceType, serviceTypes: o.request.serviceTypes, vehicleType: o.request.vehicleType,
        zip: o.draft?.zip, city: o.draft?.city || null, vehicle: publicVehicle(o.draft?.vehicle), windowStart: o.request.windowStart,
        windowEnd: o.request.windowEnd, arrivalAt: o.offerArrivalAt, notes: o.request.notes, offerExpiresAt: o.offerExpiresAt,
        pricing: o.pricing ? { lines: o.pricing.lines.filter((l) => l.kind !== "voucher"), subtotal: o.pricing.subtotal } : null }
      : { requestId: o.requestId, serviceType: o.request.serviceType, vehicleType: o.request.vehicleType,
        addressLabel: o.request.addressLabel, location: o.request.location, windowStart: o.request.windowStart,
        windowEnd: o.request.windowEnd, arrivalAt: o.offerArrivalAt, notes: o.request.notes, offerExpiresAt: o.offerExpiresAt });
    const done = (jobs.Items || []).filter((j) => j.status === "completed").map((j) => j.jobId);
    const rows = ratings && done.length ? await ratings.rowsForJobs(done) : {};
    const jobView = ({ customerUserId, timeline, ...j }) => ({
      ...j, timeline, ...(j.status === "completed" ? { rating: ratingView(rows[j.jobId], "mechanic") } : {}),
    });
    return {
      offers: (offers.Items || []).filter((o) => o.status === "offered").map(offerView),
      jobs: (jobs.Items || []).map(jobView),
    };
  }

  async function setJobStatus(jobId, mechanicUserId, to, now) {
    const job = await getJob(jobId);
    if (!job || job.mechanicUserId !== mechanicUserId) return { http: 404, error: "not_found" };
    if (job.status === to && to !== "cancelled") {
      // A repeated tap or retry: same answer, and completion side effects are re-checked
      // (they are idempotent: one service record per job, one voucher redemption).
      if (to === "completed" && hooks.onServiceJobCompleted) await hooks.onServiceJobCompleted(job, now);
      return { http: 200, jobId, status: to, idempotent: true };
    }
    if (!canTransition(job.status, to) || to === "cancelled") {
      return { http: 409, error: "bad_transition", from: job.status, to, allowed: (JOB_TRANSITIONS_FOR(job.status)) };
    }
    const stamp = { en_route: "enRouteAt", arrived: "arrivedAt", in_progress: "startedAt", completed: "completedAt" }[to];
    await ddb.send(new UpdateCommand({
      TableName: T.job, Key: { jobId },
      UpdateExpression: `SET #s = :to, ${stamp} = :now, updatedAt = :now, timeline = list_append(timeline, :tl)`,
      ConditionExpression: "#s = :from AND mechanicUserId = :me",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":to": to, ":from": job.status, ":me": mechanicUserId, ":now": iso(now), ":tl": [event(to, now)] },
    }));
    if (ratings && to === "arrived") await ratings.onArrived(job, now);
    if (ratings && to === "completed") await ratings.onCompleted(job, now);
    // First paid job = activation in no-license states; also feeds the level.
    if (onJobCompleted && to === "completed") await onJobCompleted(mechanicUserId, now);
    if (to === "en_route") notify("mechanic_on_the_way", { customerUserId: job.customerUserId }, { jobId }, now);
    if (to === "arrived") notify("mechanic_arrived", { customerUserId: job.customerUserId }, { jobId }, now);
    if (to === "completed") notify("job_completed_rate", { customerUserId: job.customerUserId, mechanicUserId }, { jobId }, now);
    if (to === "completed" && hooks.onServiceJobCompleted) await hooks.onServiceJobCompleted({ ...job, status: to, completedAt: iso(now) }, now);
    return { http: 200, jobId, status: to };
  }

  /** Mechanic cancels a booked job: a strike, and the customer is re-dispatched. */
  async function mechanicCancel(jobId, mechanicUserId, reason, now) {
    const job = await getJob(jobId);
    if (!job || job.mechanicUserId !== mechanicUserId) return { http: 404, error: "not_found" };
    if (!canTransition(job.status, "cancelled")) return { http: 409, error: "too_late_to_cancel", status: job.status };
    const hoursBefore = (Date.parse(job.startAt) - now) / 3600000;
    await ddb.send(new TransactWriteCommand({ TransactItems: [
      { Update: {
        TableName: T.job, Key: { jobId },
        UpdateExpression: "SET #s = :c, cancelledBy = :who, cancelReason = :r, updatedAt = :now, timeline = list_append(timeline, :tl)",
        ConditionExpression: "#s = :from AND mechanicUserId = :me",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":c": "cancelled", ":who": "mechanic", ":r": reason || null, ":now": iso(now),
          ":from": job.status, ":me": mechanicUserId, ":tl": [event("cancelled", now, { by: "mechanic", reason: reason || null })] },
      } },
      { Update: {
        // The strike log moved to the offender ledger (offenders.mjs, hooks.onMechanicCancel): inside the
        // cancellationPolicy window it is an offense. Without the hook (no ledger) the old list is kept.
        TableName: T.profile, Key: { mechanicUserId },
        UpdateExpression: hooks.onMechanicCancel ? "SET bookingSeq = if_not_exists(bookingSeq, :z) + :one"
          : "SET strikes = list_append(if_not_exists(strikes, :e), :s), bookingSeq = if_not_exists(bookingSeq, :z) + :one",
        ExpressionAttributeValues: hooks.onMechanicCancel ? { ":z": 0, ":one": 1 } : { ":e": [], ":z": 0, ":one": 1,
          ":s": [{ jobId, at: iso(now), kind: "mechanic_cancel", hoursBefore: Math.round(hoursBefore * 10) / 10, reason: reason || null }] },
      } },
    ] }));
    let standing = null;
    if (hooks.onMechanicCancel) {
      standing = await hooks.onMechanicCancel(job, Math.round(hoursBefore * 10) / 10, reason, now).catch((e) => { console.warn("onMechanicCancel", e.message); return null; });
    }
    const row = await getRequest(job.requestId);
    let next = null;
    if (row && row.status === "booked" && row.jobId === jobId) {
      notify("mechanic_cancelled_rebooking", { customerUserId: row.customerUserId }, { requestId: row.requestId }, now);
      const tried = [...new Set([...(row.tried || []), mechanicUserId])];
      // Re-dispatch from the same request. The customer keeps their window.
      next = await dispatch({ ...row, tried, status: "booked" }, now,
        { cond: "#s = :b AND jobId = :j", values: { ":b": "booked", ":j": jobId } });
    }
    return { http: 200, jobId, status: "cancelled", strikeRecorded: true, customerRedispatch: next?.status ?? null,
      ...(standing ? { standing: { status: standing.status, offenses90d: standing.offenses90d } } : {}) };
  }

  return { book, choose, customerCancel, accept, decline, sweep, myOffersAndJobs, setJobStatus, mechanicCancel, getRequest, getJob, bookFor, dispatch, flush, notify, REQUEST_FINAL };
}


/** What a booked service job carries for ITS mechanic only (the address and first name). */
function serviceJobFields(row) {
  return {
    kind: "service",
    serviceTypes: row.request.serviceTypes || [row.request.serviceType],
    address: row.privateAddress?.address || null,
    addressNotes: row.privateAddress?.addressNotes || null,
    zip: row.draft?.zip || null, city: row.draft?.city || null,
    customerFirstName: row.customerFirstName || null,
    vehicle: publicVehicle(row.draft?.vehicle),
    intake: row.draft ? { symptom: row.draft.symptom || null, onset: row.draft.onset || null, codes: row.draft.codes || [],
      parts: row.draft.parts, safetyFlags: row.draft.safetyFlags || [], notes: row.draft.notes || null } : null,
    slotLabel: row.draft?.slotLabel || null,
    // The mechanic's price: the full amount. A Carsido voucher is never taken from it.
    pricing: row.pricing ? { lines: row.pricing.lines.filter((l) => l.kind !== "voucher"), subtotal: row.pricing.subtotal, mode: row.mode } : null,
  };
}

// The error lists what IS allowed (cancel has its own action).
function JOB_TRANSITIONS_FOR(s) { return (JOB_TRANSITIONS[s] || []).filter((x) => x !== "cancelled"); }
