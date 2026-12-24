// node --test functions/CarsidoMechanicEngine/test.preauth.mjs   (no deps; excluded from the deploy zip)
// Round 5: card holds (pre-authorization), automatic retries of failed charges, ops alerts.
import test from "node:test";
import assert from "node:assert/strict";
import {
  holdTiming, cancelAtFor, holdExpiry, needsReauth, allocateCapture, holdForLateFee, retryNextAt, budgetCrossings, holdView, paymentSecured,
  validateHoldConfig, PREAUTH_DEFAULT, RETRY_DEFAULT, ALERTS_DEFAULT, nextDue,
} from "./preauth.mjs";
import { PAYMENTS_DEFAULT, validatePayments, paymentView } from "./payments.mjs";
import { alertText, makeOpsAlerts } from "./opsAlerts.mjs";
import { makePayments } from "./paymentsStore.mjs";
import { DEFAULT_CONFIG } from "./defaults.mjs";
import { validateConfig } from "./validate.mjs";
import { renderPaymentEmail } from "./paymentEmail.mjs";
import { customerPushText } from "./webPush.mjs";

const H = 3600000, D = 86400000;
const PA = { ...PREAUTH_DEFAULT, enabled: true };
const T0 = Date.parse("2027-01-10T18:00:00Z");

// ── pure rules ─────────────────────────────────────────────────────────────
test("timing: hold at booking when the visit is within 5 days, else 48 h before the start", () => {
  assert.deepEqual(holdTiming(T0 + 2 * D, T0, PA), { now: true });
  assert.deepEqual(holdTiming(T0 + 5 * D, T0, PA), { now: true });        // exactly 5 days: at booking
  const far = holdTiming(T0 + 9 * D, T0, PA);
  assert.equal(far.now, false); assert.equal(far.at, T0 + 9 * D - 48 * H);
  assert.deepEqual(holdTiming(NaN, T0, PA), { now: true });
  assert.deepEqual(holdTiming(T0 + 9 * D, T0 + 8 * D, PA), { now: true }); // 48 h line already passed
});

test("cancel line: 12 h before the start; a late booking still gets minFixMinutes, never past the start", () => {
  assert.equal(cancelAtFor(T0 + 3 * D, T0, PA), T0 + 3 * D - 12 * H);
  assert.equal(cancelAtFor(T0 + 5 * H, T0, PA), T0 + 60 * 60000);          // booked 5 h ahead: 1 h to fix
  assert.equal(cancelAtFor(T0 + 30 * 60000, T0, PA), T0 + 30 * 60000);    // never after the start
});

test("hold expiry from Stripe's capture_before; fallback 7 days; re-auth only while the visit is ahead and the hold would lapse first", () => {
  const pi = { latest_charge: { payment_method_details: { card: { capture_before: Math.floor((T0 + 7 * D) / 1000) } } } };
  assert.equal(holdExpiry(pi, T0, PA), Math.floor((T0 + 7 * D) / 1000) * 1000);
  assert.equal(holdExpiry({}, T0, PA), T0 + 7 * D);
  const h = { status: "held", expiresAt: new Date(T0 + 7 * D).toISOString() };
  assert.equal(needsReauth(h, T0 + 5 * D, PA, T0 + 10 * D), false);        // > 24 h before expiry
  assert.equal(needsReauth(h, T0 + 6 * D + 1, PA, T0 + 10 * D), true);     // inside 24 h of expiry, visit later
  assert.equal(needsReauth(h, T0 + 6 * D + 1, PA, T0 + 3 * D), false);     // visit done well before expiry
  assert.equal(needsReauth({ ...h, status: "captured" }, T0 + 6.9 * D, PA, T0 + 10 * D), false);
});

test("capture <= authorized: primary first, then the extra-work hold; app fee on the first capture; unused hold cancelled; rest charged off-session", () => {
  const holds = [{ id: "pi_d", kind: "delta", amountCents: 4300, createdAt: "2027-01-10T19:00:00Z" }, { id: "pi_p", kind: "primary", amountCents: 9100, createdAt: "2027-01-10T18:00:00Z" }];
  const a = allocateCapture(12000, 800, holds);
  assert.deepEqual(a.captures, [{ id: "pi_p", amountCents: 9100, feeCents: 800 }, { id: "pi_d", amountCents: 2900, feeCents: 0 }]);
  assert.equal(a.remainderCents, 0); assert.deepEqual(a.cancels, []);
  assert.ok(a.captures.every((c) => c.amountCents <= holds.find((h) => h.id === c.id).amountCents));
  const less = allocateCapture(8000, 300, holds);                           // final below the primary hold: partial capture, delta cancelled
  assert.deepEqual(less.captures, [{ id: "pi_p", amountCents: 8000, feeCents: 300 }]); assert.deepEqual(less.cancels, ["pi_d"]);
  const more = allocateCapture(15000, 900, holds);                          // above both holds: 1600 left for an off-session charge
  assert.equal(more.remainderCents, 1600); assert.equal(more.remainderFeeCents, 0);
  const feeHeavy = allocateCapture(1000, 5000, [{ id: "p", kind: "primary", amountCents: 600 }]); // fee never above the capture
  assert.equal(feeHeavy.captures[0].feeCents, 600); assert.equal(feeHeavy.remainderFeeCents, 400);
});

test("late fee from the hold: partial capture from a held PI with enough room on the same account", () => {
  const holds = [{ id: "p", kind: "primary", status: "held", amountCents: 9100, acct: "acct_1" }, { id: "d", kind: "delta", status: "held", amountCents: 2000, acct: "acct_1" }];
  assert.equal(holdForLateFee(4250, holds, "acct_1").id, "p");
  assert.equal(holdForLateFee(9500, holds, "acct_1"), null);                // fee above any hold: off-session instead
  assert.equal(holdForLateFee(2500, holds, "acct_2"), null);                // other mechanic's account
  assert.equal(holdForLateFee(2500, [{ ...holds[0], status: "released" }], "acct_1"), null);
});

test("retry schedule: +1 h, +24 h, +72 h after the FIRST failure, then failed_final", () => {
  const s = RETRY_DEFAULT.scheduleHours;
  assert.deepEqual(s, [1, 24, 72]);
  assert.equal(retryNextAt(T0, 0, s), T0 + 1 * H);
  assert.equal(retryNextAt(T0, 1, s), T0 + 24 * H);
  assert.equal(retryNextAt(T0, 2, s), T0 + 72 * H);
  assert.equal(retryNextAt(T0, 3, s), null);
});

test("budget thresholds: 80% then 100%, each only once a month", () => {
  assert.deepEqual(budgetCrossings(1500, 2000, [80, 100], {}), []);
  assert.deepEqual(budgetCrossings(1600, 2000, [80, 100], {}), [80]);
  assert.deepEqual(budgetCrossings(1700, 2000, [80, 100], { alert80: "x" }), []);
  assert.deepEqual(budgetCrossings(2000, 2000, [100, 80], { alert80: "x" }), [100]);
  assert.deepEqual(budgetCrossings(2100, 2000, [80, 100], {}), [80, 100]);  // jumped past both in one bill
  assert.deepEqual(budgetCrossings(5000, 0, [80, 100], {}), []);            // no budget configured
});

test("views: payment.hold states, paymentSecured flag, next due time", () => {
  assert.deepEqual(holdView(null), { status: "none", amount: null });
  assert.deepEqual(holdView({ state: "scheduled", expectedCents: 9100, scheduledFor: "2027-01-12T18:00:00.000Z" }), { status: "scheduled", amount: 91, scheduledFor: "2027-01-12T18:00:00.000Z" });
  const held = { state: "held", heldAt: "x", holds: [{ status: "held", amountCents: 9100, expiresAt: "2027-01-17T18:00:00.000Z" }, { status: "held", amountCents: 2000, expiresAt: "2027-01-16T00:00:00.000Z" }] };
  assert.deepEqual(holdView(held), { status: "held", amount: 111, expiresAt: "2027-01-16T00:00:00.000Z", heldAt: "x" });
  assert.equal(holdView({ state: "failed", expectedCents: 9100, cancelAt: "c" }).status, "failed");
  assert.equal(holdView({ state: "released", releasedCents: 9100, releaseReason: "not_secured" }).reason, "not_secured");
  assert.equal(paymentSecured(held), true); assert.equal(paymentSecured({ state: "failed" }), false); assert.equal(paymentSecured(null), false);
  assert.equal(nextDue({ state: "failed", nextRetryAt: new Date(T0 + 6 * H).toISOString(), cancelAt: new Date(T0 + 2 * H).toISOString() }, null, null, PA), T0 + 2 * H);
  assert.equal(nextDue({ state: "scheduled", scheduledFor: new Date(T0).toISOString() }, { status: "failed_retryable", nextRetryAt: new Date(T0 - H).toISOString() }, null, PA), T0 - H);
  assert.equal(nextDue({ state: "captured" }, { status: "charged" }, null, PA), null);
  const v = paymentView({ payment: { status: "auth_failed", holdProblem: true, failureMessage: "insufficient funds", hold: { status: "failed", amount: 91 }, retry: { attempt: 1, nextAt: "n" } } }, true);
  assert.equal(v.status, "auth_failed"); assert.equal(v.failureMessage, "insufficient funds"); assert.equal(v.hold.status, "failed"); assert.deepEqual(v.retry, { attempt: 1, nextAt: "n" });
  assert.deepEqual(paymentView({}, true).hold, { status: "none", amount: null });
});

test("config: payments defaults carry preauth / retry / alerts (OFF), validated, typos refused", () => {
  assert.deepEqual(validateConfig("payments", DEFAULT_CONFIG.payments), []);
  assert.equal(DEFAULT_CONFIG.payments.preauth.enabled, false); assert.equal(DEFAULT_CONFIG.payments.retry.enabled, false);
  assert.equal(DEFAULT_CONFIG.payments.alerts.email, "support@carsido.com"); assert.equal(DEFAULT_CONFIG.payments.alerts.slackChannelId, null);
  const bad = (patch) => validatePayments({ ...PAYMENTS_DEFAULT, ...patch }).length > 0;
  assert.ok(bad({ preauth: { ...PREAUTH_DEFAULT, atBookingIfWithinDays: 8 } }));            // longer than a card hold lasts
  assert.ok(bad({ preauth: { ...PREAUTH_DEFAULT, cancelIfNoHoldHoursBefore: 60 } }));       // must be < hoursBefore
  assert.ok(bad({ retry: { enabled: true, scheduleHours: [24, 1] } }));                     // not increasing
  assert.ok(bad({ alerts: { ...ALERTS_DEFAULT, slackChannelId: "#service-ops" } }));         // needs the channel ID
  assert.ok(bad({ alerts: { ...ALERTS_DEFAULT, budgetThresholdsPct: [80, 120] } }));
  assert.ok(bad({ preauth: undefined }));
  assert.deepEqual(validateHoldConfig({ preauth: PA, retry: { enabled: true, scheduleHours: [1, 24, 72] }, alerts: { ...ALERTS_DEFAULT, slackChannelId: "C0CU6TP8SBX" } }), []);
});

test("alerts: text per kind (env tag off prod), Slack only with a channel id, email to support", async () => {
  assert.match(alertText("budget", { pct: 80, month: "2027-02", absorbedUsd: 1600, budgetUsd: 2000 }, "dev").subject, /^\[dev\] .*80%/);
  assert.match(alertText("budget", { pct: 100, month: "2027-02", absorbedUsd: 2000, budgetUsd: 2000, stopAbsorbing: true }, "prod").text, /stopped/);
  assert.match(alertText("failed_final", { requestId: "srq_1", amount: 91, attempts: 3 }, "dev").text, /NOT penalized/);
  const sent = [], posted = [];
  const ses = { send: async (c) => { sent.push(c.input); return { MessageId: "m1" }; } };
  class SendEmailCommand { constructor(i) { this.input = i; } }
  const fetchImpl = async (u, o) => { posted.push(JSON.parse(o.body)); return { status: 200, json: async () => ({ ok: true, ts: "1.2" }) }; };
  const send = makeOpsAlerts({ env: "dev", ses, SendEmailCommand, from: "noreply@zoooom.app", secretFor: async () => JSON.stringify({ botToken: "xoxb-test" }), fetchImpl, log: { log() {} } });
  const r1 = await send({ ...ALERTS_DEFAULT }, "preauth_cancel", { requestId: "srq_1", hoursBefore: 12 });
  assert.equal(r1.email.sent, true); assert.equal(r1.slack.reason, "no_channel"); assert.equal(posted.length, 0);
  assert.deepEqual(sent[0].Destination.ToAddresses, ["support@carsido.com"]);
  const r2 = await send({ ...ALERTS_DEFAULT, slackChannelId: "C0SERVICEOPS" }, "budget", { pct: 80, month: "2027-02", absorbedUsd: 1600, budgetUsd: 2000 });
  assert.equal(r2.slack.sent, true); assert.equal(posted[0].channel, "C0SERVICEOPS");
});

test("customer copy: hold / retry / cancel emails link to the appointment page, push text has no amounts", () => {
  for (const k of ["hold_failed", "hold_action", "payment_retry", "payment_failed_final", "cancelled_no_hold"]) {
    const m = renderPaymentEmail(k, { firstName: "Avery", total: 91, service: "oil change", nextAt: "2027-01-11T19:00:00Z", cancelAt: "2027-01-12T06:00:00Z" }, "dev");
    assert.ok(m && m.subject && m.html.includes("/dashboard/service/appointments"), k);
  }
  assert.match(renderPaymentEmail("hold_failed", { total: 91, service: "oil change", cancelAt: "2027-01-12T06:00:00Z" }, "dev").text, /cancelled at no cost/);
  for (const k of ["payment_card_problem", "payment_failed", "cancelled_no_payment"]) { const t = customerPushText(k); assert.ok(t.title && !/\$/.test(t.body), k); }
});

// ── store: holds end to end against fakes ──────────────────────────────────
function fakeDb() {
  const t = new Map();
  const keyOf = (n, k) => `${n}|${JSON.stringify(Object.entries(k).sort())}`;
  const pk = (n, item) => n.includes("ServicePayment") ? { pk: item.pk, sk: item.sk } : n.includes("Request") ? { requestId: item.requestId } : n.includes("Job") ? { jobId: item.jobId } : { mechanicUserId: item.mechanicUserId };
  const ccf = () => Object.assign(new Error("ccf"), { name: "ConditionalCheckFailedException" });
  const val = (cur, tok, n, v) => {
    tok = tok.trim();
    if (tok.startsWith(":")) return v[tok];
    const path = tok.split(".").map((p) => n[p] || p);
    return path.reduce((o, k) => (o == null ? undefined : o[k]), cur);
  };
  const cond = (expr, cur, n, v) => {
    if (!expr) return true;
    return expr.split(/\s+OR\s+/).some((orPart) => orPart.split(/\s+AND\s+/).every((p) => {
      p = p.trim();
      if (p.startsWith("(") && !p.startsWith("(#") && p.endsWith(")")) p = p.slice(1, -1);
      p = p.replace(/^\((?=[#\w])/, "").replace(/(?<=:\w+)\)$/, "");
      let m;
      if ((m = p.match(/^attribute_not_exists\((.+)\)$/))) return cur == null || val(cur, m[1], n, v) === undefined;
      if ((m = p.match(/^attribute_exists\((.+)\)$/))) return cur != null && val(cur, m[1], n, v) !== undefined;
      if ((m = p.match(/^NOT contains\((.+),\s*(.+)\)$/))) return !(val(cur, m[1], n, v) || []).includes(v[m[2].trim()]);
      if ((m = p.match(/^(.+?)\s+IN\s+\((.+)\)$/))) return m[2].split(",").map((x) => v[x.trim()]).includes(val(cur, m[1], n, v));
      if ((m = p.match(/^(.+?)\s*(<>|<=|>=|=|<|>)\s*(.+)$/))) {
        const a = val(cur || {}, m[1], n, v), b = val(cur || {}, m[3], n, v);
        return { "=": a === b, "<>": a !== b, "<": a < b, ">": a > b, "<=": a <= b, ">=": a >= b }[m[2]];
      }
      throw new Error(`fake cond: ${p}`);
    }));
  };
  const setPath = (obj, path, value) => { let o = obj; for (let i = 0; i < path.length - 1; i++) { o[path[i]] = o[path[i]] ?? {}; o = o[path[i]]; } o[path[path.length - 1]] = value; };
  const delPath = (obj, path) => { let o = obj; for (let i = 0; i < path.length - 1; i++) { o = o?.[path[i]]; } if (o) delete o[path[path.length - 1]]; };
  const ddb = { async send(c) {
    const i = c.input, kind = c.constructor.name;
    if (kind === "GetCommand") { const it = t.get(keyOf(i.TableName, i.Key)); return { Item: it ? structuredClone(it) : undefined }; }
    if (kind === "PutCommand") {
      const k = keyOf(i.TableName, pk(i.TableName, i.Item)); const cur = t.get(k);
      if (i.ConditionExpression && !cond(i.ConditionExpression, cur, i.ExpressionAttributeNames || {}, i.ExpressionAttributeValues || {})) throw ccf();
      t.set(k, structuredClone(i.Item)); return {};
    }
    if (kind === "DeleteCommand") { t.delete(keyOf(i.TableName, i.Key)); return {}; }
    if (kind === "UpdateCommand") {
      const k = keyOf(i.TableName, i.Key); const exists = t.get(k);
      const n = i.ExpressionAttributeNames || {}, v = i.ExpressionAttributeValues || {};
      if (i.ConditionExpression && !cond(i.ConditionExpression, exists, n, v)) throw ccf();
      const cur = structuredClone(exists || { ...i.Key });
      const ue = i.UpdateExpression;
      const add = ue.match(/^ADD (\w+) (:\w+)/); if (add) { cur[add[1]] = (cur[add[1]] || 0) + v[add[2]]; t.set(k, cur); return {}; }
      const setPart = (ue.match(/SET (.*?)(?= REMOVE |$)/s) || [])[1];
      const remPart = (ue.match(/REMOVE (.*)$/s) || [])[1];
      if (setPart) for (const part of setPart.split(/,\s*(?=[#\w.]+\s*=\s)/)) {
        const [lhs, ...r] = part.split(" = "); const rhs = r.join(" = ").trim();
        const path = lhs.trim().split(".").map((p) => n[p] || p);
        let value;
        let m;
        if ((m = rhs.match(/^list_append\(if_not_exists\(([#\w]+),\s*(:\w+)\),\s*(:\w+)\)$/))) value = [...(val(cur, m[1], n, v) ?? v[m[2]]), ...v[m[3]]];
        else if ((m = rhs.match(/^list_append\(([#\w]+),\s*(:\w+)\)$/))) value = [...(val(cur, m[1], n, v) || []), ...v[m[2]]];
        else if ((m = rhs.match(/^if_not_exists\(([#\w.]+),\s*(:\w+)\)(?:\s*\+\s*(:\w+))?$/))) { value = val(cur, m[1], n, v) ?? v[m[2]]; if (m[3]) value += v[m[3]]; }
        else value = v[rhs];
        setPath(cur, path, structuredClone(value));
      }
      if (remPart) for (const p of remPart.split(",")) delPath(cur, p.trim().split(".").map((x) => n[x] || x));
      t.set(k, cur); return {};
    }
    if (kind === "QueryCommand") {
      const v = i.ExpressionAttributeValues;
      return { Items: [...t.entries()].filter(([k]) => k.startsWith(`${i.TableName}|`)).map(([, x]) => structuredClone(x)).filter((x) => x.pk === v[":p"]
        && (!i.KeyConditionExpression.includes("begins_with") || x.sk.startsWith(v[":s"])) && (!i.KeyConditionExpression.includes("sk <=") || x.sk <= v[":s"])) };
    }
    return {};
  } };
  class C { constructor(i) { this.input = i; } }
  const cmd = { GetCommand: class GetCommand extends C {}, PutCommand: class PutCommand extends C {}, UpdateCommand: class UpdateCommand extends C {},
    QueryCommand: class QueryCommand extends C {}, DeleteCommand: class DeleteCommand extends C {} };
  const put = (table, item) => t.set(keyOf(table, pk(table, item)), structuredClone(item));
  const get = (table, key) => t.get(keyOf(table, key));
  return { ddb, cmd, t, put, get };
}

/** Stripe fake: PaymentIntents with manual capture, per-card behaviour (ok | insufficient | auth | chargefail). */
function fakeStripe(state) {
  const calls = [], pis = new Map();
  let n = 0;
  const cardErr = (code, decline, pi) => Object.assign(new Error(code), { name: "StripeError", code, declineCode: decline, paymentIntent: pi });
  const s = {
    calls, pis,
    async get(p, q, o) {
      calls.push(["GET", p, q, o]);
      if (p.endsWith("/payment_methods")) return { data: [{ id: "pm_plat", card: { brand: "visa", last4: state.card === "ok" ? "4242" : "0341", exp_month: 12, exp_year: 2030 } }] };
      if (p.startsWith("/v1/customers/")) return { id: "cus_1", invoice_settings: { default_payment_method: "pm_plat" } };
      if (p.startsWith("/v1/payment_intents/")) return pis.get(p.split("/")[3]);
      return {};
    },
    async post(p, b, o = {}) {
      calls.push(["POST", p, b, o]);
      if (p === "/v1/tax/calculations") return { id: "taxcalc_1", tax_amount_exclusive: 0, tax_breakdown: [{ taxability_reason: "product_exempt" }] };
      if (p === "/v1/payment_methods") return { id: `pm_clone_${++n}` };
      if (p === "/v1/payment_intents") {
        const id = `pi_${++n}`;
        const base = { id, amount: b.amount, application_fee_amount: b.application_fee_amount, metadata: b.metadata, created: Math.floor(state.now / 1000), capture_method: b.capture_method || "automatic" };
        if (state.card === "insufficient") { const pi = { ...base, status: "requires_payment_method" }; pis.set(id, pi); throw cardErr("card_declined", "insufficient_funds", pi); }
        if (state.card === "chargefail") { const pi = { ...base, status: "requires_payment_method" }; pis.set(id, pi); throw cardErr("card_declined", "card_declined", pi); }
        if (state.card === "auth") { const pi = { ...base, status: "requires_payment_method" }; pis.set(id, pi); throw cardErr("authentication_required", "authentication_required", pi); }
        const pi = b.capture_method === "manual"
          ? { ...base, status: "requires_capture", amount_capturable: b.amount, latest_charge: { payment_method_details: { card: { capture_before: Math.floor((state.now + 7 * D) / 1000) } } } }
          : { ...base, status: "succeeded", amount_received: b.amount };
        pis.set(id, pi); return pi;
      }
      const cap = p.match(/^\/v1\/payment_intents\/(pi_\d+)\/capture$/);
      if (cap) {
        const pi = pis.get(cap[1]);
        if (pi.status !== "requires_capture") throw cardErr("payment_intent_unexpected_state");
        assert.ok(b.amount_to_capture <= pi.amount, "capture must be <= authorized");
        Object.assign(pi, { status: "succeeded", amount_received: b.amount_to_capture, application_fee_amount: b.application_fee_amount });
        return pi;
      }
      const can = p.match(/^\/v1\/payment_intents\/(pi_\d+)\/cancel$/);
      if (can) { const pi = pis.get(can[1]); pi.status = "canceled"; return pi; }
      const conf = p.match(/^\/v1\/payment_intents\/(pi_\d+)\/confirm$/);
      if (conf) {
        const pi = pis.get(conf[1]);
        if (b.return_url) { pi.status = "requires_action"; pi.next_action = { redirect_to_url: { url: "https://hooks.stripe.com/3ds" } }; return pi; }
        if (state.card === "ok") { Object.assign(pi, { status: "succeeded", amount_received: pi.amount }); return pi; }
        throw cardErr("card_declined", "card_declined", pi);
      }
      if (p === "/v1/transfers") return { id: "tr_1", amount: b.amount };
      if (p.startsWith("/v1/tax/transactions")) return { id: "tax_tx_1" };
      if (p === "/v1/refunds") return { id: `re_${++n}`, amount: b.amount, status: "succeeded" };
      return { id: "x" };
    },
  };
  return s;
}

const TB = { env: "dev", payment: "CarsidoServicePayment_dev", request: "CarsidoMechanicRequest_dev", profile: "CarsidoMechanicProfile_dev", job: "CarsidoMechanicJob_dev", voucher: "V" };
const LINES = [{ label: "Oil change", kind: "labor", amount: 60 }, { label: "Trip fee", kind: "trip", amount: 25 }];

function setup({ card = "ok", startInHours = 30, payments = {}, fees } = {}) {
  const db = fakeDb();
  const state = { card, now: T0 };
  const stripe = fakeStripe(state);
  const emails = [], pushes = [], mpush = [], alerts = [], ended = [];
  const cfgs = {
    payments: { value: { ...PAYMENTS_DEFAULT, enabled: true, preauth: { ...PA }, retry: { enabled: true, scheduleHours: [1, 24, 72] }, alerts: { ...ALERTS_DEFAULT }, ...payments }, version: 2 },
    customerFees: fees || { value: { ...(DEFAULT_CONFIG.customerFees.value || DEFAULT_CONFIG.customerFees) }, version: 1 },
    plans: { value: DEFAULT_CONFIG.plans, version: 1 }, cancellationPolicy: { value: DEFAULT_CONFIG.cancellationPolicy, version: 1 },
  };
  const profile = { mechanicUserId: "m1", serviceState: "CA", joinedAt: "2026-01-01T00:00:00Z", plan: { tier: "pro" }, contactEmail: "m@e2e.carsido.com",
    stripeConnect: { accountId: "acct_m1", chargesEnabled: true } };
  const startAt = new Date(T0 + startInHours * H).toISOString();
  db.put(TB.payment, { pk: "cust#c1", sk: "stripe", stripeCustomerId: "cus_1", defaultPaymentMethodId: "pm_plat" });
  db.put(TB.request, { requestId: "srq_1", kind: "service", status: "booked", customerUserId: "c1", customerEmail: "a@e2e.carsido.com", customerFirstName: "Avery", jobId: "job_1", mechanicUserId: "m1",
    draft: { zip: "94107", serviceTypes: ["oil_change"], vehicle: { year: 2019, make: "Honda", model: "Civic" } }, privateAddress: { address: "1 Test St" },
    pricing: { lines: [...LINES], subtotal: 85, total: 85 } });
  db.put(TB.job, { jobId: "job_1", requestId: "srq_1", kind: "service", status: "booked", mechanicUserId: "m1", startAt, endAt: new Date(Date.parse(startAt) + H).toISOString(), timeline: [] });
  const pay = makePayments({ ddb: db.ddb, T: TB, cmd: db.cmd, loadAll: async (ks) => Object.fromEntries(ks.map((k) => [k, cfgs[k]])), getProfile: async () => profile,
    stripeFor: () => stripe, secretFor: async () => "whsec", sendEmail: async (k, to, p) => { emails.push([k, to, p]); }, lookupZip: () => ({ state: "CA" }), quoteIdFor: () => "q",
    notifyCustomer: async (id, kind) => { pushes.push(kind); }, pushMechanic: async (id, kind, p) => { mpush.push([id, kind, p]); },
    opsAlert: async (cfg, kind, data) => { alerts.push([kind, data]); return { email: { sent: true }, slack: { sent: false, reason: "no_channel" } }; },
    onRequestEnded: async (row, status) => { ended.push(status); }, log: { warn() {}, log() {} } });
  const row = () => db.get(TB.request, { requestId: "srq_1" });
  const job = () => db.get(TB.job, { jobId: "job_1" });
  const pre = () => db.get(TB.payment, { pk: "req#srq_1", sk: "preauth" });
  const pisOf = (pred = () => true) => stripe.calls.filter((c) => c[1] === "/v1/payment_intents" && pred(c[2]));
  return { db, state, stripe, pay, emails, pushes, mpush, alerts, ended, cfgs, row, job, pre, pisOf, startAt };
}

test("store: booked within 5 days -> manual-capture hold on the mechanic's account; job shows paymentSecured; completion captures <= hold, fee on capture", async () => {
  const s = setup({ card: "ok", startInHours: 30 });
  await s.pay.onBooked(s.row(), s.job(), T0);
  const r = await s.pay.holds.onBooked(s.row(), s.job(), T0);
  assert.equal(r.status, "held");
  const [hold] = s.pisOf((b) => b.capture_method === "manual");
  assert.equal(hold[3].account, "acct_m1"); assert.equal(hold[2].off_session, true); assert.equal(hold[2].metadata.kind, "hold");
  assert.equal(typeof hold[2].application_fee_amount, "number");                       // always explicit
  assert.equal(s.row().payment.hold.status, "held"); assert.equal(s.row().payment.status, "authorized"); assert.equal(s.job().paymentSecured, true);
  const heldCents = hold[2].amount;
  s.db.put(TB.job, { ...s.job(), status: "completed" });
  const c = await s.pay.chargeOnComplete({ ...s.job(), status: "completed" }, T0 + 31 * H);
  assert.equal(c.status, "charged");
  const caps = s.stripe.calls.filter((x) => /\/capture$/.test(x[1]));
  assert.equal(caps.length, 1); assert.ok(caps[0][2].amount_to_capture <= heldCents); assert.equal(typeof caps[0][2].application_fee_amount, "number");
  assert.equal(s.pisOf((b) => b.capture_method !== "manual").length, 0);              // no second, off-session charge
  assert.equal(s.row().payment.status, "charged"); assert.equal(s.row().payment.hold.status, "captured");
  assert.ok(s.emails.some((e) => e[0] === "receipt"));
});

test("store: visit 9 days out -> hold scheduled for 48 h before; the sweep places it then", async () => {
  const s = setup({ startInHours: 9 * 24 });
  const r = await s.pay.holds.onBooked(s.row(), s.job(), T0);
  assert.equal(r.status, "scheduled"); assert.equal(r.scheduledFor, new Date(T0 + 7 * D).toISOString());
  assert.equal(s.row().payment.hold.status, "scheduled"); assert.equal(s.job().paymentSecured, false);
  assert.equal(s.pisOf().length, 0);
  const due = await s.db.ddb.send(new s.db.cmd.QueryCommand({ TableName: TB.payment, KeyConditionExpression: "pk = :p AND sk <= :s", ExpressionAttributeValues: { ":p": "due", ":s": `${new Date(T0 + 8 * D).toISOString()}~` } }));
  assert.equal(due.Items.length, 1);
  await s.pay.holds.sweep(T0 + 6 * D, { only: ["srq_1"] });
  assert.equal(s.pre().state, "scheduled");                                           // not yet
  s.state.now = T0 + 7 * D + 60000;
  await s.pay.holds.sweep(T0 + 7 * D + 60000);                                         // via the due index
  assert.equal(s.pre().state, "held"); assert.equal(s.job().paymentSecured, true);
});

test("store: insufficient funds -> auth_failed, customer told (email + push); card update retries -> held", async () => {
  const s = setup({ card: "insufficient", startInHours: 30 });
  const r = await s.pay.holds.onBooked(s.row(), s.job(), T0);
  assert.equal(r.status, "auth_failed");
  assert.equal(s.row().payment.status, "auth_failed"); assert.equal(s.row().payment.holdProblem, true); assert.equal(s.row().payment.failureMessage, "insufficient funds");
  assert.equal(s.row().payment.hold.status, "failed"); assert.equal(s.pre().cancelAt, new Date(T0 + 18 * H).toISOString());
  assert.ok(s.emails.some((e) => e[0] === "hold_failed")); assert.ok(s.pushes.includes("payment_card_problem"));
  assert.equal(s.db.get(TB.payment, { pk: "cust#c1", sk: "holdfail#srq_1" })?.requestId, "srq_1");
  s.state.card = "ok";
  const again = await s.pay.holds.onCardChanged("c1", T0 + H);
  assert.equal(again[0].status, "held");
  assert.equal(s.row().payment.status, "authorized"); assert.equal(s.row().payment.holdProblem, undefined); assert.equal(s.job().paymentSecured, true);
  assert.equal(s.db.get(TB.payment, { pk: "cust#c1", sk: "holdfail#srq_1" }), undefined);
  // the failed first PaymentIntent was cancelled, not left dangling
  assert.ok(s.stripe.calls.some((x) => /\/cancel$/.test(x[1])));
});

test("store: 3-D Secure card -> requires_action with a hosted link; holdAction gives Stripe.js the client secret", async () => {
  const s = setup({ card: "auth", startInHours: 30 });
  const r = await s.pay.holds.onBooked(s.row(), s.job(), T0);
  assert.equal(r.status, "requires_action");
  assert.equal(s.row().payment.status, "requires_action"); assert.equal(s.row().payment.actionUrl, "https://hooks.stripe.com/3ds");
  assert.ok(s.pushes.includes("payment_action_required"));
  const pi = s.stripe.pis.get(s.pre().holds.find((h) => h.status === "requires_action").id);
  pi.client_secret = "pi_x_secret"; pi.status = "requires_action";
  const a = await s.pay.holds.holdAction({ value: { publishableKey: "pk_test_x" } }, "c1", "srq_1");
  assert.equal(a.clientSecret, "pi_x_secret"); assert.equal(a.stripeAccount, "acct_m1");
  pi.status = "requires_capture";                                                     // customer confirmed in the browser
  const b = await s.pay.holds.holdAction({ value: { publishableKey: "pk_test_x" } }, "c1", "srq_1");
  assert.equal(b.status, "authorized"); assert.equal(s.pre().state, "held"); assert.equal(s.row().payment.status, "authorized");
});

test("store: still no hold 12 h before -> free cancel by the system: no fee, no offense, mechanic told, staff alerted", async () => {
  const s = setup({ card: "insufficient", startInHours: 30 });
  await s.pay.holds.onBooked(s.row(), s.job(), T0);
  await s.pay.holds.sweep(T0 + 6 * H + 1, { only: ["srq_1"] });                        // retry every 6 h: still failing
  assert.equal(s.row().status, "booked");
  await s.pay.holds.sweep(T0 + 18 * H, { only: ["srq_1"] });                           // the 12 h line
  assert.equal(s.row().status, "cancelled"); assert.equal(s.row().cancelledBy, "system"); assert.equal(s.row().cancelReason, "payment_not_secured");
  assert.equal(s.job().status, "cancelled"); assert.equal(s.job().paymentSecured, false);
  assert.deepEqual(s.ended, ["cancelled"]);                                            // voucher released / reminders off
  assert.equal(s.row().lateFee, undefined); assert.equal(s.row().payment.lateFee, undefined);
  assert.equal(s.row().payment.hold.status, "released"); assert.equal(s.row().payment.hold.reason, "not_secured");
  assert.ok(s.mpush.some((m) => m[1] === "job_cancelled_payment")); assert.ok(s.emails.some((e) => e[0] === "mechanic_cancelled_no_hold"));
  assert.ok(s.emails.some((e) => e[0] === "cancelled_no_hold")); assert.ok(s.pushes.includes("cancelled_no_payment"));
  assert.deepEqual(s.alerts.map((a) => a[0]), ["preauth_cancel"]);
});

test("store: approved extra work gets its own manual-capture hold for the delta; both captured at completion", async () => {
  const s = setup({ card: "ok", startInHours: 30 });
  await s.pay.holds.onBooked(s.row(), s.job(), T0);
  const primary = s.pisOf((b) => b.capture_method === "manual")[0][2].amount;
  s.db.put(TB.request, { ...s.row(), pricing: { lines: [...LINES, { label: "Brake pads", kind: "parts", amount: 40 }], subtotal: 125, total: 125 } });
  const d = await s.pay.holds.onChangeApproved("srq_1", T0 + 2 * H);
  assert.equal(d.status, "held");
  const holds = s.pisOf((b) => b.capture_method === "manual");
  assert.equal(holds.length, 2); assert.equal(holds[1][2].metadata.holdKind, "delta"); assert.equal(holds[1][2].amount, d.deltaCents);
  s.db.put(TB.job, { ...s.job(), status: "completed" });
  const c = await s.pay.chargeOnComplete({ ...s.job(), status: "completed" }, T0 + 31 * H);
  assert.equal(c.status, "charged");
  const caps = s.stripe.calls.filter((x) => /\/capture$/.test(x[1]));
  assert.equal(caps.length, 2); assert.equal(caps[0][2].amount_to_capture, primary);
  const charge = s.db.get(TB.payment, { pk: "req#srq_1", sk: "charge" });
  assert.equal(charge.parts.length, 2); assert.equal(charge.amountCents, primary + d.deltaCents);
  assert.equal(s.row().payment.amount, (primary + d.deltaCents) / 100);
  // staff refund spans both PaymentIntents
  const rf = await s.pay.staffRefund({ requestId: "srq_1", note: "all", by: "staff:e2e@carsido.com" }, T0 + 40 * H);
  assert.equal(rf.ok, true); assert.equal(rf.refundIds.length, 2);
  assert.deepEqual(s.stripe.calls.filter((x) => x[1] === "/v1/refunds").map((x) => x[2].payment_intent), [caps[0][1].split("/")[3], caps[1][1].split("/")[3]]);
});

test("store: late cancel captures the fee FROM the hold (partial capture, app fee 0), no new PaymentIntent", async () => {
  const s = setup({ card: "ok", startInHours: 10 });
  await s.pay.holds.onBooked(s.row(), s.job(), T0);
  const held = s.pisOf((b) => b.capture_method === "manual")[0][2].amount;
  await s.pay.holds.onRequestEnded("srq_1", "cancelled", T0 + H);                     // grace: the hold stays for the fee
  assert.ok(s.pre().releaseAt);
  const r = await s.pay.chargeLateFee("srq_1", "late_cancel", T0 + H);
  assert.equal(r.status, "charged"); assert.equal(r.amount, 42.5);                      // 50% of $85
  const caps = s.stripe.calls.filter((x) => /\/capture$/.test(x[1]));
  assert.equal(caps.length, 1); assert.equal(caps[0][2].amount_to_capture, 4250); assert.equal(caps[0][2].application_fee_amount, 0);
  assert.ok(4250 < held);
  assert.equal(s.pisOf().length, 1);                                                   // only the hold
  assert.equal(s.row().payment.lateFee.status, "charged"); assert.equal(s.row().payment.lateFee.fromHold, true);
  assert.equal(s.row().payment.hold.status, "captured");
});

test("store: free cancel releases the hold (PaymentIntent cancelled)", async () => {
  const s = setup({ card: "ok", startInHours: 40 });
  await s.pay.holds.onBooked(s.row(), s.job(), T0);
  s.db.put(TB.request, { ...s.row(), status: "cancelled" });
  const r = await s.pay.holds.release("srq_1", "customer_cancel", T0 + H);
  assert.equal(r.released, 1); assert.equal(s.row().payment.hold.status, "released");
  assert.equal([...s.stripe.pis.values()][0].status, "canceled");
});

test("store: reschedule: held + new time 9 days out -> hold released and re-scheduled for 48 h before", async () => {
  const s = setup({ card: "ok", startInHours: 30 });
  await s.pay.holds.onBooked(s.row(), s.job(), T0);
  s.db.put(TB.job, { ...s.job(), startAt: new Date(T0 + 9 * D).toISOString() });
  const r = await s.pay.holds.onRescheduled("srq_1", T0 + H);
  assert.equal(r.status, "scheduled"); assert.equal(r.scheduledFor, new Date(T0 + 7 * D).toISOString());
  assert.equal(s.row().payment.hold.status, "scheduled"); assert.equal(s.job().paymentSecured, false);
  assert.equal([...s.stripe.pis.values()][0].status, "canceled");
});

test("store: re-authorize a hold before it lapses when the visit moved later", async () => {
  const s = setup({ card: "ok", startInHours: 30 });
  await s.pay.holds.onBooked(s.row(), s.job(), T0);
  const first = s.pre().holds[0].id;
  s.db.put(TB.job, { ...s.job(), startAt: new Date(T0 + 6.9 * D).toISOString(), endAt: new Date(T0 + 6.95 * D).toISOString() });
  await s.db.ddb.send(new s.db.cmd.UpdateCommand({ TableName: TB.payment, Key: { pk: "req#srq_1", sk: "preauth" }, UpdateExpression: "SET startAt = :s", ExpressionAttributeValues: { ":s": s.job().startAt } }));
  s.state.now = T0 + 6.2 * D;
  await s.pay.holds.sweep(T0 + 6.2 * D, { only: ["srq_1"] });
  const p = s.pre();
  assert.equal(p.holds.find((h) => h.id === first).status, "released");
  assert.equal(p.holds.filter((h) => h.status === "held").length, 1); assert.notEqual(p.holds.find((h) => h.status === "held").id, first);
  assert.equal(p.state, "held");
});

test("store: failed charge retried at +1 h / +24 h / +72 h with a fresh clone, then failed_final + staff alert; standing untouched", async () => {
  const s = setup({ card: "chargefail", startInHours: 30, payments: { preauth: { ...PA, enabled: false } } }); // no hold: plain off-session charge
  s.db.put(TB.job, { ...s.job(), status: "completed" });
  const c = await s.pay.chargeOnComplete({ ...s.job(), status: "completed" }, T0);
  assert.equal(c.status, "failed");
  assert.equal(s.row().payment.retry.attempt, 0); assert.equal(s.row().payment.retry.nextAt, new Date(T0 + H).toISOString());
  assert.ok(s.emails.some((e) => e[0] === "payment_retry")); assert.ok(s.pushes.includes("payment_failed"));
  const clones0 = s.stripe.calls.filter((x) => x[1] === "/v1/payment_methods").length;
  await s.pay.holds.sweep(T0 + 30 * 60000, { only: ["srq_1"] });                     // not due yet
  assert.equal(s.row().payment.retry.attempt, 0);
  for (const [h, nextH] of [[1, 24], [24, 72]]) {
    await s.pay.holds.sweep(T0 + h * H, { only: ["srq_1"] });
    assert.equal(s.row().payment.status, "failed"); assert.equal(s.row().payment.retry.nextAt, new Date(T0 + nextH * H).toISOString());
  }
  assert.ok(s.stripe.calls.filter((x) => x[1] === "/v1/payment_methods").length >= clones0 + 2); // fresh clone each attempt
  await s.pay.holds.sweep(T0 + 72 * H, { only: ["srq_1"] });
  assert.equal(s.row().payment.status, "failed_final"); assert.ok(!s.row().payment.retry.nextAt); assert.equal(s.row().payment.retry.attempt, 3);
  assert.deepEqual(s.alerts.map((a) => a[0]), ["failed_final"]); assert.ok(s.emails.some((e) => e[0] === "payment_failed_final"));
  await s.pay.holds.sweep(T0 + 200 * H, { only: ["srq_1"] });                         // nothing more, no second alert
  assert.equal(s.alerts.length, 1);
  // customer fixes the card and taps Try again (failed_final is retryable by the customer)
  s.state.card = "ok";
  const rr = await s.pay.customerHttp("POST", { userId: "c1" }, { action: "retry", requestId: "srq_1" });
  assert.equal(rr.payment.status, "charged");
});

test("store: budget alert at 80% and 100%, once per month each; at 100% bills stop absorbing unless config says otherwise", async () => {
  const fees = { value: { ...(DEFAULT_CONFIG.customerFees.value || DEFAULT_CONFIG.customerFees), absorb: { enabled: true, startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-03-01T00:00:00Z",
    bookingFee: true, cardFee: true, tax: false, perJobCapUsd: 25, monthlyBudgetUsd: 100 } }, version: 1 };
  const s = setup({ fees });
  const a1 = await s.pay.holds.checkBudget("2027-01", T0, { injectAbsorbedUsd: 81 });
  const a2 = await s.pay.holds.checkBudget("2027-01", T0, { injectAbsorbedUsd: 90 });
  const a3 = await s.pay.holds.checkBudget("2027-01", T0, { injectAbsorbedUsd: 100 });
  const a4 = await s.pay.holds.checkBudget("2027-01", T0, { injectAbsorbedUsd: 140 });
  assert.deepEqual([a1.alerted, a2.alerted, a3.alerted, a4.alerted], [[80], [], [100], []]);
  assert.deepEqual(s.alerts.map((a) => [a[0], a[1].pct]), [["budget", 80], ["budget", 100]]);
  const feb = await s.pay.holds.checkBudget("2027-02", T0, { injectAbsorbedUsd: 85 });  // new month alerts again
  assert.deepEqual(feb.alerted, [80]);
  // at 100%: normal fees on the bill
  const bill = await s.pay.buildBill({ row: s.row(), serviceLines: LINES, voucherUsd: 0, mechanicUserId: "m1", stage: "estimate", estimate: true, now: T0 });
  assert.ok(!bill.lines.some((l) => l.coveredByCarsido));
  s.cfgs.payments.value.alerts = { ...ALERTS_DEFAULT, stopAbsorbingAtBudget: false };
  const keep = await s.pay.buildBill({ row: s.row(), serviceLines: LINES, voucherUsd: 0, mechanicUserId: "m1", stage: "estimate", estimate: true, now: T0 });
  assert.ok(keep.lines.some((l) => l.coveredByCarsido));
});

test("store: a completed job whose charge capture already happened never double-captures on retry", async () => {
  const s = setup({ card: "ok", startInHours: 30 });
  await s.pay.holds.onBooked(s.row(), s.job(), T0);
  s.db.put(TB.request, { ...s.row(), pricing: { lines: [...LINES, { label: "Big repair", kind: "parts", amount: 400 }], subtotal: 485, total: 485 } }); // above the hold, no delta hold
  s.db.put(TB.job, { ...s.job(), status: "completed" });
  s.state.card = "chargefail";                                                        // the rest above the hold fails off-session
  const c = await s.pay.chargeOnComplete({ ...s.job(), status: "completed" }, T0 + 31 * H);
  assert.equal(c.status, "failed");
  const capsBefore = s.stripe.calls.filter((x) => /\/capture$/.test(x[1])).length;
  assert.equal(capsBefore, 1);
  s.state.card = "ok";
  await s.pay.holds.sweep(T0 + 32 * H, { only: ["srq_1"] });
  assert.equal(s.stripe.calls.filter((x) => /\/capture$/.test(x[1])).length, 1);      // not captured again
  assert.equal(s.row().payment.status, "charged");
  const charge = s.db.get(TB.payment, { pk: "req#srq_1", sk: "charge" });
  assert.equal(charge.parts.length, 2); assert.equal(charge.amountCents, charge.parts.reduce((x, p) => x + p.cents, 0));
});
