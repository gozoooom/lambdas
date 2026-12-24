/**
 * Card pre-authorization (holds), automatic retry of failed charges and ops alerts: PURE rules
 * (Round 5, Dec 24 2026, DEV, Stripe TEST). No SDK, no network: unit-tested in test.payments.mjs.
 * I/O lives in paymentsHolds.mjs; config is the `payments` key (preauth / retry / alerts sub-objects).
 *
 * HOLD = a PaymentIntent with capture_method=manual ON the mechanic's connected account (direct charge,
 * mechanic = merchant of record), for the bill total (quote / instant price incl. tax + fees - voucher).
 *   timing      at booking when the visit starts within preauth.atBookingIfWithinDays (5), else at
 *               preauth.hoursBefore (48) before the start (the every-minute sweep places it)
 *   failure     customer told at once (email + web push + payment.status auth_failed | requires_action);
 *               the sweep retries every preauth.retryEveryHours and right after a card update;
 *               still no hold at preauth.cancelIfNoHoldHoursBefore (12) before the start -> FREE cancel
 *               (no offense, no fee), mechanic told, slot released, staff alerted
 *   expiry      card holds last ~7 days (Stripe: latest_charge.payment_method_details.card.capture_before);
 *               re-authorized preauth.reauthBeforeExpiryHours before that when the visit is still ahead
 *   capture     at completion, final amount <= what is held (primary first, then extra-work holds);
 *               anything above the holds is charged off-session (and retried on failure)
 *   extra work  approve-change places a SECOND manual-capture PI for the delta
 *   late fee    late cancel / no-show capture the fee from the hold (partial capture; Stripe releases the rest)
 */
const H = 3600000, MIN = 60000, D = 86400000;
export const iso = (t) => new Date(t).toISOString();

export const PREAUTH_DEFAULT = {
  enabled: false,                // seeded OFF; dev turns it on
  atBookingIfWithinDays: 5,
  hoursBefore: 48,
  cancelIfNoHoldHoursBefore: 12,
  retryEveryHours: 6,            // sweep retries a failed hold this often (and right after a card update)
  minFixMinutes: 60,             // a booking made inside the 12 h line still gets this long to fix the card
  reauthBeforeExpiryHours: 24,
  assumedHoldDays: 7,            // only when Stripe gives no capture_before
  releaseGraceMinutes: 10,       // a cancelled request keeps its hold this long so a late fee can be captured from it
  notifyEveryHours: 24,          // repeat "fix your card" at most this often
};
export const RETRY_DEFAULT = { enabled: false, scheduleHours: [1, 24, 72] };
export const ALERTS_DEFAULT = {
  email: "support@carsido.com",
  slackChannelId: null,          // #service-ops channel id once it exists and the bot is invited; null = email only
  slackSecretId: "zoooom/slack/support-bot",
  budgetThresholdsPct: [80, 100],
  stopAbsorbingAtBudget: true,   // at 100% of customerFees.absorb.monthlyBudgetUsd bills show normal fees
  onFailedFinal: true,
  onPreauthCancel: true,
};

const num = (x, lo, hi) => typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi;
export function validateHoldConfig(v) {
  const e = [];
  const need = (ok, msg) => { if (!ok) e.push(msg); };
  const p = v.preauth, r = v.retry, a = v.alerts;
  need(p && typeof p === "object", "preauth {...}");
  if (p) {
    need(typeof p.enabled === "boolean", "preauth.enabled true/false");
    need(num(p.atBookingIfWithinDays, 0, 6), "preauth.atBookingIfWithinDays 0-6 (card holds last ~7 days)");
    need(num(p.hoursBefore, 1, 144), "preauth.hoursBefore 1-144");
    need(num(p.cancelIfNoHoldHoursBefore, 0, 72), "preauth.cancelIfNoHoldHoursBefore 0-72");
    need(num(p.cancelIfNoHoldHoursBefore, 0, 72) && num(p.hoursBefore, 1, 144) && p.cancelIfNoHoldHoursBefore < p.hoursBefore, "preauth.cancelIfNoHoldHoursBefore < hoursBefore");
    need(num(p.retryEveryHours, 0.25, 48), "preauth.retryEveryHours 0.25-48");
    need(num(p.minFixMinutes, 0, 720), "preauth.minFixMinutes 0-720");
    need(num(p.reauthBeforeExpiryHours, 1, 72), "preauth.reauthBeforeExpiryHours 1-72");
    need(num(p.assumedHoldDays, 1, 7), "preauth.assumedHoldDays 1-7");
    need(num(p.releaseGraceMinutes, 0, 120), "preauth.releaseGraceMinutes 0-120");
    need(num(p.notifyEveryHours, 1, 168), "preauth.notifyEveryHours 1-168");
  }
  need(r && typeof r === "object", "retry {...}");
  if (r) {
    need(typeof r.enabled === "boolean", "retry.enabled true/false");
    need(Array.isArray(r.scheduleHours) && r.scheduleHours.length >= 1 && r.scheduleHours.length <= 10 && r.scheduleHours.every((h) => num(h, 0.1, 720))
      && r.scheduleHours.every((h, i, s) => i === 0 || h > s[i - 1]), "retry.scheduleHours: 1-10 increasing hours after the first failure");
  }
  need(a && typeof a === "object", "alerts {...}");
  if (a) {
    need(a.email === null || (typeof a.email === "string" && /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(a.email)), "alerts.email: address | null");
    need(a.slackChannelId === null || (typeof a.slackChannelId === "string" && /^[CG][A-Z0-9]{6,}$/.test(a.slackChannelId)), "alerts.slackChannelId: Slack channel id (C...) | null");
    need(typeof a.slackSecretId === "string" && /^[\w/+=.@-]{3,200}$/.test(a.slackSecretId), "alerts.slackSecretId: Secrets Manager name");
    need(Array.isArray(a.budgetThresholdsPct) && a.budgetThresholdsPct.length <= 5 && a.budgetThresholdsPct.every((x) => Number.isInteger(x) && x >= 1 && x <= 100),
      "alerts.budgetThresholdsPct: integers 1-100");
    for (const k of ["stopAbsorbingAtBudget", "onFailedFinal", "onPreauthCancel"]) need(typeof a[k] === "boolean", `alerts.${k} true/false`);
  }
  return e;
}

/** Config sub-objects, or null when the key is missing (an older payments version = feature off). */
export const preauthCfg = (pv) => (pv?.preauth?.enabled ? pv.preauth : null);
export const retryCfg = (pv) => (pv?.retry?.enabled ? pv.retry : null);
export const alertsCfg = (pv) => pv?.alerts || null;

/** When to place the hold for a visit starting at startMs: {now:true} or {now:false, at}. */
export function holdTiming(startMs, now, pa) {
  if (!Number.isFinite(startMs)) return { now: true };
  if (startMs - now <= pa.atBookingIfWithinDays * D) return { now: true };
  const at = startMs - pa.hoursBefore * H;
  return at <= now ? { now: true } : { now: false, at };
}

/** No valid hold by this time -> free cancel. A late booking still gets minFixMinutes, never past the start. */
export function cancelAtFor(startMs, firstFailedAt, pa) {
  return Math.min(Math.max(startMs - pa.cancelIfNoHoldHoursBefore * H, firstFailedAt + pa.minFixMinutes * MIN), startMs);
}

/** When the hold of a PaymentIntent lapses (ms). Stripe's capture_before, else created + assumedHoldDays. */
export function holdExpiry(pi, createdMs, pa) {
  const cb = pi?.latest_charge?.payment_method_details?.card?.capture_before;
  return Number.isFinite(cb) ? cb * 1000 : createdMs + pa.assumedHoldDays * D;
}

/** Re-authorize this hold now? Only while the visit is still ahead and the hold would lapse before it is done. */
export function needsReauth(hold, now, pa, visitEndMs) {
  if (hold?.status !== "held" || !hold.expiresAt) return false;
  const exp = Date.parse(hold.expiresAt);
  if (Number.isFinite(visitEndMs) && exp > visitEndMs + 24 * H) return false; // outlives the visit + a day: fine
  return now >= exp - pa.reauthBeforeExpiryHours * H;
}
export const reauthAt = (hold, pa) => (hold?.expiresAt ? Date.parse(hold.expiresAt) - pa.reauthBeforeExpiryHours * H : null);

/**
 * Split the final charge over the held PaymentIntents (primary first, then extra-work holds).
 * Each capture <= its hold. The application fee rides the first captures (<= each captured amount).
 * -> {captures:[{id, amountCents, feeCents}], cancels:[id], remainderCents, remainderFeeCents}
 */
export function allocateCapture(finalCents, feeCents, holds) {
  const order = [...holds].sort((a, b) => (a.kind === "primary" ? -1 : b.kind === "primary" ? 1 : (a.createdAt < b.createdAt ? -1 : 1)));
  let left = Math.max(0, Math.round(finalCents)), feeLeft = Math.min(Math.max(0, Math.round(feeCents || 0)), left);
  const captures = [], cancels = [];
  for (const h of order) {
    const take = Math.min(h.amountCents, left);
    if (take <= 0) { cancels.push(h.id); continue; }
    const fee = Math.min(feeLeft, take);
    captures.push({ id: h.id, amountCents: take, feeCents: fee });
    left -= take; feeLeft -= fee;
  }
  return { captures, cancels, remainderCents: left, remainderFeeCents: Math.min(feeLeft, left) };
}

/** The hold a late fee can be captured from (enough capturable left), or null. */
export function holdForLateFee(feeCents, holds, acctId) {
  return [...(holds || [])].filter((h) => h.status === "held" && (!acctId || h.acct === acctId) && h.amountCents >= feeCents)
    .sort((a, b) => (a.kind === "primary" ? -1 : 1))[0] || null;
}

/** Next automatic retry (ms) after `done` automatic attempts, or null = that was the last (failed_final). */
export function retryNextAt(firstFailedAtMs, done, scheduleHours) {
  if (!Array.isArray(scheduleHours) || done >= scheduleHours.length) return null;
  return firstFailedAtMs + scheduleHours[done] * H;
}

/** Budget thresholds newly crossed (each alerts once per month). */
export function budgetCrossings(absorbedUsd, budgetUsd, thresholds, alerted = {}) {
  if (!(budgetUsd > 0)) return [];
  const pct = (Number(absorbedUsd) || 0) / budgetUsd * 100;
  return [...(thresholds || [])].sort((a, b) => a - b).filter((t) => pct >= t && !alerted[`alert${t}`]);
}

/** The customer view `payment.hold` from the preauth item. */
export function holdView(pre) {
  if (!pre || !pre.state || pre.state === "none") return { status: "none", amount: null };
  const held = (pre.holds || []).filter((h) => h.status === "held");
  const sum = (xs) => Math.round(xs.reduce((s, h) => s + (h.amountCents || 0), 0)) / 100;
  const cents = (c) => (c == null ? null : Math.round(c) / 100);
  switch (pre.state) {
    case "scheduled": return { status: "scheduled", amount: cents(pre.expectedCents), scheduledFor: pre.scheduledFor };
    case "held": {
      const exp = held.map((h) => h.expiresAt).filter(Boolean).sort()[0] || null;
      return { status: "held", amount: sum(held), ...(exp ? { expiresAt: exp } : {}), heldAt: pre.heldAt || null };
    }
    case "failed": return { status: "failed", amount: cents(pre.expectedCents), ...(pre.cancelAt ? { cancelAt: pre.cancelAt } : {}) };
    case "captured": return { status: "captured", amount: cents(pre.capturedCents) };
    case "released": return { status: "released", amount: cents(pre.releasedCents ?? pre.expectedCents), reason: pre.releaseReason || null };
    default: return { status: "none", amount: null };
  }
}

/** Mechanic job flag: the money for the visit is held (or already captured). */
export const paymentSecured = (pre) => !!pre && ["held", "captured"].includes(pre.state);

/** Next time the sweep must look at this request (ms) or null. */
export function nextDue(pre, charge, lateFee, pa) {
  const t = [];
  if (pre?.state === "scheduled" && pre.scheduledFor) t.push(Date.parse(pre.scheduledFor));
  if (pre?.state === "failed") { if (pre.nextRetryAt) t.push(Date.parse(pre.nextRetryAt)); if (pre.cancelAt) t.push(Date.parse(pre.cancelAt)); }
  if (pre?.releaseAt) t.push(Date.parse(pre.releaseAt));
  if (pre?.deltaRetryAt) t.push(Date.parse(pre.deltaRetryAt));
  if (pa && pre?.state === "held") for (const h of pre.holds || []) { const r = reauthAt(h, pa); if (h.status === "held" && r) t.push(r); }
  if (charge?.nextRetryAt && charge.status === "failed_retryable") t.push(Date.parse(charge.nextRetryAt));
  if (lateFee?.nextRetryAt && lateFee.status === "failed_retryable") t.push(Date.parse(lateFee.nextRetryAt));
  const ok = t.filter(Number.isFinite);
  return ok.length ? Math.min(...ok) : null;
}
