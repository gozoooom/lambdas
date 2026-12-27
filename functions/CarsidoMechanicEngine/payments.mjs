/**
 * Payments rules for customer service requests (Dec 24 2026, DEV, Stripe TEST mode).
 * PURE: no SDK, no network, so every number here is unit-tested (test.payments.mjs).
 * The I/O half is paymentsStore.mjs; the Stripe REST calls are stripeClient.mjs.
 *
 * MONEY MODEL (Stripe Connect DIRECT charges, user decision 1):
 *   The customer is charged BY THE MECHANIC'S BUSINESS: the PaymentIntent lives on the mechanic's
 *   connected account (Stripe-Account header). Carsido's share rides `application_fee_amount`.
 *   The connected account is created with controller {fees.payer: "account", losses.payments:
 *   "stripe", requirement_collection: "stripe", stripe_dashboard: "express"}: the mechanic is the
 *   merchant of record, pays Stripe's processing fee, and owns refunds/disputes; Stripe (not
 *   Carsido) carries negative-balance risk. That is the configuration Stripe pairs with direct charges.
 *
 * THE BILL (every amount in integer CENTS inside, dollars in the view):
 *   S  service lines (labor | parts | trip | fee) = accepted quote/estimate + approved changes
 *   B  booking fee (customerFees.bookingFeeUsd)          -> coveredByCarsido inside the absorb window
 *   T  tax (Stripe Tax on S + B-if-charged)              -> covered only if customerFees.absorb.tax
 *   V  voucher (Carsido-funded, e.g. $25)
 *   C  card fee = round((S + B' + T' - V) x cardFeePct% + cardFeeFixed)  -> covered inside the window
 *   total charged to the card = S + B' + T' - V + C'      (' = only when NOT covered by Carsido)
 *
 *   Carsido collects  = B' (if applicationFee.keepBookingFee) + mechanic plan perJobFeeUsd
 *   Carsido covers    = C (if covered) + T (if covered) + V
 *   application_fee   = max(0, collects - covers), capped at the charge
 *   top-up transfer   = max(0, covers - collects)   platform -> connected account, same request
 *   => the mechanic always nets S + T + C - perJobFee (minus Stripe's own processing fee), whatever
 *      Carsido absorbs or the voucher pays: the voucher and absorbed lines are paid out by REDUCING
 *      Carsido's application fee first, and only the remainder moves as a Transfer (never a negative fee).
 *   Tax is computed on the full price before the voucher: the voucher is a third-party (Carsido)
 *   payment toward the price, not a seller discount, and the mechanic is made whole for it.
 *   The card fee is not taxed (it is computed after tax).
 */

import { PREAUTH_DEFAULT, RETRY_DEFAULT, ALERTS_DEFAULT, validateHoldConfig } from "./preauth.mjs";
import { localParts, zonedToUtc } from "./tz.mjs";

export const PAYMENTS_DEFAULT = {
  provider: "stripe",
  mode: "test",                 // "test" requires an sk_test_ key; a live key is refused (and vice versa)
  enabled: false,               // seeded OFF everywhere; dev turns it on with config-put
  currency: "usd",
  chargeOnComplete: true,       // charge the saved card when the mechanic marks the job completed
  requireCardToSubmit: false,   // submit / accept-quote need a saved card (card_required)
  requireConnectToAccept: false,// accept-offer / send-quote need Connect chargesEnabled (payments_not_set_up)
  applicationFee: { keepBookingFee: true, keepPerJobFee: true, lateFeePct: 0 },
  connect: {
    country: "US",
    // Account Links only take https URLs (Stripe refuses custom schemes); the app passes a page on one of these.
    // The mechanic app passes the engine's own bounce page (GET /MechanicConnectReturn?r=return|refresh), which
    // 302s into the app scheme (carsidomechanic-<env>://stripe-connect/<r>), or a mechanic web page.
    returnUrlHosts: ["h7g4lqgvof.execute-api.us-west-2.amazonaws.com", "dev.d3dfqtkbs78aev.amplifyapp.com", "mechanic.zoooom.me",
      "carsido.com", "www.carsido.com", "dev.carsido.com", "localhost"],
  },
  tax: {
    enabled: true,
    // Stripe tax codes per bill line kind. CPA to confirm before live.
    codes: { labor: "txcd_20080003", trip: "txcd_20080003", fee: "txcd_20080003", parts: "txcd_99999999", booking_fee: "txcd_00000000" },
    autoRegisterTestMode: true, // TEST MODE ONLY: register the mechanic's state on their account so tax computes
  },
  receipts: { email: true },
  publishableKey: null,         // pk_test_... per env (public); returned with setup-intent
  // Round 5 (preauth.mjs): card holds, automatic retries of failed charges, ops alerts.
  preauth: PREAUTH_DEFAULT,
  retry: RETRY_DEFAULT,
  alerts: ALERTS_DEFAULT,
};

const TXCD = /^txcd_\d{8}$/;
const HOST = /^[a-z0-9.-]{1,253}$/;
export function validatePayments(v) {
  const e = [];
  const need = (ok, msg) => { if (!ok) e.push(msg); };
  need(v.provider === "stripe", 'provider: "stripe"');
  need(["test", "live"].includes(v.mode), 'mode: "test" | "live"');
  for (const k of ["enabled", "chargeOnComplete", "requireCardToSubmit", "requireConnectToAccept"]) need(typeof v[k] === "boolean", `${k} true/false`);
  need(v.currency === "usd", 'currency: "usd" (US only today)');
  const af = v.applicationFee || {};
  need(typeof af.keepBookingFee === "boolean" && typeof af.keepPerJobFee === "boolean", "applicationFee.keepBookingFee / keepPerJobFee true/false");
  need(typeof af.lateFeePct === "number" && af.lateFeePct >= 0 && af.lateFeePct <= 100, "applicationFee.lateFeePct 0-100");
  need(v.connect?.country === "US", 'connect.country: "US"');
  need(Array.isArray(v.connect?.returnUrlHosts) && v.connect.returnUrlHosts.length > 0 && v.connect.returnUrlHosts.every((h) => typeof h === "string" && HOST.test(h)),
    "connect.returnUrlHosts: hostnames");
  need(typeof v.tax?.enabled === "boolean", "tax.enabled true/false");
  for (const k of ["labor", "trip", "fee", "parts", "booking_fee"]) need(TXCD.test(v.tax?.codes?.[k] || ""), `tax.codes.${k}: txcd_########`);
  need(typeof v.tax?.autoRegisterTestMode === "boolean", "tax.autoRegisterTestMode true/false");
  need(typeof v.receipts?.email === "boolean", "receipts.email true/false");
  if (v.publishableKey !== null && v.publishableKey !== undefined) {
    need(typeof v.publishableKey === "string" && /^pk_(test|live)_[A-Za-z0-9]{10,}$/.test(v.publishableKey), "publishableKey: pk_test_... | pk_live_... | null");
    need(!v.publishableKey?.startsWith?.("pk_") || v.publishableKey.startsWith(`pk_${v.mode}_`), "publishableKey must match mode");
  }
  e.push(...validateHoldConfig(v));
  return e;
}

/** A secret key may only be used if it matches the configured mode. Dev is always test. */
export function keyAllowed(key, mode, env) {
  if (typeof key !== "string") return false;
  if (env === "dev" && !key.startsWith("sk_test_")) return false;
  return key.startsWith(mode === "live" ? "sk_live_" : "sk_test_");
}

export const toCents = (usd) => Math.round(Number(usd || 0) * 100);
export const toUsd = (c) => Math.round(c) / 100;
const ms = (s) => Date.parse(s);
const SERVICE_KINDS = new Set(["labor", "parts", "trip", "fee", "credit"]); // credit = B's diagnostic fee credit (negative)

/** Service lines only (the voucher, tax and fee lines are rebuilt here). */
export function serviceLinesOf(lines) {
  return (lines || []).filter((l) => SERVICE_KINDS.has(l.kind) && Number.isFinite(Number(l.amount)))
    .map((l) => ({ label: String(l.label || l.kind).slice(0, 120), kind: l.kind, amount: Number(l.amount), ...(l.serviceType ? { serviceType: l.serviceType } : {}) }));
}

/** The absorb window + budget state for this bill. */
export function absorbState(feesValue, now, absorbedThisMonthUsd = 0) {
  const a = feesValue?.absorb || {};
  const inWindow = !!a.enabled && now >= ms(a.startsAt) && now < ms(a.endsAt);
  const perJob = a.perJobCapUsd == null ? Infinity : toCents(a.perJobCapUsd);
  const monthLeft = a.monthlyBudgetUsd == null ? Infinity : Math.max(0, toCents(a.monthlyBudgetUsd) - toCents(absorbedThisMonthUsd));
  return { inWindow, a, budget: inWindow ? Math.min(perJob, monthLeft) : 0 };
}

/** Is the booking fee charged to the customer? (Decided before tax, because it is taxed if charged.) */
export function bookingFeePlan(feesValue, now, absorbedThisMonthUsd = 0) {
  const B = toCents(feesValue?.bookingFeeUsd || 0);
  const st = absorbState(feesValue, now, absorbedThisMonthUsd);
  const covered = B > 0 && st.inWindow && !!st.a.bookingFee && B <= st.budget;
  return { B, covered, st };
}

/** Stripe Tax line_items for the bill (cents). Booking fee only when the customer pays it. */
export function taxLineItems(serviceLines, feesValue, now, absorbedThisMonthUsd, codes) {
  const svc = serviceLinesOf(serviceLines);
  const items = svc.filter((l) => toCents(l.amount) > 0).map((l, i) => ({
    amount: toCents(l.amount), reference: `${l.kind}-${i}`, tax_code: codes[l.kind] || codes.labor, kind: l.kind,
  }));
  // Negative lines (diagnostic fee credit) reduce labor first, then trip/fee, then parts: tax on what is actually paid.
  let credit = svc.filter((l) => toCents(l.amount) < 0).reduce((s, l) => s - toCents(l.amount), 0);
  for (const k of ["labor", "trip", "fee", "parts"]) for (const it of items) if (credit > 0 && it.kind === k) { const d = Math.min(it.amount, credit); it.amount -= d; credit -= d; }
  for (let i = items.length - 1; i >= 0; i--) { delete items[i].kind; if (items[i].amount <= 0) items.splice(i, 1); }
  const bp = bookingFeePlan(feesValue, now, absorbedThisMonthUsd);
  if (bp.B > 0 && !bp.covered) items.push({ amount: bp.B, reference: "booking_fee", tax_code: codes.booking_fee });
  return items;
}

/**
 * The bill. `taxCents` comes from Stripe Tax (or 0 + taxStatus when it could not be computed yet).
 * Returns the customer view fields + `split` (internal: never sent to the customer).
 */
export function computeBill({ serviceLines, voucherUsd = 0, taxCents = 0, taxStatus = "calculated", fees, perJobFeeUsd = 0,
  absorbedThisMonthUsd = 0, now, estimate = false, keepBookingFee = true, keepPerJobFee = true }) {
  const fv = fees?.value || fees || {};
  const svc = serviceLinesOf(serviceLines);
  const S = svc.reduce((s, l) => s + toCents(l.amount), 0);
  const bp = bookingFeePlan(fv, now, absorbedThisMonthUsd);
  let budget = bp.st.budget;
  const B = bp.B, bCov = bp.covered;
  if (bCov) budget -= B;
  const T = Math.max(0, Math.round(taxCents || 0));
  const tCov = T > 0 && bp.st.inWindow && !!bp.st.a.tax && T <= budget;
  if (tCov) budget -= T;
  const V = Math.min(toCents(voucherUsd), S); // a voucher never exceeds the service price
  const base = S + (bCov ? 0 : B) + (tCov ? 0 : T) - V;
  const C = base > 0 && (fv.cardFeePct || fv.cardFeeFixedUsd) ? Math.round(base * (fv.cardFeePct || 0) / 100 + toCents(fv.cardFeeFixedUsd || 0)) : 0;
  const cCov = C > 0 && bp.st.inWindow && !!bp.st.a.cardFee && C <= budget;
  const total = Math.max(0, base + (cCov ? 0 : C));

  const perJob = keepPerJobFee ? toCents(perJobFeeUsd || 0) : 0;
  const collects = (keepBookingFee && !bCov ? B : 0) + perJob;
  const covers = (cCov ? C : 0) + (tCov ? T : 0) + V;
  const net = collects - covers;
  const applicationFeeCents = Math.min(Math.max(0, net), total);
  const transferCents = Math.max(0, -net);

  const lines = [
    ...svc,
    { label: "Tax", kind: "tax", amount: toUsd(T), ...(tCov ? { coveredByCarsido: true } : {}), ...(taxStatus !== "calculated" ? { note: taxNote(taxStatus) } : {}) },
  ];
  if (B > 0) lines.push({ label: "Booking fee", kind: "booking_fee", amount: toUsd(B), ...(bCov ? { coveredByCarsido: true } : {}) });
  if (C > 0) lines.push({ label: "Card processing fee", kind: "card_fee", amount: toUsd(C), ...(cCov ? { coveredByCarsido: true } : {}) });
  if (V > 0) lines.push({ label: `Carsido $${toUsd(V)} voucher`, kind: "voucher", amount: -toUsd(V) });
  const absorbedCents = (bCov ? B : 0) + (tCov ? T : 0) + (cCov ? C : 0);
  return {
    lines, subtotal: toUsd(S), tax: toUsd(T), total: toUsd(total), currency: "USD", estimate: !!estimate, taxStatus,
    ...(absorbedCents ? { carsidoCovers: toUsd(absorbedCents) } : {}),
    split: {
      chargeCents: total, applicationFeeCents, transferCents, perJobFeeCents: perJob, carsidoCollectsCents: collects,
      carsidoCoversCents: covers, absorbedCents, voucherCents: V, taxCents: T, serviceCents: S,
      mechanicNetCents: total - applicationFeeCents + transferCents, // before Stripe's processing fee
    },
  };
}

export function taxNote(status) {
  return { at_booking: "Calculated when your mechanic is confirmed", not_registered: "Your mechanic does not collect sales tax here",
    unavailable: "Tax could not be calculated yet", disabled: "Tax not calculated" }[status] || null;
}

/** What the customer sees (no split, no ids). */
export function billView(bill) {
  if (!bill) return null;
  const { split, taxCalculationId, mechanicUserId, connectedAccountId, ...rest } = bill;
  return rest;
}

/** Late cancel / no-show fee: max(min, pct% of the estimate subtotal BEFORE the voucher). */
export function lateFeeCents(subtotalUsd, policy) {
  const S = toCents(subtotalUsd);
  if (!(S > 0)) return 0;
  const pct = Number(policy?.lateFeePct ?? 0), min = toCents(policy?.lateFeeMinUsd ?? 0);
  return Math.max(min, Math.round(S * pct / 100));
}

/** Customer payment state shown on a request. */
export const PAY_STATUSES = ["none", "card_saved", "authorized", "auth_failed", "processing", "charged", "failed", "failed_final", "requires_action", "refunded", "partially_refunded"];
export function paymentView(row, hasCard) {
  const p = row?.payment || {};
  const status = p.status && p.status !== "none" ? p.status : hasCard ? "card_saved" : "none";
  const out = { status };
  if (p.amount != null) out.amount = p.amount;
  if (p.chargedAt) out.chargedAt = p.chargedAt;
  if (p.refundedAmount) out.refundedAmount = p.refundedAmount;
  if (status === "requires_action" && p.actionUrl) out.actionUrl = p.actionUrl;
  if (["failed", "failed_final", "auth_failed", "requires_action"].includes(status) && p.failureMessage) out.failureMessage = p.failureMessage;
  if (p.card) out.card = p.card;
  // Round 5: card hold + automatic retries. holdProblem = the auth_failed / requires_action is about the HOLD (before the visit).
  out.hold = p.hold || { status: "none", amount: null };
  if (p.holdProblem) out.holdProblem = true;
  if (p.retry) out.retry = { attempt: p.retry.attempt, ...(p.retry.nextAt ? { nextAt: p.retry.nextAt } : {}) };
  if (p.capturedFromHold != null) out.capturedFromHold = p.capturedFromHold;
  if (p.lateFee) out.lateFee = { status: p.lateFee.status, amount: p.lateFee.amount, reason: p.lateFee.reason || null, at: p.lateFee.at,
    ...(p.lateFee.status === "requires_action" && p.lateFee.actionUrl ? { actionUrl: p.lateFee.actionUrl } : {}),
    ...(p.lateFee.fromHold ? { fromHold: true } : {}), ...(p.lateFee.retry ? { retry: { attempt: p.lateFee.retry.attempt, ...(p.lateFee.retry.nextAt ? { nextAt: p.lateFee.retry.nextAt } : {}) } } : {}) };
  return out;
}

/** Map a Stripe PaymentIntent status to ours. */
export function piStatus(pi) {
  switch (pi?.status) {
    case "succeeded": return "charged";
    case "processing": return "processing";
    case "requires_action": case "requires_confirmation": return "requires_action";
    case "requires_payment_method": case "canceled": return "failed";
    default: return "processing";
  }
}

/** Stripe-Signature verification (pure: HMAC is passed in). Tolerance 300 s. */
export function verifyStripeSignature(payload, header, secret, nowSec, hmacHex, toleranceSec = 300) {
  if (!header || !secret) return { ok: false, reason: "missing_signature" };
  let t = null; const v1 = [];
  for (const kv of String(header).split(",")) {
    const i = kv.indexOf("=");
    const k = kv.slice(0, i).trim(), val = kv.slice(i + 1).trim();
    if (k === "t") t = Number(val);
    if (k === "v1") v1.push(val);
  }
  if (!Number.isFinite(t) || !v1.length) return { ok: false, reason: "bad_signature_header" };
  if (Math.abs(nowSec - t) > toleranceSec) return { ok: false, reason: "timestamp_out_of_tolerance" };
  const expected = hmacHex(secret, `${t}.${payload}`);
  const match = v1.some((s) => s.length === expected.length && timingSafeEqualHex(s, expected));
  return match ? { ok: true } : { ok: false, reason: "signature_mismatch" };
}
function timingSafeEqualHex(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Return/refresh URLs for Account Links: https on an allow-listed host only. */
export function allowedReturnUrl(u, hosts) {
  try {
    const x = new URL(u);
    if (x.protocol !== "https:" && !(x.protocol === "http:" && x.hostname === "localhost")) return false;
    return (hosts || []).includes(x.hostname);
  } catch { return false; }
}

/** The app deep link the HTTPS bounce page opens (Stripe Account Links refuse custom schemes). */
export function connectReturnTarget(env, r) {
  const scheme = env === "prod" ? "carsidomechanic" : `carsidomechanic-${env}`;
  return `${scheme}://stripe-connect/${r === "refresh" ? "refresh" : "return"}`;
}

// ── mechanic earnings (POST /MechanicSettings {action:"earnings-summary"}, Dec 26 2026) ──────────
const DOW = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 };
/** Monday 00:00 of the current week in the mechanic's time zone, as UTC ms (DST-safe). */
export function weekStartMs(now, tz) {
  const zone = tz || "America/Los_Angeles";
  const p = localParts(now, zone);
  const back = DOW[p.weekday] ?? 0;
  const d = new Date(Date.UTC(p.y, p.mo - 1, p.d - back));
  return zonedToUtc(d.toISOString().slice(0, 10), "00:00", zone);
}
export const EARNED_STATUSES = new Set(["charged", "partially_refunded", "refunded"]);
/**
 * What the mechanic keeps from one service charge, in dollars, from the request's `payment` map:
 * charged - Carsido's application fee + Carsido's paid top-up transfer - refunds (before Stripe's
 * own processing fee, which Stripe takes on the mechanic's account). 0 unless charged.
 */
export function mechanicNetUsd(payment) {
  if (!payment || !EARNED_STATUSES.has(payment.status)) return 0;
  const top = payment.carsidoTransfer?.status === "paid" ? toCents(payment.carsidoTransfer.amount) : 0;
  const c = toCents(payment.amount) - toCents(payment.applicationFee) + top - toCents(payment.refundedAmount);
  return toUsd(Math.max(0, c));
}
/** A Stripe Payout object as the app sees it (dollars, ISO dates). */
export function payoutView(p) {
  return { id: p.id, amount: toUsd(p.amount || 0), status: p.status || null,
    arrivalDate: p.arrival_date ? new Date(p.arrival_date * 1000).toISOString() : null,
    createdAt: p.created ? new Date(p.created * 1000).toISOString() : null };
}

/** Connect status as the mechanic app sees it, from a Stripe Account object. */
export function connectView(acct) {
  if (!acct) return { connected: false, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false, requirementsDue: [] };
  const req = acct.requirements || {};
  return {
    connected: true,
    chargesEnabled: !!acct.charges_enabled, payoutsEnabled: !!acct.payouts_enabled, detailsSubmitted: !!acct.details_submitted,
    requirementsDue: [...new Set([...(req.currently_due || []), ...(req.past_due || [])])].slice(0, 30),
    disabledReason: req.disabled_reason || null,
  };
}
