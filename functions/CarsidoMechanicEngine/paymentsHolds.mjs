/**
 * Card holds (pre-authorization), automatic charge retries, ops alerts: the I/O half (Round 5, Dec 24 2026,
 * DEV, Stripe TEST). Rules: preauth.mjs. Built by makePayments (paymentsStore.mjs), which passes its helpers in `x`.
 *
 * STORAGE  CarsidoServicePayment_{env}
 *   req#<id> / preauth      {state: scheduled|held|failed|captured|released, holds:[{id (pi), kind: primary|delta,
 *                            amountCents, feeCents, status: held|requires_action|failed|captured|released, acct,
 *                            expiresAt, createdAt, card, clonedPm, actionUrl?, purpose?}], scheduledFor, cancelAt,
 *                            nextRetryAt, firstFailedAt, failureKind, lastFailure, deltaFailure, deltaRetryAt,
 *                            releaseAt, startAt, jobId, acct, expectedCents, lockUntil/lockId (lease)}
 *   req#<id> / sched        {dueSk}: pointer to this request's ONE row in the due index
 *   due      / <iso>#<id>   due index the every-minute sweep queries (pk = "due", sk <= now)
 *   cust#<c> / holdfail#<id> a failed hold waiting for a card update (a card change retries it at once)
 *   alert    / <iso>#<kind>  every ops alert sent (channels + result), ttl 180 days
 *   budget   / <YYYY-MM>    + alert80 / alert100 (ISO): each threshold alerts once per month
 * The request row mirrors `payment.hold` (holdView), `payment.retry {attempt, nextAt}` and, while a hold has a
 * problem, payment.status auth_failed | requires_action (+ holdProblem:true); the JOB row gets `paymentSecured`.
 *
 * CONCURRENCY. Hold work for one request runs under a lease on the preauth item (lockUntil, 90 s, real clock),
 * so the sweep, a card update and a webhook never place two holds. Every Stripe POST has an idempotency key.
 */
import {
  iso, preauthCfg, retryCfg, alertsCfg, holdTiming, cancelAtFor, holdExpiry, needsReauth, allocateCapture, holdForLateFee,
  retryNextAt, budgetCrossings, holdView, paymentSecured, nextDue,
} from "./preauth.mjs";

const H = 3600000;
const ccf = (e) => e?.name === "ConditionalCheckFailedException";
const LIVE_JOB = ["booked", "en_route", "arrived", "in_progress"];

export function makeHolds(x) {
  const { ddb, T, cmd, env, log } = x;
  const { GetCommand, PutCommand, UpdateCommand, QueryCommand, DeleteCommand } = cmd;
  const getJob = async (id) => (id ? (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId: id } }))).Item || null : null);
  const getPre = async (rid) => { const p = await x.getP(`req#${rid}`, "preauth"); return p && p.state ? p : (p ? { ...p, state: "none" } : null); };
  const on = (c) => (c ? preauthCfg(c.value) : null);
  const retryOn = (c) => (c ? retryCfg(c.value) : null);

  async function setPre(rid, fields) {
    const names = {}, vals = {}, sets = [], rems = [];
    for (const [k, v] of Object.entries(fields)) {
      names[`#${k}`] = k;
      if (v === undefined || v === null) rems.push(`#${k}`); else { vals[`:${k}`] = v; sets.push(`#${k} = :${k}`); }
    }
    vals[":u"] = new Date().toISOString(); names["#updatedAt"] = "updatedAt"; sets.push("#updatedAt = :u");
    await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: `req#${rid}`, sk: "preauth" }, ExpressionAttributeNames: names, ExpressionAttributeValues: vals,
      UpdateExpression: `SET ${sets.join(", ")}${rems.length ? ` REMOVE ${rems.join(", ")}` : ""}` }));
    return getPre(rid);
  }

  /** Same, but wait for a short-lived lease (a sweep minute) instead of giving up: completion and late fees must run. */
  async function withLockWait(rid, fn, tries = 8) {
    for (let i = 0; i < tries; i++) {
      const r = await withLock(rid, fn);
      if (!r?.busy) return r;
      await new Promise((res) => setTimeout(res, 1500));
    }
    return { busy: true };
  }

  /** Lease on the preauth item (real clock: injected test clocks never hold a lock for days). */
  async function withLock(rid, fn) {
    const t = Date.now(), id = Math.random().toString(36).slice(2);
    try {
      await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: `req#${rid}`, sk: "preauth" }, UpdateExpression: "SET lockUntil = :u, lockId = :i",
        ConditionExpression: "attribute_not_exists(lockUntil) OR lockUntil < :t", ExpressionAttributeValues: { ":u": t + 90000, ":i": id, ":t": t } }));
    } catch (e) { if (ccf(e)) return { busy: true }; throw e; }
    try { return await fn(); } finally {
      await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: `req#${rid}`, sk: "preauth" }, UpdateExpression: "REMOVE lockUntil, lockId",
        ConditionExpression: "lockId = :i", ExpressionAttributeValues: { ":i": id } })).catch(() => {});
    }
  }

  // ── due index ───────────────────────────────────────────────────────────
  async function schedule(rid, atMs) {
    const ptr = await x.getP(`req#${rid}`, "sched");
    const sk = Number.isFinite(atMs) ? `${iso(atMs)}#${rid}` : null;
    if ((ptr?.dueSk || null) === sk) return;
    if (ptr?.dueSk) await ddb.send(new DeleteCommand({ TableName: T.payment, Key: { pk: "due", sk: ptr.dueSk } })).catch(() => {});
    if (!sk) { await ddb.send(new DeleteCommand({ TableName: T.payment, Key: { pk: `req#${rid}`, sk: "sched" } })).catch(() => {}); return; }
    await ddb.send(new PutCommand({ TableName: T.payment, Item: { pk: "due", sk, requestId: rid } }));
    await ddb.send(new PutCommand({ TableName: T.payment, Item: { pk: `req#${rid}`, sk: "sched", dueSk: sk } }));
  }
  async function reschedule(c, rid) {
    const [pre, charge, late] = await Promise.all([getPre(rid), x.getP(`req#${rid}`, "charge"), x.getP(`req#${rid}`, "latefee")]);
    await schedule(rid, nextDue(pre, charge, late, on(c)));
  }

  // ── markers: failed holds waiting for a card update ────────────────────
  const markFail = (cust, rid, now) => ddb.send(new PutCommand({ TableName: T.payment, Item: { pk: `cust#${cust}`, sk: `holdfail#${rid}`, requestId: rid, at: iso(now) } })).catch(() => {});
  const clearFail = (cust, rid) => ddb.send(new DeleteCommand({ TableName: T.payment, Key: { pk: `cust#${cust}`, sk: `holdfail#${rid}` } })).catch(() => {});
  async function failedHoldsOf(cust) {
    const r = await ddb.send(new QueryCommand({ TableName: T.payment, KeyConditionExpression: "pk = :p AND begins_with(sk, :s)",
      ExpressionAttributeValues: { ":p": `cust#${cust}`, ":s": "holdfail#" } }));
    return (r.Items || []).map((i) => i.requestId);
  }

  // ── mirror onto the request (customer) + job (mechanic) ────────────────
  const HOLD_STATUSES = new Set([undefined, null, "none", "card_saved", "authorized", "auth_failed", "requires_action"]);
  async function mirror(rid, pre, jobId) {
    const view = holdView(pre);
    const problem = pre?.state === "failed" ? pre.failureKind : pre?.deltaFailure ? pre.deltaFailure.kind : null;
    const pending = (pre?.holds || []).find((h) => h.status === "requires_action");
    await x.setPayment(rid, (cur) => {
      const next = { ...cur, hold: view };
      // Only hold-derived statuses are touched: never a charged / failed charge / refunded state.
      if (HOLD_STATUSES.has(cur.status) && !(cur.status === "requires_action" && !cur.holdProblem)) {
        if (problem) {
          Object.assign(next, { status: problem, holdProblem: true, failureMessage: x.customerFailure(pre.state === "failed" ? pre.lastFailure : pre.deltaFailure),
            actionUrl: problem === "requires_action" ? pending?.actionUrl || null : null });
        } else if (cur.holdProblem || ["authorized", "auth_failed"].includes(cur.status) || (pre?.state === "held" && HOLD_STATUSES.has(cur.status))) {
          next.status = pre?.state === "held" ? "authorized" : "card_saved";
          delete next.holdProblem; next.failureMessage = null; next.actionUrl = null;
        }
      }
      return next;
    }).catch((e) => log.warn("holds mirror", e.message));
    const jid = jobId || pre?.jobId;
    if (jid) await ddb.send(new UpdateCommand({ TableName: T.job, Key: { jobId: jid }, UpdateExpression: "SET paymentSecured = :b",
      ConditionExpression: "attribute_exists(jobId)", ExpressionAttributeValues: { ":b": paymentSecured(pre) } })).catch(() => {});
  }

  // ── notifications ──────────────────────────────────────────────────────
  async function tellCustomer(row, emailKind, pushKind, p = {}) {
    await x.sendEmail(emailKind, row.customerEmail, { firstName: row.customerFirstName, service: x.serviceName(row), vehicle: row.draft?.vehicle, ...p }).catch(() => {});
    if (x.notifyCustomer && pushKind) await Promise.resolve(x.notifyCustomer(row.customerUserId, pushKind, { requestId: row.requestId })).catch(() => {});
  }
  async function alert(c, kind, data, now) {
    const ac = alertsCfg(c?.value);
    const result = x.opsAlert ? await x.opsAlert(ac, kind, data).catch((e) => ({ error: e.message })) : { skipped: "no_sender" };
    await ddb.send(new PutCommand({ TableName: T.payment, Item: { pk: "alert", sk: `${iso(now)}#${kind}#${Math.random().toString(36).slice(2, 6)}`, kind, data, result,
      at: iso(now), ttl: Math.floor(Date.now() / 1000) + 180 * 86400 } })).catch(() => {});
    return result;
  }

  // ── Stripe ─────────────────────────────────────────────────────────────
  async function cancelPi(c, acct, id, reason = "requested_by_customer") {
    try { await x.stripe(c).post(`/v1/payment_intents/${id}/cancel`, { cancellation_reason: reason }, { account: acct, idempotencyKey: `carsido-holdcancel-${env}-${id}` }); return true; }
    catch (e) { log.warn("hold cancel", id, e.code || e.message); return e.code === "payment_intent_unexpected_state"; }
  }

  /** Create one manual-capture PI on the connected account. -> {status: held|requires_action|failed, pi, hold?, failure?} */
  async function createHold(c, pa, { row, acct, amountCents, feeCents, kind, n, jobId, now }) {
    const cust = await x.customerRow(row.customerUserId);
    const cards = cust?.stripeCustomerId ? await x.listCards(c, row.customerUserId) : { defaultId: null };
    if (!cards.defaultId) return { status: "failed", failure: { code: "no_card", message: "No saved card" } };
    const tag = `${kind === "primary" ? "p" : "d"}${n}`;
    const cloned = await x.clonePm(c, acct, cust.stripeCustomerId, cards.defaultId, row.requestId, `hold-${tag}`);
    const base = { kind, amountCents, feeCents, acct, createdAt: iso(now), card: cards.defaultCard || null };
    let pi;
    try {
      pi = await x.stripe(c).post("/v1/payment_intents", {
        amount: amountCents, currency: "usd", payment_method: cloned.id, confirm: true, off_session: true, capture_method: "manual",
        payment_method_types: ["card"], application_fee_amount: Math.max(0, Math.min(feeCents, amountCents)), // ALWAYS explicit (platform pricing scheme)
        description: kind === "primary" ? "Card hold for Carsido mobile mechanic service" : "Card hold for approved extra work",
        metadata: { carsidoRequestId: row.requestId, kind: "hold", holdKind: kind, env, jobId: jobId || "" }, expand: ["latest_charge"],
      }, { account: acct, idempotencyKey: `carsido-hold-${env}-${row.requestId}-${tag}` });
    } catch (e) {
      if (e.name !== "StripeError" || !e.paymentIntent) throw e;
      pi = e.paymentIntent;
      if (e.code === "authentication_required" || e.declineCode === "authentication_required") {
        const again = await x.clonePm(c, acct, cust.stripeCustomerId, cards.defaultId, row.requestId, `hold-${tag}-action`);
        const a = await x.actionLink(c, acct, pi.id, again.id, row.requestId);
        return { status: "requires_action", pi: a.pi || pi, hold: { ...base, id: pi.id, status: "requires_action", actionUrl: a.url || null, clonedPm: again.id },
          failure: { code: "authentication_required", message: e.message } };
      }
      return { status: "failed", pi, hold: { ...base, id: pi.id, status: "failed" }, failure: { code: e.declineCode || e.code || "card_error", message: e.message } };
    }
    if (pi.status === "requires_capture") {
      return { status: "held", pi, hold: { ...base, id: pi.id, status: "held", clonedPm: cloned.id, expiresAt: iso(holdExpiry(pi, (pi.created || Date.now() / 1000) * 1000, pa)) } };
    }
    if (pi.status === "requires_action") {
      const a = await x.actionLink(c, acct, pi.id, cloned.id, row.requestId);
      return { status: "requires_action", pi: a.pi || pi, hold: { ...base, id: pi.id, status: "requires_action", actionUrl: a.url || pi.next_action?.redirect_to_url?.url || null, clonedPm: cloned.id },
        failure: { code: "authentication_required" } };
    }
    return { status: "failed", pi, hold: { ...base, id: pi.id, status: "failed" }, failure: { code: pi.last_payment_error?.decline_code || pi.last_payment_error?.code || "card_error" } };
  }

  /** Context for hold work: booked request + live job + the mechanic's charges-enabled account. */
  async function context(rid) {
    const row = await x.getRow(rid);
    const job = await getJob(row?.jobId);
    if (!row || row.kind !== "service" || row.status !== "booked" || !job || !LIVE_JOB.includes(job.status)) return { row, job, skip: "not_booked" };
    const profile = await x.getProfile(job.mechanicUserId);
    const acct = profile?.stripeConnect?.chargesEnabled ? profile.stripeConnect.accountId : null;
    if (!acct) return { row, job, skip: "no_connected_account" };
    return { row, job, acct };
  }
  async function holdBill(row, job, now) {
    return x.buildBill({ row, serviceLines: row.pricing?.lines || [], voucherUsd: x.voucherUsdOf(row), mechanicUserId: job.mechanicUserId, stage: "hold", estimate: true, now });
  }

  /** A requires_action hold the customer confirmed in the browser is now capturable: mark it held. */
  async function syncPending(c, pa, pre) {
    let changed = false;
    for (const h of pre?.holds || []) {
      if (h.status !== "requires_action") continue;
      const pi = await x.stripe(c).get(`/v1/payment_intents/${h.id}`, { expand: ["latest_charge"] }, { account: h.acct }).catch(() => null);
      if (pi?.status === "requires_capture") {
        Object.assign(h, { status: "held", expiresAt: iso(holdExpiry(pi, (pi.created || Date.now() / 1000) * 1000, pa)), actionUrl: null });
        changed = true;
      }
    }
    if (!changed) return pre;
    const primaryHeld = pre.holds.some((h) => h.kind === "primary" && h.status === "held");
    const deltaPending = pre.holds.some((h) => h.kind === "delta" && h.status !== "held" && h.status !== "released" && h.status !== "captured");
    return setPre(pre.pk.slice(4), { holds: pre.holds, ...(primaryHeld && pre.state === "failed" ? { state: "held", heldAt: iso(Date.now()), failureKind: null, lastFailure: null, cancelAt: null, nextRetryAt: null, firstFailedAt: null } : {}),
      ...(!deltaPending ? { deltaFailure: null, deltaRetryAt: null } : {}) });
  }

  /** Place (or retry) the primary hold. Caller holds the lock. */
  async function placePrimary(c, pa, rid, now, why) {
    const ctx = await context(rid);
    if (ctx.skip) return { skipped: ctx.skip };
    const { row, job, acct } = ctx;
    let pre = (await getPre(rid)) || { state: "none", holds: [] };
    pre = await syncPending(c, pa, pre) || pre;
    if (pre.state === "held" && pre.holds.some((h) => h.kind === "primary" && h.status === "held" && h.acct === acct)) { await mirror(rid, pre, job.jobId); return { status: "held", already: true }; }
    // A primary that needed action / failed is replaced: cancel its PaymentIntent first (no dangling auth).
    for (const h of pre.holds || []) if (h.kind === "primary" && ["requires_action", "failed"].includes(h.status)) { await cancelPi(c, h.acct, h.id, "abandoned"); h.status = "released"; }
    const bill = await holdBill(row, job, now);
    const amountCents = bill.split.chargeCents, feeCents = bill.split.applicationFeeCents;
    if (amountCents < 50) { pre = await setPre(rid, { state: "none", expectedCents: amountCents }); await mirror(rid, pre, job.jobId); return { skipped: "amount_too_small" }; }
    const n = (pre.attempts || 0) + 1;
    const r = await createHold(c, pa, { row, acct, amountCents, feeCents, kind: "primary", n, jobId: job.jobId, now })
      .catch((e) => ({ status: "failed", failure: { code: e.code || "stripe_error", message: e.message } }));
    const others = (pre.holds || []).filter((h) => !(h.kind === "primary" && h.status === "released"));
    const holds = r.hold ? [...others, r.hold] : others;
    if (r.status === "held") {
      pre = await setPre(rid, { state: "held", holds, attempts: n, heldAt: iso(now), expectedCents: amountCents, jobId: job.jobId, acct, startAt: job.startAt,
        failureKind: null, lastFailure: null, cancelAt: null, nextRetryAt: null, firstFailedAt: null, scheduledFor: null, releaseAt: null });
      await clearFail(row.customerUserId, rid);
      await mirror(rid, pre, job.jobId);
      await x.audit(rid, "hold_placed", { paymentIntentId: r.pi.id, amount: amountCents / 100, why, expiresAt: r.hold.expiresAt }, now);
      return { status: "held", paymentIntentId: r.pi.id, amountCents };
    }
    const firstFailedAt = pre.firstFailedAt || iso(now);
    const start = Date.parse(job.startAt);
    const notify = !pre.lastNotifiedAt || now - Date.parse(pre.lastNotifiedAt) >= pa.notifyEveryHours * H || pre.failureKind !== r.status;
    pre = await setPre(rid, { state: "failed", holds, attempts: n, expectedCents: amountCents, jobId: job.jobId, acct, startAt: job.startAt,
      failureKind: r.status === "requires_action" ? "requires_action" : "auth_failed", lastFailure: r.failure || { code: "card_error" }, firstFailedAt,
      cancelAt: iso(cancelAtFor(start, Date.parse(firstFailedAt), pa)), nextRetryAt: iso(now + pa.retryEveryHours * H), scheduledFor: null,
      ...(notify ? { lastNotifiedAt: iso(now) } : {}) });
    await markFail(row.customerUserId, rid, now);
    await mirror(rid, pre, job.jobId);
    await x.audit(rid, "hold_failed", { failure: r.failure, paymentIntentId: r.pi?.id || null, why, cancelAt: pre.cancelAt }, now);
    if (notify) {
      if (pre.failureKind === "requires_action") await tellCustomer(row, "hold_action", "payment_action_required", { total: amountCents / 100, cancelAt: pre.cancelAt });
      else await tellCustomer(row, "hold_failed", "payment_card_problem", { total: amountCents / 100, reason: x.customerFailure(r.failure), cancelAt: pre.cancelAt });
    }
    return { status: pre.failureKind, failure: r.failure, cancelAt: pre.cancelAt };
  }

  /** Extra work approved while the primary is held: a second manual-capture hold for the difference. */
  async function placeDelta(c, pa, rid, now) {
    const ctx = await context(rid);
    if (ctx.skip) return { skipped: ctx.skip };
    const { row, job, acct } = ctx;
    let pre = await getPre(rid);
    if (!pre || pre.state !== "held") return { skipped: "no_primary_hold" };
    pre = await syncPending(c, pa, pre) || pre;
    for (const h of pre.holds) if (h.kind === "delta" && ["requires_action", "failed"].includes(h.status)) { await cancelPi(c, h.acct, h.id, "abandoned"); h.status = "released"; }
    const held = pre.holds.filter((h) => h.status === "held" && h.acct === acct);
    const bill = await holdBill(row, job, now);
    const heldCents = held.reduce((s, h) => s + h.amountCents, 0), heldFee = held.reduce((s, h) => s + (h.feeCents || 0), 0);
    const delta = bill.split.chargeCents - heldCents;
    const holds0 = pre.holds.filter((h) => !(h.kind === "delta" && h.status === "released"));
    if (delta < 50) { pre = await setPre(rid, { holds: holds0, deltaFailure: null, deltaRetryAt: null }); await mirror(rid, pre, job.jobId); return { skipped: "no_delta", deltaCents: delta }; }
    const fee = Math.max(0, Math.min(delta, bill.split.applicationFeeCents - heldFee));
    const n = (pre.deltaAttempts || 0) + 1;
    const r = await createHold(c, pa, { row, acct, amountCents: delta, feeCents: fee, kind: "delta", n, jobId: job.jobId, now })
      .catch((e) => ({ status: "failed", failure: { code: e.code || "stripe_error", message: e.message } }));
    const holds = r.hold ? [...holds0, r.hold] : holds0;
    if (r.status === "held") {
      pre = await setPre(rid, { holds, deltaAttempts: n, deltaFailure: null, deltaRetryAt: null, expectedCents: bill.split.chargeCents });
      await clearFail(row.customerUserId, rid);
      await mirror(rid, pre, job.jobId);
      await x.audit(rid, "delta_hold_placed", { paymentIntentId: r.pi.id, amount: delta / 100 }, now);
      return { status: "held", paymentIntentId: r.pi.id, deltaCents: delta };
    }
    const kind = r.status === "requires_action" ? "requires_action" : "auth_failed";
    pre = await setPre(rid, { holds, deltaAttempts: n, deltaFailure: { kind, ...(r.failure || { code: "card_error" }) }, deltaRetryAt: iso(now + pa.retryEveryHours * H), expectedCents: bill.split.chargeCents });
    await markFail(row.customerUserId, rid, now);
    await mirror(rid, pre, job.jobId);
    await x.audit(rid, "delta_hold_failed", { failure: r.failure, deltaCents: delta }, now);
    if (kind === "requires_action") await tellCustomer(row, "hold_action", "payment_action_required", { total: delta / 100, extraWork: true });
    else await tellCustomer(row, "hold_failed", "payment_card_problem", { total: delta / 100, reason: x.customerFailure(r.failure), extraWork: true });
    return { status: kind, failure: r.failure, deltaCents: delta };
  }

  /** Release every live hold (cancel the PaymentIntents). Caller holds the lock or the request is over. */
  async function releaseHolds(c, rid, reason, now, { state = "released" } = {}) {
    const pre = await getPre(rid);
    if (!pre || !pre.holds?.length) { if (pre && pre.state === "scheduled") { const p = await setPre(rid, { state: "released", releaseReason: reason, scheduledFor: null }); await mirror(rid, p); } return { released: 0 }; }
    let n = 0, cents = 0;
    for (const h of pre.holds) {
      if (!["held", "requires_action"].includes(h.status)) continue;
      if (await cancelPi(c, h.acct, h.id, reason === "customer_cancel" ? "requested_by_customer" : "abandoned")) { if (h.status === "held") cents += h.amountCents; h.status = "released"; n++; }
    }
    const p = await setPre(rid, { holds: pre.holds, ...(["captured"].includes(pre.state) ? {} : { state, releasedCents: cents || pre.releasedCents || null }), releaseReason: reason,
      releaseAt: null, scheduledFor: null, nextRetryAt: null, deltaRetryAt: null, deltaFailure: null });
    const row = await x.getRow(rid);
    if (row) await clearFail(row.customerUserId, rid);
    await mirror(rid, p);
    if (n) await x.audit(rid, "hold_released", { reason, count: n, amount: cents / 100 }, now);
    return { released: n, cents };
  }

  /** Visit still has no valid hold at the cancel line: FREE cancel (no fee, no offense), mechanic told, slot freed. */
  async function autoCancel(c, pa, rid, now) {
    const row = await x.getRow(rid);
    const job = await getJob(row?.jobId);
    if (!row || row.status !== "booked" || !job || job.status !== "booked") return { skipped: "not_cancellable", status: job?.status || row?.status };
    const tl = [{ kind: "cancelled", at: iso(now), by: "system", reason: "payment_not_secured" }];
    try {
      await ddb.send(new UpdateCommand({ TableName: T.job, Key: { jobId: job.jobId },
        UpdateExpression: "SET #s = :c, cancelledBy = :who, cancelReason = :r, updatedAt = :now, timeline = list_append(if_not_exists(timeline, :e), :tl), paymentSecured = :f",
        ConditionExpression: "#s = :b AND startAt = :st", ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":c": "cancelled", ":who": "system", ":r": "payment_not_secured", ":now": iso(now), ":b": "booked", ":st": job.startAt, ":e": [], ":tl": tl, ":f": false } }));
    } catch (e) { if (ccf(e)) return { skipped: "job_changed" }; throw e; }
    await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId: rid },
      UpdateExpression: "SET #s = :c, cancelledBy = :who, cancelReason = :r, updatedAt = :now, #tl = list_append(if_not_exists(#tl, :e), :tl) REMOVE openOffer, offeredTo, offerExpiresAt",
      ExpressionAttributeNames: { "#s": "status", "#tl": "timeline" },
      ExpressionAttributeValues: { ":c": "cancelled", ":who": "system", ":r": "payment_not_secured", ":now": iso(now), ":e": [], ":tl": tl } }));
    if (x.onRequestEnded) await Promise.resolve(x.onRequestEnded(row, "cancelled", now)).catch((e) => log.warn("onRequestEnded", e.message)); // voucher back, reminders off
    const pre0 = await getPre(rid);
    await releaseHolds(c, rid, "not_secured", now);
    const label = x.serviceName(row);
    if (x.pushMechanic) await Promise.resolve(x.pushMechanic(job.mechanicUserId, "job_cancelled_payment", { text: { title: "Job cancelled",
      body: `${label[0].toUpperCase()}${label.slice(1)}. The customer's payment couldn't be secured, so it's off your schedule.`, data: { type: "job", jobId: job.jobId } } })).catch(() => {});
    const mp = await x.getProfile(job.mechanicUserId).catch(() => null);
    if (mp?.contactEmail) await x.sendEmail("mechanic_cancelled_no_hold", mp.contactEmail, { service: label, vehicle: row.draft?.vehicle, startAt: job.startAt }).catch(() => {});
    await tellCustomer(row, "cancelled_no_hold", "cancelled_no_payment", {});
    await x.audit(rid, "preauth_auto_cancel", { jobId: job.jobId, startAt: job.startAt, failure: pre0?.lastFailure || null, noFee: true, noOffense: true }, now);
    if (alertsCfg(c.value)?.onPreauthCancel) await alert(c, "preauth_cancel", { requestId: rid, jobId: job.jobId, startAt: job.startAt, hoursBefore: pa.cancelIfNoHoldHoursBefore,
      failureCode: pre0?.lastFailure?.code || null }, now);
    return { cancelled: true, jobId: job.jobId };
  }

  /** Holds about to lapse while the visit is still ahead: a fresh hold first, then cancel the old one. */
  async function reauth(c, pa, rid, now) {
    const ctx = await context(rid);
    if (ctx.skip) return { skipped: ctx.skip };
    const { row, job, acct } = ctx;
    let pre = await getPre(rid);
    const end = Date.parse(job.endAt || job.startAt);
    const due = (pre?.holds || []).filter((h) => needsReauth(h, now, pa, end));
    if (!due.length) return { skipped: "nothing_due" };
    const out = [];
    for (const h of due) {
      const n = h.kind === "primary" ? (pre.attempts || 0) + 1 : (pre.deltaAttempts || 0) + 1;
      const r = await createHold(c, pa, { row, acct, amountCents: h.amountCents, feeCents: h.feeCents || 0, kind: h.kind, n, jobId: job.jobId, now })
        .catch((e) => ({ status: "failed", failure: { code: e.code || "stripe_error", message: e.message } }));
      if (r.status === "held") {
        await cancelPi(c, h.acct, h.id, "abandoned");
        h.status = "released";
        pre.holds.push(r.hold);
        pre = await setPre(rid, { holds: pre.holds, [h.kind === "primary" ? "attempts" : "deltaAttempts"]: n });
        await x.audit(rid, "hold_reauthorized", { old: h.id, new: r.pi.id, amount: h.amountCents / 100 }, now);
        out.push({ old: h.id, new: r.pi.id });
      } else {
        // Old hold stays usable until it lapses; when it does, the visit has no hold and the cancel line applies.
        if (r.pi?.id) await cancelPi(c, acct, r.pi.id, "abandoned");
        if (now >= Date.parse(h.expiresAt)) {
          h.status = "released";
          if (h.kind === "primary") {
            const first = iso(now);
            pre = await setPre(rid, { holds: pre.holds, state: "failed", failureKind: r.status === "requires_action" ? "requires_action" : "auth_failed", lastFailure: r.failure,
              firstFailedAt: first, cancelAt: iso(cancelAtFor(Date.parse(job.startAt), now, pa)), nextRetryAt: iso(now + pa.retryEveryHours * H) });
            await markFail(row.customerUserId, rid, now);
          } else pre = await setPre(rid, { holds: pre.holds, deltaFailure: { kind: "auth_failed", ...(r.failure || {}) }, deltaRetryAt: iso(now + pa.retryEveryHours * H) });
          await tellCustomer(row, "hold_failed", "payment_card_problem", { total: h.amountCents / 100, reason: x.customerFailure(r.failure) });
        }
        await x.audit(rid, "hold_reauth_failed", { hold: h.id, failure: r.failure }, now);
        out.push({ old: h.id, failed: r.failure?.code });
      }
    }
    await mirror(rid, pre, job.jobId);
    return { reauthorized: out };
  }

  // ── entry points ───────────────────────────────────────────────────────
  /** After booking (the booking bill is on the row): hold now, or schedule it for hoursBefore the start. */
  async function onBooked(row, job, now) {
    const c = await x.on(); const pa = on(c);
    if (!pa || row.kind !== "service") return null;
    const r = await withLock(row.requestId, async () => {
      const pre = await getPre(row.requestId);
      // Re-booked with another mechanic (cancel + re-dispatch): the old account's holds go.
      if (pre?.holds?.some((h) => ["held", "requires_action"].includes(h.status) && (h.acct !== pre.acct || pre.jobId !== job.jobId))
        || (pre?.jobId && pre.jobId !== job.jobId && pre.holds?.some((h) => ["held", "requires_action"].includes(h.status)))) {
        await releaseHolds(c, row.requestId, "rebooked", now);
      }
      if (pre?.jobId && pre.jobId !== job.jobId) await setPre(row.requestId, { attempts: (pre.attempts || 0), firstFailedAt: null, cancelAt: null, nextRetryAt: null, failureKind: null, lastFailure: null });
      const t = holdTiming(Date.parse(job.startAt), now, pa);
      if (t.now) return placePrimary(c, pa, row.requestId, now, "booking");
      const fresh = await x.getRow(row.requestId);
      const p = await setPre(row.requestId, { state: "scheduled", scheduledFor: iso(t.at), jobId: job.jobId, startAt: job.startAt, expectedCents: fresh?.bill?.split?.chargeCents ?? null,
        holds: (await getPre(row.requestId))?.holds || [], releaseAt: null });
      await mirror(row.requestId, p, job.jobId);
      return { status: "scheduled", scheduledFor: p.scheduledFor };
    });
    if (r?.busy) await schedule(row.requestId, now); else await reschedule(c, row.requestId);
    return r;
  }

  /** The job moved (accepted reschedule): re-time a scheduled hold, release a hold the new time no longer needs. */
  async function onRescheduled(rid, now) {
    const c = await x.on(); const pa = on(c);
    if (!pa) return null;
    const r = await withLock(rid, async () => {
      const pre = await getPre(rid);
      const row = await x.getRow(rid); const job = await getJob(row?.jobId);
      if (!pre || !job || pre.state === "none" || pre.startAt === job.startAt) return { skipped: "unchanged" };
      const start = Date.parse(job.startAt);
      const t = holdTiming(start, now, pa);
      if (pre.state === "held" && !t.now) {
        await releaseHolds(c, rid, "rescheduled", now, { state: "scheduled" });
        const p = await setPre(rid, { state: "scheduled", scheduledFor: iso(t.at), startAt: job.startAt });
        await mirror(rid, p, job.jobId);
        return { status: "scheduled", scheduledFor: p.scheduledFor };
      }
      if (pre.state === "scheduled") {
        if (t.now) { await setPre(rid, { startAt: job.startAt }); return placePrimary(c, pa, rid, now, "rescheduled"); }
        const p = await setPre(rid, { scheduledFor: iso(t.at), startAt: job.startAt });
        await mirror(rid, p, job.jobId);
        return { status: "scheduled", scheduledFor: p.scheduledFor };
      }
      if (pre.state === "failed") {
        const p = await setPre(rid, { startAt: job.startAt, cancelAt: iso(cancelAtFor(start, Date.parse(pre.firstFailedAt || iso(now)), pa)) });
        await mirror(rid, p, job.jobId);
        return { status: "failed", cancelAt: p.cancelAt };
      }
      await setPre(rid, { startAt: job.startAt });
      return { status: pre.state };
    });
    if (!r?.busy) await reschedule(c, rid); else await schedule(rid, now);
    return r;
  }

  async function onChangeApproved(rid, now) {
    const c = await x.on(); const pa = on(c);
    if (!pa) return null;
    const r = await withLock(rid, () => placeDelta(c, pa, rid, now));
    if (r?.busy) await schedule(rid, now); else await reschedule(c, rid);
    return r;
  }

  /** dispatch onRequestEnded: no_match -> release now; cancelled -> keep for releaseGraceMinutes (late fee may capture it). */
  async function onRequestEnded(rid, status, now) {
    const c = await x.on(); const pa = on(c);
    if (!pa) return null;
    const pre = await getPre(rid);
    if (!pre || !["held", "failed", "scheduled"].includes(pre.state)) return null;
    if (status === "no_match" || pa.releaseGraceMinutes === 0) {
      const r = await withLock(rid, () => releaseHolds(c, rid, status, now));
      if (!r?.busy) { await reschedule(c, rid); return r; }
    }
    await setPre(rid, { releaseAt: iso(now + pa.releaseGraceMinutes * 60000) });
    await reschedule(c, rid);
    return { releaseAt: true };
  }

  /** Explicit release (customer free cancel, after a no-show's fee). */
  async function release(rid, reason, now) {
    const c = await x.on();
    if (!on(c)) return null;
    const r = await withLock(rid, () => releaseHolds(c, rid, reason, now));
    if (r?.busy) { await setPre(rid, { releaseAt: iso(now) }); await schedule(rid, now); return { deferred: true }; }
    await reschedule(c, rid);
    return r;
  }

  /** Customer fixed the card / tapped "Try again": retry the failed hold(s) now. */
  async function retryHold(rid, now) {
    const c = await x.on(); const pa = on(c);
    if (!pa) return { skipped: "preauth_off" };
    const r = await withLock(rid, async () => {
      const pre = await getPre(rid);
      if (pre?.state === "failed") return placePrimary(c, pa, rid, now, "card_update");
      if (pre?.deltaFailure) return placeDelta(c, pa, rid, now);
      const synced = pre ? await syncPending(c, pa, pre) : null;
      if (synced) await mirror(rid, synced);
      return { skipped: "nothing_to_retry", state: pre?.state || "none" };
    });
    if (!r?.busy) await reschedule(c, rid);
    return r?.busy ? { busy: true } : r;
  }

  /** Card added / default changed: retry every failed hold of this customer (sync=false only queues them). */
  async function onCardChanged(customerUserId, now, { sync = true } = {}) {
    const ids = await failedHoldsOf(customerUserId);
    const out = [];
    for (const rid of ids.slice(0, 5)) out.push(sync ? { requestId: rid, ...(await retryHold(rid, now)) } : (await schedule(rid, now), { requestId: rid, queued: true }));
    return out;
  }

  // ── capture ────────────────────────────────────────────────────────────
  /** Completion: capture the final amount from the held PIs. -> null (no holds) | {parts, remainderCents, remainderFeeCents, card} */
  async function captureForCompletion(c, row, bill, acctId, now) {
    const pa = on(c);
    if (!pa) return null;
    const r = await withLockWait(row.requestId, async () => {
      let pre = await getPre(row.requestId);
      if (!pre?.holds?.length) return null;
      pre = await syncPending(c, pa, pre) || pre;
      const held = pre.holds.filter((h) => h.status === "held" && h.acct === acctId);
      if (!held.length) return null;
      const plan = allocateCapture(bill.split.chargeCents, bill.split.applicationFeeCents, held);
      const parts = [];
      let remainderCents = plan.remainderCents, remainderFeeCents = plan.remainderFeeCents;
      for (const cap of plan.captures) {
        const h = pre.holds.find((y) => y.id === cap.id);
        try {
          const pi = await x.stripe(c).post(`/v1/payment_intents/${cap.id}/capture`, { amount_to_capture: cap.amountCents, application_fee_amount: cap.feeCents },
            { account: acctId, idempotencyKey: `carsido-cap-${env}-${cap.id}-service` });
          parts.push({ id: pi.id, cents: pi.amount_received ?? cap.amountCents, feeCents: pi.application_fee_amount ?? cap.feeCents, kind: h.kind });
          Object.assign(h, { status: "captured", capturedCents: pi.amount_received ?? cap.amountCents, purpose: "service" });
        } catch (e) {
          log.warn("hold capture", cap.id, e.code || e.message);
          Object.assign(h, { status: "failed", captureError: e.code || e.message });
          remainderCents += cap.amountCents; remainderFeeCents += cap.feeCents;
        }
      }
      for (const id of plan.cancels) { const h = pre.holds.find((y) => y.id === id); if (await cancelPi(c, acctId, id, "abandoned")) h.status = "released"; }
      // Holds that never authorized (failed / waiting for 3-D Secure) are cancelled: the rest is charged off-session.
      for (const h of pre.holds) if (["failed", "requires_action"].includes(h.status) && h.id && await cancelPi(c, h.acct, h.id, "abandoned")) h.status = "released";
      const capturedCents = parts.reduce((s, p) => s + p.cents, 0);
      pre = await setPre(row.requestId, { holds: pre.holds, state: capturedCents ? "captured" : pre.state, capturedCents, releaseAt: null, nextRetryAt: null, deltaRetryAt: null, deltaFailure: null });
      await clearFail(row.customerUserId, row.requestId);
      await mirror(row.requestId, pre);
      await x.audit(row.requestId, "holds_captured", { parts, remainderCents, plan: { cancels: plan.cancels } }, now);
      return { parts, remainderCents, remainderFeeCents: Math.min(remainderFeeCents, remainderCents), card: held.find((h) => h.kind === "primary")?.card || held[0].card || null };
    });
    if (r?.busy) throw Object.assign(new Error("hold work in progress"), { code: "payment_busy" });
    return r;
  }

  /** Late cancel / no-show: capture the fee from the hold (partial capture; Stripe releases the rest). */
  async function captureLateFee(c, rid, feeCents, appFeeCents, acctId, now) {
    if (!on(c)) return null;
    const r = await withLockWait(rid, async () => {
      const pre = await getPre(rid);
      const h = holdForLateFee(feeCents, pre?.holds, acctId);
      if (!h) return null;
      let pi;
      try {
        pi = await x.stripe(c).post(`/v1/payment_intents/${h.id}/capture`, { amount_to_capture: feeCents, application_fee_amount: Math.min(appFeeCents, feeCents) },
          { account: h.acct, idempotencyKey: `carsido-cap-${env}-${h.id}-latefee` });
      } catch (e) { log.warn("late fee capture", e.code || e.message); return null; }
      Object.assign(h, { status: "captured", capturedCents: pi.amount_received ?? feeCents, purpose: "late_fee" });
      for (const o of pre.holds) if (o !== h && ["held", "requires_action"].includes(o.status) && await cancelPi(c, o.acct, o.id, "abandoned")) o.status = "released";
      const p = await setPre(rid, { holds: pre.holds, state: "captured", capturedCents: h.capturedCents, releaseAt: null, nextRetryAt: null, cancelAt: null });
      await mirror(rid, p);
      await x.audit(rid, "late_fee_from_hold", { paymentIntentId: h.id, amount: feeCents / 100, held: h.amountCents / 100 }, now);
      return { status: "charged", pi, card: h.card || null, fromHold: true };
    });
    return r?.busy ? null : r;
  }

  // ── automatic retries of failed charges ────────────────────────────────
  /** After a failed off-session charge (service or late fee): schedule the next retry or go failed_final. */
  async function afterChargeFailure(c, rid, kind, failure, now) {
    const rc = retryOn(c);
    if (!rc) return { retry: false };
    const sk = kind === "service" ? "charge" : "latefee";
    const claim = await x.getP(`req#${rid}`, sk);
    const row = await x.getRow(rid);
    if (!claim || !row) return { retry: false };
    const first = claim.firstFailedAt || iso(now);
    const done = claim.autoAttempts || 0;
    const next = retryNextAt(Date.parse(first), done, rc.scheduleHours);
    const amount = kind === "service" ? (claim.amountCents ? claim.amountCents / 100 : row.payment?.amount) : row.payment?.lateFee?.amount;
    if (next) {
      await x.mergeP(`req#${rid}`, sk, { firstFailedAt: first, nextRetryAt: iso(next) });
      const retry = { attempt: done, nextAt: iso(next) };
      if (kind === "service") await x.setPayment(rid, (cur) => ({ ...cur, retry }));
      else await x.setPayment(rid, (cur) => ({ ...cur, lateFee: { ...(cur.lateFee || {}), retry } }));
      await tellCustomer(row, "payment_retry", "payment_failed", { total: amount, reason: x.customerFailure(failure), nextAt: iso(next), lateFee: kind === "late_fee" });
      await reschedule(c, rid);
      return { retry: true, nextAt: iso(next), attempt: done };
    }
    const firstFinal = !claim.finalAt;
    await x.mergeP(`req#${rid}`, sk, { firstFailedAt: first, nextRetryAt: null, finalAt: claim.finalAt || iso(now) });
    const retry = { attempt: done, nextAt: null };
    if (kind === "service") await x.setPayment(rid, (cur) => (cur.status === "charged" ? cur : { ...cur, status: "failed_final", retry }));
    else await x.setPayment(rid, (cur) => ({ ...cur, lateFee: { ...(cur.lateFee || {}), status: cur.lateFee?.status === "charged" ? "charged" : "failed_final", retry } }));
    await reschedule(c, rid);
    if (firstFinal) {
      // Standing is NOT penalized automatically: no offense is recorded for a failed payment (staff decide).
      await x.audit(rid, `${kind}_failed_final`, { attempts: done, failure, standingPenalized: false }, now);
      await tellCustomer(row, "payment_failed_final", "payment_failed", { total: amount, reason: x.customerFailure(failure), lateFee: kind === "late_fee" });
      if (alertsCfg(c.value)?.onFailedFinal) await alert(c, "failed_final", { requestId: rid, kind, amount, attempts: done, failureCode: failure?.code || null }, now);
    }
    return { retry: false, final: true };
  }

  /** One automatic retry, if due. The claim's nextRetryAt is the single-flight guard. */
  async function autoRetry(c, rid, kind, now) {
    const sk = kind === "service" ? "charge" : "latefee";
    const claim = await x.getP(`req#${rid}`, sk);
    if (!claim || claim.status !== "failed_retryable" || !claim.nextRetryAt || Date.parse(claim.nextRetryAt) > now) return null;
    try {
      await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: `req#${rid}`, sk }, UpdateExpression: "SET autoAttempts = :n, nextRetryAt = :none, lastAutoRetryAt = :now",
        ConditionExpression: "nextRetryAt = :was", ExpressionAttributeValues: { ":n": (claim.autoAttempts || 0) + 1, ":none": null, ":was": claim.nextRetryAt, ":now": iso(now) } }));
    } catch (e) { if (ccf(e)) return null; throw e; }
    await x.audit(rid, `${kind}_auto_retry`, { attempt: (claim.autoAttempts || 0) + 1 }, now);
    const r = kind === "service" ? await x.retryChargeCore(c, rid, now) : await x.chargeLateFee(rid, claim.reason || "late_cancel", now, { auto: true });
    return { kind, attempt: (claim.autoAttempts || 0) + 1, status: r?.status || r?.payment?.status || null };
  }

  // ── sweep ──────────────────────────────────────────────────────────────
  async function processRow(c, rid, now) {
    const pa = on(c);
    const acted = [];
    if (pa) {
      const r = await withLock(rid, async () => {
        let pre = await getPre(rid);
        if (!pre || pre.state === "none") return;
        const row = await x.getRow(rid);
        const job = await getJob(row?.jobId);
        const ended = !row || ["cancelled", "no_match", "declined", "expired"].includes(row.status) || !job || job.status === "cancelled";
        if (ended && ["held", "failed", "scheduled"].includes(pre.state)) {
          if (pre.releaseAt && Date.parse(pre.releaseAt) > now) return;
          acted.push({ release: await releaseHolds(c, rid, row?.status || "ended", now) });
          return;
        }
        if (pre.releaseAt && !ended) pre = await setPre(rid, { releaseAt: null });
        if (job?.status === "completed") return; // capture runs on completion
        if (pre.acct && pre.state === "held" && job) {
          const prof = await x.getProfile(job.mechanicUserId);
          if (prof?.stripeConnect?.accountId !== pre.acct) { acted.push({ release: await releaseHolds(c, rid, "mechanic_changed", now, { state: "scheduled" }) }); pre = await setPre(rid, { state: "scheduled", scheduledFor: iso(now) }); }
        }
        if (pre.state === "scheduled" && Date.parse(pre.scheduledFor) <= now) acted.push({ place: await placePrimary(c, pa, rid, now, "scheduled") });
        else if (pre.state === "failed") {
          if (pre.cancelAt && Date.parse(pre.cancelAt) <= now) acted.push({ autoCancel: await autoCancel(c, pa, rid, now) });
          else if (pre.nextRetryAt && Date.parse(pre.nextRetryAt) <= now) acted.push({ retryHold: await placePrimary(c, pa, rid, now, "retry") });
        } else if (pre.state === "held") {
          if (pre.deltaFailure && pre.deltaRetryAt && Date.parse(pre.deltaRetryAt) <= now) acted.push({ retryDelta: await placeDelta(c, pa, rid, now) });
          const r2 = await reauth(c, pa, rid, now);
          if (!r2.skipped) acted.push({ reauth: r2 });
        }
      });
      if (r?.busy) return { requestId: rid, busy: true };
    }
    if (retryOn(c)) {
      for (const kind of ["service", "late_fee"]) {
        const r = await autoRetry(c, rid, kind, now).catch((e) => ({ kind, error: e.message }));
        if (r) acted.push({ autoRetry: r });
      }
    }
    await reschedule(c, rid);
    return { requestId: rid, acted };
  }

  /** Every minute (sweep-offers) or direct with an injected clock + requestIds (tests). */
  async function sweep(now, { only } = {}) {
    const c = await x.on();
    if (!c || (!on(c) && !retryOn(c))) return { paymentsSwept: 0 };
    const ids = only || [...new Set(((await ddb.send(new QueryCommand({ TableName: T.payment, KeyConditionExpression: "pk = :p AND sk <= :s",
      ExpressionAttributeValues: { ":p": "due", ":s": `${iso(now)}~` }, Limit: 50 }))).Items || []).map((i) => i.requestId))];
    const out = [];
    for (const rid of ids) {
      try { out.push(await processRow(c, rid, now)); } catch (e) { log.warn(JSON.stringify({ paymentsSweep: "row_failed", requestId: rid, error: e.message })); out.push({ requestId: rid, error: e.message }); }
    }
    return { paymentsSwept: out.length, paymentResults: out };
  }

  // ── webhook (kind "hold") ──────────────────────────────────────────────
  async function onWebhook(c, evt, obj, now) {
    const rid = obj.metadata?.carsidoRequestId;
    if (!rid) return "no_request";
    const pa = on(c) || { assumedHoldDays: 7, reauthBeforeExpiryHours: 24, retryEveryHours: 6, cancelIfNoHoldHoursBefore: 12, minFixMinutes: 60 };
    const r = await withLock(rid, async () => {
      const pre = await getPre(rid);
      const h = pre?.holds?.find((y) => y.id === obj.id);
      if (!h) return "unknown_hold";
      if (evt.type === "payment_intent.amount_capturable_updated") {
        if (h.status === "held" || !(obj.amount_capturable > 0)) return "already_held";
        const pi = await x.stripe(c).get(`/v1/payment_intents/${obj.id}`, { expand: ["latest_charge"] }, { account: h.acct }).catch(() => obj);
        Object.assign(h, { status: "held", actionUrl: null, expiresAt: iso(holdExpiry(pi, (pi.created || Date.now() / 1000) * 1000, pa)) });
        const fields = { holds: pre.holds };
        if (h.kind === "primary" && pre.state === "failed") Object.assign(fields, { state: "held", heldAt: iso(now), failureKind: null, lastFailure: null, cancelAt: null, nextRetryAt: null, firstFailedAt: null });
        if (h.kind === "delta") Object.assign(fields, { deltaFailure: null, deltaRetryAt: null });
        const p = await setPre(rid, fields);
        const row = await x.getRow(rid);
        if (row) await clearFail(row.customerUserId, rid);
        await mirror(rid, p);
        await x.audit(rid, "hold_confirmed", { paymentIntentId: obj.id }, now);
        return "held";
      }
      if (evt.type === "payment_intent.canceled") {
        if (h.status !== "held") return "already_released";
        h.status = "released";
        const fields = { holds: pre.holds };
        if (h.kind === "primary" && pre.state === "held") {
          // Cancelled outside our flow (expired / mechanic dashboard): the visit has no hold now; re-place it at once.
          const row = await x.getRow(rid); const job = await getJob(row?.jobId);
          if (job && LIVE_JOB.includes(job.status) && job.status !== "in_progress") {
            Object.assign(fields, { state: "failed", failureKind: "auth_failed", lastFailure: { code: "hold_expired" }, firstFailedAt: iso(now),
              cancelAt: iso(cancelAtFor(Date.parse(job.startAt), now, pa)), nextRetryAt: iso(now) });
          }
        }
        const p = await setPre(rid, fields);
        await mirror(rid, p);
        await x.audit(rid, "hold_cancelled_external", { paymentIntentId: obj.id, reason: obj.cancellation_reason || null }, now);
        return "released";
      }
      if (evt.type === "payment_intent.succeeded") {
        if (h.status !== "captured") { Object.assign(h, { status: "captured", capturedCents: obj.amount_received }); await setPre(rid, { holds: pre.holds }); }
        if (h.purpose === "late_fee") await x.finalizeSucceeded(rid, "late_fee", obj, now);
        return "captured";
      }
      if (evt.type === "payment_intent.payment_failed") {
        const code = obj.last_payment_error?.decline_code || obj.last_payment_error?.code || "card_error";
        if (h.status === "requires_action" && code === "authentication_required") return "awaiting_action";
        if (h.status === "held" || h.status === "captured") return "stale_event";
        return "hold_failed_recorded";
      }
      return "ignored";
    });
    if (r?.busy) throw Object.assign(new Error("hold busy; retry"), { code: "payment_busy" });
    await reschedule(c, rid);
    return `hold_${r}`;
  }

  /** What the browser needs to confirm a hold that needs 3-D Secure. */
  async function holdAction(c, customerUserId, rid) {
    const row = await x.getRow(rid);
    if (!row || row.customerUserId !== customerUserId) return { http: 404, error: "not_found" };
    let pre = await getPre(rid);
    const pa = on(c) || { assumedHoldDays: 7 };
    const h = (pre?.holds || []).find((y) => y.status === "requires_action");
    if (!h) return { http: 409, error: "no_action_needed", status: row.payment?.status || "none" };
    const pi = await x.stripe(c).get(`/v1/payment_intents/${h.id}`, {}, { account: h.acct });
    if (pi.status === "requires_capture") {
      const r = await withLock(rid, async () => { pre = await syncPending(c, pa, await getPre(rid)); await mirror(rid, pre); return pre; });
      if (!r?.busy) await reschedule(c, rid);
      return { http: 200, status: "authorized" };
    }
    return { http: 200, status: "requires_action", clientSecret: pi.client_secret, stripeAccount: h.acct, publishableKey: c.value.publishableKey || null,
      paymentMethodId: h.clonedPm || null, actionUrl: h.actionUrl || pi.next_action?.redirect_to_url?.url || null };
  }

  // ── absorption budget alerts ───────────────────────────────────────────
  async function checkBudget(month, now, { injectAbsorbedUsd } = {}) {
    const c = await x.cfg();
    const ac = alertsCfg(c?.value);
    if (!ac) return { skipped: "alerts_not_configured" };
    const { customerFees } = await x.loadAll(["customerFees"]);
    const budgetUsd = Number(customerFees.value?.absorb?.monthlyBudgetUsd || 0);
    if (injectAbsorbedUsd != null) {
      await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: "budget", sk: month }, UpdateExpression: "SET absorbedUsd = :a", ExpressionAttributeValues: { ":a": Number(injectAbsorbedUsd) } }));
    }
    const row = (await x.getP("budget", month)) || {};
    const absorbedUsd = Number(row.absorbedUsd || 0);
    const alerted = [];
    for (const t of budgetCrossings(absorbedUsd, budgetUsd, ac.budgetThresholdsPct, row)) {
      try {
        await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: "budget", sk: month }, UpdateExpression: "SET #a = :n",
          ConditionExpression: "attribute_not_exists(#a)", ExpressionAttributeNames: { "#a": `alert${t}` }, ExpressionAttributeValues: { ":n": iso(now) } }));
      } catch (e) { if (ccf(e)) continue; throw e; }
      await alert(c, "budget", { month, pct: t, absorbedUsd, budgetUsd, stopAbsorbing: ac.stopAbsorbingAtBudget }, now);
      alerted.push(t);
    }
    return { month, absorbedUsd, budgetUsd, pct: budgetUsd ? Math.round(absorbedUsd / budgetUsd * 1000) / 10 : null, alerted };
  }

  return {
    on, retryOn, getPre, onBooked, onRescheduled, onChangeApproved, onRequestEnded, release, retryHold, onCardChanged, captureForCompletion, captureLateFee,
    afterChargeFailure, sweep, processRow, onWebhook, holdAction, checkBudget, schedule, failedHoldsOf,
  };
}
