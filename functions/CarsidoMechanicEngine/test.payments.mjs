// node --test functions/CarsidoMechanicEngine/test.payments.mjs   (no deps; excluded from the deploy zip)
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  computeBill, taxLineItems, lateFeeCents, validatePayments, keyAllowed, verifyStripeSignature, allowedReturnUrl, billView,
  paymentView, PAYMENTS_DEFAULT, connectView,
} from "./payments.mjs";
import { formEncode, makeStripe } from "./stripeClient.mjs";
import { makePayments } from "./paymentsStore.mjs";
import { DEFAULT_CONFIG } from "./defaults.mjs";
import { validateConfig } from "./validate.mjs";

const FEES = DEFAULT_CONFIG.customerFees; // $3 booking, 2.9% + $0.30, absorb window 2027-01-05 .. 2027-03-05, cap $25
const BEFORE = Date.parse("2026-12-24T12:00:00Z");
const IN = Date.parse("2027-02-01T12:00:00Z");
const LINES = [{ label: "Oil change", kind: "labor", amount: 60 }, { label: "Trip fee", kind: "trip", amount: 25 }];
const kinds = (b) => Object.fromEntries(b.lines.map((l) => [l.kind, l]));

test("bill outside the absorb window: customer pays booking + card fee, Carsido keeps booking + per-job fee", () => {
  const b = computeBill({ serviceLines: LINES, taxCents: 0, fees: FEES, perJobFeeUsd: 5, now: BEFORE });
  // base = 85 + 3 = 88.00; card = 88 * 2.9% + 0.30 = 2.552 + 0.30 = 2.85 (rounded cents)
  assert.equal(b.subtotal, 85); assert.equal(kinds(b).booking_fee.amount, 3); assert.equal(kinds(b).card_fee.amount, 2.85);
  assert.equal(b.total, 90.85);
  assert.equal(b.split.applicationFeeCents, 300 + 500); assert.equal(b.split.transferCents, 0);
  assert.ok(!b.lines.some((l) => l.coveredByCarsido));
  assert.equal(b.split.mechanicNetCents, 8500 + 285 - 500); // S + T + C - perJob
});

test("inside the window: booking + card fee shown as 'Carsido covers this', not charged; fee reduced, then a transfer", () => {
  const b = computeBill({ serviceLines: LINES, taxCents: 0, fees: FEES, perJobFeeUsd: 5, now: IN });
  const k = kinds(b);
  assert.equal(k.booking_fee.coveredByCarsido, true); assert.equal(k.card_fee.coveredByCarsido, true);
  // card fee on 85.00 = 2.465 + 0.30 = 2.77 (rounds 276.5 -> 277)
  assert.equal(k.card_fee.amount, 2.77);
  assert.equal(b.total, 85);
  // Carsido collects perJob 5.00, covers card 2.77 -> fee 2.23, no transfer
  assert.equal(b.split.applicationFeeCents, 223); assert.equal(b.split.transferCents, 0);
  assert.equal(b.carsidoCovers, 3 + 2.77);
  assert.equal(b.split.mechanicNetCents, 8500 + 277 - 500);
});

test("voucher: customer pays less, mechanic still nets full value (fee first, then a platform transfer)", () => {
  // Pro plan (perJob 0), outside the window: Carsido collects 3.00 booking, covers the $25 voucher -> transfer 22.00
  const b = computeBill({ serviceLines: LINES, voucherUsd: 25, taxCents: 0, fees: FEES, perJobFeeUsd: 0, now: BEFORE });
  const k = kinds(b);
  assert.equal(k.voucher.amount, -25);
  // base = 85 + 3 - 25 = 63; card = 1.827 + 0.30 = 2.13
  assert.equal(k.card_fee.amount, 2.13); assert.equal(b.total, 65.13);
  assert.equal(b.split.applicationFeeCents, 0); assert.equal(b.split.transferCents, 2200);
  assert.equal(b.split.mechanicNetCents, 8500 + 213); // full service + card fee
  // Starter (perJob 5) inside the window: collects 5, covers card + voucher -> transfer, never a negative fee
  const s = computeBill({ serviceLines: LINES, voucherUsd: 25, taxCents: 0, fees: FEES, perJobFeeUsd: 5, now: IN });
  assert.equal(s.total, 60);
  assert.equal(s.split.applicationFeeCents, 0);
  assert.equal(s.split.transferCents, kinds(s).card_fee.amount * 100 + 2500 - 500);
  assert.equal(s.split.mechanicNetCents, 8500 + Math.round(kinds(s).card_fee.amount * 100) - 500);
});

test("tax: own line, on the full price before the voucher; booking fee taxed only when charged", () => {
  const codes = PAYMENTS_DEFAULT.tax.codes;
  const out = taxLineItems([...LINES, { label: "Filter", kind: "parts", amount: 12.5 }, { label: "Carsido $25 voucher", kind: "voucher", amount: -25 }], FEES.value || FEES, BEFORE, 0, codes);
  assert.deepEqual(out.map((x) => [x.reference, x.amount, x.tax_code]), [
    ["labor-0", 6000, "txcd_20080003"], ["trip-1", 2500, "txcd_20080003"], ["parts-2", 1250, "txcd_99999999"], ["booking_fee", 300, "txcd_00000000"]]);
  const inWin = taxLineItems(LINES, FEES, IN, 0, codes);
  assert.ok(!inWin.some((x) => x.reference === "booking_fee"));
  const b = computeBill({ serviceLines: LINES, voucherUsd: 25, taxCents: 108, fees: FEES, perJobFeeUsd: 0, now: BEFORE });
  assert.equal(kinds(b).tax.amount, 1.08); assert.equal(b.tax, 1.08);
  // base includes tax: 85 + 3 + 1.08 - 25 = 64.08 -> card 1.858 + .30 = 2.16
  assert.equal(kinds(b).card_fee.amount, 2.16); assert.equal(b.total, 64.08 + 2.16);
  assert.equal(b.split.mechanicNetCents, 8500 + 108 + 216);
  const pending = computeBill({ serviceLines: LINES, taxStatus: "at_booking", fees: FEES, now: BEFORE, estimate: true });
  assert.equal(kinds(pending).tax.amount, 0); assert.ok(kinds(pending).tax.note); assert.equal(pending.estimate, true);
});

test("diagnostic fee credit (B's negative 'credit' line) lowers the price and the taxed labor", () => {
  const codes = { labor: "txcd_L", parts: "txcd_P", trip: "txcd_L", fee: "txcd_L", booking_fee: "txcd_B" };
  const lines = [{ label: "Repair labor", kind: "labor", amount: 120 }, { label: "Coil", kind: "parts", amount: 60 }, { label: "Diagnostic fee credit", kind: "credit", amount: -89 }];
  const b = computeBill({ serviceLines: lines, taxCents: 0, fees: FEES, now: BEFORE });
  assert.equal(b.subtotal, 91);
  const items = taxLineItems(lines, FEES, BEFORE, 0, codes);
  assert.deepEqual(items.filter((x) => x.tax_code !== "txcd_B").map((x) => [x.tax_code, x.amount]), [["txcd_L", 3100], ["txcd_P", 6000]]);
});

test("absorb caps: per-job cap and the monthly budget decide line by line", () => {
  const big = { ...FEES, absorb: { ...FEES.absorb, perJobCapUsd: 4 } };
  const b = computeBill({ serviceLines: [{ label: "Brakes", kind: "labor", amount: 300 }], fees: big, now: IN });
  // booking 3 fits the $4 cap; card fee (9.00) does not -> customer pays it
  assert.equal(kinds(b).booking_fee.coveredByCarsido, true); assert.equal(kinds(b).card_fee.coveredByCarsido, undefined);
  const spent = computeBill({ serviceLines: LINES, fees: FEES, now: IN, absorbedThisMonthUsd: 2000 });
  assert.ok(!spent.lines.some((l) => l.coveredByCarsido)); // monthly budget used up
  const tax = { ...FEES, absorb: { ...FEES.absorb, tax: true } };
  const t = computeBill({ serviceLines: LINES, taxCents: 500, fees: tax, now: IN, perJobFeeUsd: 0 });
  assert.equal(kinds(t).tax.coveredByCarsido, true); assert.equal(t.split.transferCents, 500 + Math.round(kinds(t).card_fee.amount * 100));
});

test("bill view never leaks the split or account ids", () => {
  const v = billView({ ...computeBill({ serviceLines: LINES, fees: FEES, now: BEFORE }), connectedAccountId: "acct_x", taxCalculationId: "taxcalc_x" });
  assert.equal(v.split, undefined); assert.equal(v.connectedAccountId, undefined); assert.equal(v.taxCalculationId, undefined);
});

test("late fee: 50% of the estimate subtotal, at least $25", () => {
  const p = DEFAULT_CONFIG.cancellationPolicy;
  assert.equal(lateFeeCents(85, p), 4250);
  assert.equal(lateFeeCents(30, p), 2500);
  assert.equal(lateFeeCents(0, p), 0);
});

test("payments config: defaults valid and OFF, typos refused", () => {
  assert.deepEqual(validateConfig("payments", DEFAULT_CONFIG.payments), []);
  assert.equal(DEFAULT_CONFIG.payments.enabled, false);
  assert.ok(validatePayments({ ...PAYMENTS_DEFAULT, tax: { ...PAYMENTS_DEFAULT.tax, codes: { ...PAYMENTS_DEFAULT.tax.codes, parts: "txcd_1" } } }).length);
  assert.ok(validatePayments({ ...PAYMENTS_DEFAULT, publishableKey: "pk_live_abcdefghijklmn" }).length); // live key in test mode
  assert.deepEqual(validatePayments({ ...PAYMENTS_DEFAULT, enabled: true, publishableKey: "pk_test_abcdefghijklmn" }), []);
});

test("secret key guard: dev only takes sk_test_, mode must match", () => {
  assert.equal(keyAllowed("sk_test_123", "test", "dev"), true);
  assert.equal(keyAllowed("sk_live_123", "live", "dev"), false);
  assert.equal(keyAllowed("sk_live_123", "test", "prod"), false);
  assert.equal(keyAllowed("rk_test_1", "test", "dev"), false);
});

test("stripe client refuses a live key before any network call", async () => {
  let called = false;
  const s = makeStripe({ env: "dev", mode: "test", secretFor: async () => "sk_live_nope", fetchImpl: async () => { called = true; } });
  await assert.rejects(s.get("/v1/account"), (e) => e.code === "stripe_key_refused");
  assert.equal(called, false);
});

test("webhook signature: valid, tampered, stale", () => {
  const h = (k, s) => createHmac("sha256", k).update(s).digest("hex");
  const t = 1_800_000_000, body = '{"id":"evt_1"}';
  const sig = `t=${t},v1=${h("whsec_x", `${t}.${body}`)}`;
  assert.equal(verifyStripeSignature(body, sig, "whsec_x", t + 10, h).ok, true);
  assert.equal(verifyStripeSignature(body + " ", sig, "whsec_x", t + 10, h).reason, "signature_mismatch");
  assert.equal(verifyStripeSignature(body, sig, "whsec_x", t + 1000, h).reason, "timestamp_out_of_tolerance");
  assert.equal(verifyStripeSignature(body, null, "whsec_x", t, h).ok, false);
});

test("account link URLs: https on allowed hosts only (Stripe refuses app schemes)", () => {
  const hosts = PAYMENTS_DEFAULT.connect.returnUrlHosts;
  assert.equal(allowedReturnUrl("https://dev.carsido.com/mechanic/connect/return", hosts), true);
  assert.equal(allowedReturnUrl("carsidomechanic://x", hosts), false);
  assert.equal(allowedReturnUrl("https://evil.example.com/", hosts), false);
  assert.equal(allowedReturnUrl("http://dev.carsido.com/", hosts), false);
});

test("form encoding is Stripe's nested style", () => {
  assert.equal(decodeURIComponent(formEncode({ a: 1, b: { c: "x", d: [{ e: 2 }, 3] }, n: null })), "a=1&b[c]=x&b[d][0][e]=2&b[d][1]=3");
});

test("payment view: card_saved before any charge, action link only while action is needed", () => {
  assert.equal(paymentView({}, true).status, "card_saved");
  assert.equal(paymentView({}, false).status, "none");
  assert.equal(paymentView({ payment: { status: "requires_action", actionUrl: "https://hooks.stripe.com/x" } }, true).actionUrl, "https://hooks.stripe.com/x");
  assert.equal(paymentView({ payment: { status: "charged", actionUrl: "https://hooks.stripe.com/x" } }, true).actionUrl, undefined);
  assert.deepEqual(connectView({ charges_enabled: true, payouts_enabled: false, requirements: { currently_due: ["a"], past_due: ["a", "b"] } }).requirementsDue, ["a", "b"]);
});

// ── store: one charge per request, even when "completed" arrives twice ─────
function fakeStore() {
  const t = new Map();
  const key = (n, k) => `${n}|${JSON.stringify(Object.entries(k).sort())}`;
  const keyOf = (n, item) => key(n, n.startsWith("CarsidoServicePayment") ? { pk: item.pk, sk: item.sk } : n.startsWith("CarsidoMechanicRequest") ? { requestId: item.requestId } : { mechanicUserId: item.mechanicUserId });
  const ccf = () => Object.assign(new Error("ccf"), { name: "ConditionalCheckFailedException" });
  class C { constructor(i) { this.input = i; this.kind = this.constructor.name; } }
  class GetCommand extends C {} class PutCommand extends C {} class UpdateCommand extends C {} class QueryCommand extends C {} class DeleteCommand extends C {}
  const ddb = { async send(c) {
    const i = c.input;
    if (c.kind === "GetCommand") return { Item: structuredClone(t.get(key(i.TableName, i.Key)) || undefined) };
    if (c.kind === "PutCommand") {
      const k = keyOf(i.TableName, i.Item), cur = t.get(k);
      if (i.ConditionExpression && cur) {
        const v = i.ExpressionAttributeValues || {};
        const ok = i.ConditionExpression.includes("#s = :failed") ? (cur.status === v[":failed"] || (cur.status === "creating" && cur.createdAt < v[":stale"])) : false;
        if (!ok) throw ccf();
      }
      t.set(k, structuredClone(i.Item)); return {};
    }
    if (c.kind === "UpdateCommand") {
      const k = key(i.TableName, i.Key); const cur = structuredClone(t.get(k) || { ...i.Key });
      const n = i.ExpressionAttributeNames || {}, v = i.ExpressionAttributeValues || {};
      const m = i.UpdateExpression.match(/^SET (.*?)(?: REMOVE .*)?$/s);
      if (i.UpdateExpression.startsWith("ADD ")) { const [, a, b] = i.UpdateExpression.match(/^ADD (\w+) (:\w+)/); cur[a] = (cur[a] || 0) + v[b]; }
      else if (m) for (const part of m[1].split(/,\s*(?=[#\w.]+ = )/)) {
        const [lhs, rhs] = part.split(" = ").map((x) => x.trim());
        if (lhs.includes(".")) continue; // nested paths are not needed by the charge path
        cur[n[lhs] || lhs] = rhs.startsWith("if_not_exists") ? (cur[n[lhs] || lhs] ?? v[rhs.match(/(:\w+)\)$/)[1]]) : v[rhs];
      }
      t.set(k, cur); return {};
    }
    if (c.kind === "QueryCommand") return { Items: [...t.values()].filter((x) => x.pk === i.ExpressionAttributeValues[":p"]) };
    return {};
  } };
  return { ddb, t, cmd: { GetCommand, PutCommand, UpdateCommand, QueryCommand, DeleteCommand } };
}

function fakeStripe() {
  const calls = [];
  const s = {
    calls,
    async get(p) {
      calls.push(["GET", p]);
      if (p.startsWith("/v1/customers/") && p.endsWith("/payment_methods")) return { data: [{ id: "pm_plat", card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 } }] };
      if (p.startsWith("/v1/customers/")) return { id: "cus_1", invoice_settings: { default_payment_method: "pm_plat" } };
      return {};
    },
    async post(p, b, o = {}) {
      calls.push(["POST", p, b, o]);
      if (p === "/v1/tax/calculations") return { id: "taxcalc_1", tax_amount_exclusive: 0, tax_breakdown: [{ taxability_reason: "product_exempt" }] };
      if (p === "/v1/payment_methods") return { id: "pm_cloned" };
      if (p === "/v1/payment_intents") return { id: "pi_1", status: "succeeded", amount: b.amount, amount_received: b.amount, application_fee_amount: b.application_fee_amount || 0 };
      if (p === "/v1/transfers") return { id: "tr_1", amount: b.amount };
      if (p.startsWith("/v1/tax/transactions")) return { id: "tax_tx_1" };
      return { id: "x" };
    },
  };
  return s;
}

test("store: completion charges ONCE per request (direct charge, fee + transfer), a repeat is idempotent", async () => {
  const { ddb, t, cmd } = fakeStore();
  const T = { env: "dev", payment: "CarsidoServicePayment_dev", request: "CarsidoMechanicRequest_dev", profile: "CarsidoMechanicProfile_dev", job: "J", voucher: "V" };
  const stripe = fakeStripe();
  const emails = [];
  const cfgs = {
    payments: { value: { ...PAYMENTS_DEFAULT, enabled: true }, version: 3 }, customerFees: FEES.value ? FEES : { value: FEES, version: 1 },
    plans: { value: DEFAULT_CONFIG.plans, version: 1 }, cancellationPolicy: { value: DEFAULT_CONFIG.cancellationPolicy, version: 1 },
  };
  const profile = { mechanicUserId: "m1", serviceState: "CA", joinedAt: "2026-01-01T00:00:00Z", plan: { tier: "pro" }, stripeConnect: { accountId: "acct_m1", chargesEnabled: true } };
  const pay = makePayments({ ddb, T, cmd, loadAll: async (ks) => Object.fromEntries(ks.map((k) => [k, cfgs[k]])), getProfile: async () => profile,
    stripeFor: () => stripe, secretFor: async () => "whsec", sendEmail: async (k) => { emails.push(k); }, lookupZip: () => ({ state: "CA" }), quoteIdFor: () => "q", log: { warn() {} } });
  t.set(`CarsidoServicePayment_dev|${JSON.stringify(Object.entries({ pk: "cust#c1", sk: "stripe" }).sort())}`, { pk: "cust#c1", sk: "stripe", stripeCustomerId: "cus_1", defaultPaymentMethodId: "pm_plat" });
  t.set(`CarsidoMechanicRequest_dev|${JSON.stringify([["requestId", "srq_1"]])}`, { requestId: "srq_1", kind: "service", customerUserId: "c1", customerEmail: "a@e2e.carsido.com",
    draft: { zip: "94107", serviceTypes: ["oil_change"], vehicle: { year: 2019, make: "Honda", model: "Civic" } }, privateAddress: { address: "1 Test St" },
    pricing: { lines: [...LINES, { label: "Carsido $25 voucher", kind: "voucher", amount: -25 }], subtotal: 85, total: 60 }, voucher: { status: "redeemed", amount: 25 }, jobId: "job_1" });
  const job = { jobId: "job_1", requestId: "srq_1", kind: "service", mechanicUserId: "m1" };
  const now = Date.parse("2026-12-24T18:00:00Z");
  const r1 = await pay.chargeOnComplete(job, now);
  const r2 = await pay.chargeOnComplete(job, now + 5000);
  assert.equal(r1.status, "charged");
  assert.equal(r2.idempotent, true);
  const pis = stripe.calls.filter((c) => c[1] === "/v1/payment_intents");
  assert.equal(pis.length, 1);
  const [, , body, opts] = pis[0];
  assert.equal(opts.account, "acct_m1"); // DIRECT charge on the mechanic's account
  assert.equal(opts.idempotencyKey, "carsido-pi-dev-service-srq_1");
  assert.equal(body.off_session, true); assert.equal(body.payment_method, "pm_cloned");
  // Pro (perJob 0), before the window: collects 3.00 booking, covers the $25 voucher -> fee 0, transfer 22.00
  assert.equal(body.amount, 6513); assert.equal(body.application_fee_amount, 0); // always explicit (platform pricing scheme otherwise applies)
  const tr = stripe.calls.filter((c) => c[1] === "/v1/transfers");
  assert.equal(tr.length, 1); assert.equal(tr[0][2].amount, 2200); assert.equal(tr[0][2].destination, "acct_m1");
  assert.equal(stripe.calls.filter((c) => c[1] === "/v1/tax/transactions/create_from_calculation").length, 1);
  assert.deepEqual(emails, ["receipt"]);
  const row = t.get(`CarsidoMechanicRequest_dev|${JSON.stringify([["requestId", "srq_1"]])}`);
  assert.equal(row.payment.status, "charged"); assert.equal(row.payment.amount, 65.13);
  assert.equal(row.bills.completion.configVersion.payments, 3);
});

// ══ Dec 26 2026: earnings-summary + acknowledge-fees ══
import { weekStartMs, mechanicNetUsd, payoutView } from "./payments.mjs";
import { feesAckInput } from "./plans.mjs";

test("earnings: the week starts Monday 00:00 in the mechanic's zone (DST-safe)", () => {
  // Sat 2027-01-16 10:00 LA -> Mon 2027-01-11 00:00 LA = 08:00Z
  assert.equal(new Date(weekStartMs(Date.parse("2027-01-16T18:00:00Z"), "America/Los_Angeles")).toISOString(), "2027-01-11T08:00:00.000Z");
  // Monday 00:30 LA is in the same week it starts
  assert.equal(new Date(weekStartMs(Date.parse("2027-01-11T08:30:00Z"), "America/Los_Angeles")).toISOString(), "2027-01-11T08:00:00.000Z");
  // Sunday 23:30 LA still belongs to the week before (Mon Jan 4)
  assert.equal(new Date(weekStartMs(Date.parse("2027-01-11T07:30:00Z"), "America/Los_Angeles")).toISOString(), "2027-01-04T08:00:00.000Z");
  // New York, across the March DST change: Mon Mar 8 2027 00:00 EST = 05:00Z
  assert.equal(new Date(weekStartMs(Date.parse("2027-03-14T16:00:00Z"), "America/New_York")).toISOString(), "2027-03-08T05:00:00.000Z");
});

test("earnings: mechanic net = charged - Carsido fee + paid top-up - refunds; nothing unless charged", () => {
  assert.equal(mechanicNetUsd({ status: "charged", amount: 65.13, applicationFee: 0, carsidoTransfer: { status: "paid", amount: 22 } }), 87.13);
  assert.equal(mechanicNetUsd({ status: "charged", amount: 100, applicationFee: 4, carsidoTransfer: { status: "failed", amount: 22 } }), 96);
  assert.equal(mechanicNetUsd({ status: "partially_refunded", amount: 100, applicationFee: 4, refundedAmount: 30 }), 66);
  assert.equal(mechanicNetUsd({ status: "refunded", amount: 100, applicationFee: 4, refundedAmount: 100 }), 0);
  assert.equal(mechanicNetUsd({ status: "failed", amount: 100 }), 0);
  assert.equal(mechanicNetUsd(null), 0);
  assert.deepEqual(payoutView({ id: "po_1", amount: 12345, status: "paid", arrival_date: 1799999999, created: 1799990000 }),
    { id: "po_1", amount: 123.45, status: "paid", arrivalDate: new Date(1799999999000).toISOString(), createdAt: new Date(1799990000000).toISOString() });
});

function earningsHarness({ profile, stripeImpl, payments = { value: { ...PAYMENTS_DEFAULT, enabled: true }, version: 1 } }) {
  const { ddb: base, t, cmd } = fakeStore();
  const jobs = [];
  const ddb = { async send(c) {
    if (c.kind === "QueryCommand" && c.input.IndexName === "MechanicStartIndex") {
      const v = c.input.ExpressionAttributeValues;
      return { Items: jobs.filter((j) => j.mechanicUserId === v[":m"] && j.startAt >= v[":a"] && j.startAt <= v[":b"]) };
    }
    return base.send(c);
  } };
  const T = { env: "dev", payment: "CarsidoServicePayment_dev", request: "CarsidoMechanicRequest_dev", profile: "CarsidoMechanicProfile_dev", job: "J" };
  const calls = [];
  const stripe = { async get(p, q, o) { calls.push([p, q, o]); return stripeImpl(p, q, o); }, async post() { throw new Error("no posts"); } };
  const pay = makePayments({ ddb, T, cmd, loadAll: async (ks) => Object.fromEntries(ks.map((k) => [k, k === "payments" ? payments : null])),
    getProfile: async () => profile, stripeFor: () => stripe, secretFor: async () => "x", sendEmail: async () => {}, lookupZip: () => null, quoteIdFor: () => "q", log: { warn() {} } });
  const putRow = (row) => t.set(`CarsidoMechanicRequest_dev|${JSON.stringify([["requestId", row.requestId]])}`, row);
  return { pay, jobs, putRow, calls };
}

test("earnings-summary: this week's charged jobs of THIS mechanic only + payouts from their connected account", async () => {
  const profile = { mechanicUserId: "m1", timeZone: "America/Los_Angeles", stripeConnect: { accountId: "acct_m1", chargesEnabled: true } };
  const h = earningsHarness({ profile, stripeImpl: (p) => (p === "/v1/payouts"
    ? { data: [{ id: "po_2", amount: 8713, status: "in_transit", arrival_date: 1799999999, created: 1799990000 }, { id: "po_1", amount: 5000, status: "paid", arrival_date: 1799000000, created: 1798990000 }] } : {}) });
  const now = Date.parse("2027-01-16T18:00:00Z"); // Sat; week from Mon 2027-01-11 08:00Z
  const job = (id, startAt, extra = {}) => ({ jobId: `job_${id}`, requestId: `srq_${id}`, mechanicUserId: "m1", kind: "service", status: "completed", startAt, ...extra });
  h.jobs.push(job("a", "2027-01-12T18:00:00Z"), job("b", "2027-01-10T18:00:00Z"), job("c", "2027-01-08T18:00:00Z"), job("d", "2027-01-13T18:00:00Z"),
    job("e", "2027-01-14T18:00:00Z", { status: "booked" }), job("f", "2027-01-14T19:00:00Z", { mechanicUserId: "m2" }));
  h.putRow({ requestId: "srq_a", jobId: "job_a", payment: { status: "charged", amount: 65.13, applicationFee: 0, carsidoTransfer: { status: "paid", amount: 22 }, chargedAt: "2027-01-12T20:00:00Z" } });
  // started last week, charge succeeded this week (retry): counts
  h.putRow({ requestId: "srq_b", jobId: "job_b", payment: { status: "partially_refunded", amount: 100, applicationFee: 4, refundedAmount: 30, chargedAt: "2027-01-11T09:00:00Z" } });
  // charged last week: not this week
  h.putRow({ requestId: "srq_c", jobId: "job_c", payment: { status: "charged", amount: 50, applicationFee: 0, chargedAt: "2027-01-08T20:00:00Z" } });
  // charge failed: nothing earned
  h.putRow({ requestId: "srq_d", jobId: "job_d", payment: { status: "failed", amount: 80 } });
  h.putRow({ requestId: "srq_e", jobId: "job_e", payment: { status: "charged", amount: 999, chargedAt: "2027-01-14T20:00:00Z" } });
  h.putRow({ requestId: "srq_f", jobId: "job_f", payment: { status: "charged", amount: 999, chargedAt: "2027-01-14T20:00:00Z" } });
  const r = await h.pay.earningsSummary(profile, now);
  assert.equal(r.connected, true); assert.equal(r.currency, "usd");
  assert.equal(r.weekEarned, 153.13); // 87.13 + 66
  assert.equal(r.weekStart, "2027-01-11T08:00:00.000Z");
  assert.deepEqual(r.payouts.map((p) => [p.id, p.amount, p.status]), [["po_2", 87.13, "in_transit"], ["po_1", 50, "paid"]]);
  assert.equal(typeof r.payouts[0].arrivalDate, "string"); assert.equal(typeof r.payouts[0].createdAt, "string");
  assert.deepEqual(h.calls, [["/v1/payouts", { limit: 20 }, { account: "acct_m1" }]]); // Stripe-Account = their own account
  assert.equal(r.payoutsUnavailable, undefined);
});

test("earnings-summary: not connected -> zeros, no Stripe call; Stripe down -> earnings kept, payouts empty", async () => {
  const h0 = earningsHarness({ profile: null, stripeImpl: () => { throw new Error("should not be called"); } });
  assert.deepEqual(await h0.pay.earningsSummary({ mechanicUserId: "m1" }, Date.now()), { connected: false, currency: "usd", weekEarned: 0, payouts: [] });
  assert.deepEqual(await h0.pay.earningsSummary(null, Date.now()), { connected: false, currency: "usd", weekEarned: 0, payouts: [] });
  assert.equal(h0.calls.length, 0);
  const profile = { mechanicUserId: "m1", stripeConnect: { accountId: "acct_m1" } };
  const h1 = earningsHarness({ profile, stripeImpl: () => { throw Object.assign(new Error("boom"), { code: "api_error" }); } });
  const r = await h1.pay.earningsSummary(profile, Date.parse("2027-01-16T18:00:00Z"));
  assert.equal(r.connected, true); assert.equal(r.weekEarned, 0); assert.deepEqual(r.payouts, []); assert.equal(r.payoutsUnavailable, true);
});

test("acknowledge-fees: short version string stored with an ISO time; bad versions refused", () => {
  const now = Date.parse("2027-01-12T18:00:00Z");
  assert.deepEqual(feesAckInput({ version: " 2026-12-26.v1 " }, now), { set: { feesAcknowledgedAt: "2027-01-12T18:00:00.000Z", feesVersion: "2026-12-26.v1" } });
  for (const v of [undefined, "", 12, "x".repeat(41), "has space", "<script>"]) assert.ok(feesAckInput({ version: v }, now).error, String(v));
  assert.ok(feesAckInput(null, now).error);
});
