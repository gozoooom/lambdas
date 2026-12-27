/**
 * Payments I/O for customer service requests (Dec 24 2026, DEV, Stripe TEST mode).
 * Rules + fee math: payments.mjs. Stripe REST: stripeClient.mjs. Contract: ROUND3-CONTRACT.md (A).
 *
 * STORAGE  CarsidoServicePayment_{env}  (pk, sk)
 *   cust#<customerUserId> / stripe        platform Customer id + default card summary (brand/last4/exp only)
 *   req#<requestId>       / charge        the ONE service charge per request (claimed under attribute_not_exists)
 *   req#<requestId>       / latefee       the ONE late-cancel / no-show fee per request
 *   req#<requestId>       / evt#<iso>#<k> append-only audit (charged, failed, refund by staff:<email> + note, ...)
 *   budget                / <YYYY-MM>     what Carsido absorbed this month (customerFees.absorb.monthlyBudgetUsd)
 *   whevt                 / <event id>    webhook de-duplication (ttl 30 days)
 *   fixture               / connect       DEV ONLY: the shared, fully onboarded TEST connected account for e2e
 * The request row (CarsidoMechanicRequest_{env}) carries `bill` (current), `bills.{booking,completion}`,
 * `quoteBills.<quoteId>`, `payment` {status, amount, paymentIntentId, ..., lateFee} and `paymentRev`.
 * The mechanic profile carries `stripeConnect` {accountId, chargesEnabled, payoutsEnabled, detailsSubmitted,
 * requirementsDue, taxReady, updatedAt}.
 *
 * IDEMPOTENCY. Every Stripe POST carries an Idempotency-Key derived from env + requestId (+ attempt);
 * the DynamoDB claim rows make sure only one flow per request ever creates a PaymentIntent.
 */
import { createHmac } from "node:crypto";
import {
  computeBill, billView, taxLineItems, serviceLinesOf, lateFeeCents, paymentView, piStatus, verifyStripeSignature,
  allowedReturnUrl, connectView, toCents, toUsd, weekStartMs, mechanicNetUsd, payoutView, EARNED_STATUSES,
} from "./payments.mjs";
import { effectivePlan } from "./plans.mjs";
import { voucherDecision } from "./serviceRequests.mjs";
import { SITE } from "./serviceEmail.mjs";
import { makeHolds } from "./paymentsHolds.mjs";
import { alertsCfg } from "./preauth.mjs";

const iso = (t) => new Date(t).toISOString();
const str = (v, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : undefined);
const err = (http, error, extra = {}) => ({ http, error, ...extra });
const ccf = (e) => e?.name === "ConditionalCheckFailedException";
const hmacHex = (secret, s) => createHmac("sha256", secret).update(s, "utf8").digest("hex");
// 4242 | 4000 0025 0000 3155 (3-D Secure, attached without setup) | 3155 via setup | 4000 0000 0000 0341 (attaches, charges fail)
// | 4000 0000 0000 9995 (insufficient funds, attached without setup)
const TEST_CARDS = { visa: "pm_card_visa", auth_required: "pm_card_authenticationRequired", auth_on_setup: "pm_card_authenticationRequiredOnSetup", decline: "pm_card_chargeCustomerFail",
  insufficient_funds: "pm_card_chargeDeclinedInsufficientFunds" };
const ATTACH_ONLY = new Set(["auth_required", "insufficient_funds"]);

export function makePayments({ ddb, T, cmd, loadAll, getProfile, stripeFor, secretFor, sendEmail, lookupZip, quoteIdFor, notifyCustomer = null,
  pushMechanic = null, opsAlert = null, onRequestEnded = null, log = console }) {
  const { GetCommand, PutCommand, UpdateCommand, QueryCommand } = cmd;
  const env = T.env;
  let holds; // Round 5 (paymentsHolds.mjs), built at the end with this module's helpers

  // ── config ──────────────────────────────────────────────────────────────
  async function cfg() {
    try { return (await loadAll(["payments"])).payments; } catch (e) { if (e.code === "config_missing") return null; throw e; }
  }
  async function on() { const c = await cfg(); return c && c.value.enabled ? c : null; }
  const stripe = (c) => stripeFor(c.value.mode);

  // ── rows ────────────────────────────────────────────────────────────────
  const getP = async (pk, sk) => (await ddb.send(new GetCommand({ TableName: T.payment, Key: { pk, sk } }))).Item || null;
  const putP = (item, cond) => ddb.send(new PutCommand({ TableName: T.payment, Item: item, ...(cond ? { ConditionExpression: cond } : {}) }));
  const mergeP = async (pk, sk, fields) => putP({ ...((await getP(pk, sk)) || {}), ...fields, pk, sk });
  const audit = (requestId, kind, data, now) => putP({ pk: `req#${requestId}`, sk: `evt#${iso(now)}#${kind}#${Math.random().toString(36).slice(2, 6)}`, kind, at: iso(now), ...data })
    .catch((e) => log.warn("payments audit", e.message));
  const getRow = async (requestId) => requestId ? (await ddb.send(new GetCommand({ TableName: T.request, Key: { requestId } }))).Item || null : null;

  /** Merge into the request's `payment` map under an optimistic lock (paymentRev). */
  async function setPayment(requestId, patch, { extraSet = {}, onlyIf } = {}) {
    for (let i = 0; i < 4; i++) {
      const row = await getRow(requestId);
      if (!row) return null;
      const cur = row.payment || {};
      if (onlyIf && !onlyIf(cur, row)) return { skipped: true, payment: cur };
      const next = typeof patch === "function" ? patch(cur, row) : { ...cur, ...patch };
      const rev = row.paymentRev || 0;
      const names = { "#p": "payment", "#r": "paymentRev", "#u": "updatedAt" };
      const vals = { ":p": next, ":r": rev + 1, ":rev": rev, ":u": new Date().toISOString() };
      let set = "#p = :p, #r = :r, #u = :u";
      for (const [k, v] of Object.entries(extraSet)) { names[`#x_${k}`] = k; vals[`:x_${k}`] = v; set += `, #x_${k} = :x_${k}`; }
      try {
        await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId }, UpdateExpression: `SET ${set}`,
          ConditionExpression: rev ? "#r = :rev" : "attribute_not_exists(#r) OR #r = :rev", ExpressionAttributeNames: names, ExpressionAttributeValues: vals }));
        return { payment: next };
      } catch (e) { if (!ccf(e)) throw e; }
    }
    throw Object.assign(new Error("payment state busy"), { code: "payment_busy", status: 409 });
  }
  async function setRequest(requestId, set) {
    const names = {}, vals = {}, parts = [];
    for (const [k, v] of Object.entries(set)) { names[`#${k}`] = k; vals[`:${k}`] = v; parts.push(`#${k} = :${k}`); }
    await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId }, UpdateExpression: `SET ${parts.join(", ")}`, ExpressionAttributeNames: names, ExpressionAttributeValues: vals }));
  }

  // ── customers + cards (PLATFORM account) ───────────────────────────────
  async function customerRow(customerUserId) { return getP(`cust#${customerUserId}`, "stripe"); }
  async function ensureCustomer(c, customerUserId, email) {
    const row = await customerRow(customerUserId);
    if (row?.stripeCustomerId) return row;
    const cus = await stripe(c).post("/v1/customers", { email: email || undefined, metadata: { carsidoUserId: customerUserId, env, app: "carsido-service" } },
      { idempotencyKey: `carsido-cus-${env}-${customerUserId}` });
    const item = { pk: `cust#${customerUserId}`, sk: "stripe", stripeCustomerId: cus.id, createdAt: new Date().toISOString() };
    try { await putP(item, "attribute_not_exists(pk)"); return item; } catch (e) { if (ccf(e)) return customerRow(customerUserId); throw e; }
  }
  const cardOf = (pm) => pm?.card ? { brand: pm.card.brand, last4: pm.card.last4, expMonth: pm.card.exp_month, expYear: pm.card.exp_year } : null;

  /** Cards from Stripe; keeps the default + summary on our row so gates need no Stripe call. */
  async function listCards(c, customerUserId) {
    const row = await customerRow(customerUserId);
    if (!row?.stripeCustomerId) return { cards: [], defaultId: null };
    const s = stripe(c);
    const [cus, pms] = await Promise.all([s.get(`/v1/customers/${row.stripeCustomerId}`), s.get(`/v1/customers/${row.stripeCustomerId}/payment_methods`, { type: "card", limit: 20 })]);
    const list = pms.data || [];
    let def = typeof cus.invoice_settings?.default_payment_method === "string" ? cus.invoice_settings.default_payment_method : cus.invoice_settings?.default_payment_method?.id;
    if (!list.some((p) => p.id === def)) def = list[0]?.id || null; // newest card becomes the default
    if (def && def !== (typeof cus.invoice_settings?.default_payment_method === "string" ? cus.invoice_settings.default_payment_method : null)) {
      await s.post(`/v1/customers/${row.stripeCustomerId}`, { invoice_settings: { default_payment_method: def } });
    }
    const dpm = list.find((p) => p.id === def);
    await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: row.pk, sk: "stripe" }, UpdateExpression: "SET defaultPaymentMethodId = :d, defaultCard = :c, cardsCheckedAt = :n",
      ExpressionAttributeValues: { ":d": def, ":c": cardOf(dpm), ":n": new Date().toISOString() } }));
    return { cards: list.map((p) => ({ id: p.id, ...cardOf(p), isDefault: p.id === def })), defaultId: def, stripeCustomerId: row.stripeCustomerId, defaultCard: cardOf(dpm) };
  }

  /** Has a saved card? Our row first; ask Stripe only when the row says no (a card saved in the browser). */
  async function hasCard(c, customerUserId) {
    const row = await customerRow(customerUserId);
    if (!row?.stripeCustomerId) return false;
    if (row.defaultPaymentMethodId) return true;
    return !!(await listCards(c, customerUserId)).defaultId;
  }

  async function ownedPm(c, customerUserId, pmId) {
    const row = await customerRow(customerUserId);
    if (!row?.stripeCustomerId || !/^pm_[A-Za-z0-9]+$/.test(pmId || "")) return null;
    const pm = await stripe(c).get(`/v1/payment_methods/${pmId}`).catch(() => null);
    return pm && pm.customer === row.stripeCustomerId ? { pm, row } : null;
  }

  async function customerHttp(method, caller, b) {
    const c = await on();
    if (!c) return err(409, "payments_disabled");
    const action = method === "GET" ? "cards" : str(b.action, 40);
    if (action === "setup-intent") {
      const row = await ensureCustomer(c, caller.userId, caller.email);
      const si = await stripe(c).post("/v1/setup_intents", { customer: row.stripeCustomerId, usage: "off_session", payment_method_types: ["card"],
        metadata: { carsidoUserId: caller.userId, env } });
      return { http: 200, clientSecret: si.client_secret, setupIntentId: si.id, publishableKey: c.value.publishableKey || null };
    }
    if (action === "cards") {
      const r = await listCards(c, caller.userId);
      // A card saved in the browser shows up here first: queue every failed hold of this customer for the next sweep minute.
      if (r.defaultId && holds.on(c)) await holds.onCardChanged(caller.userId, Date.now(), { sync: false }).catch((e) => log.warn("holds.onCardChanged", e.message));
      return { http: 200, cards: r.cards, defaultPaymentMethodId: r.defaultId, publishableKey: c.value.publishableKey || null };
    }
    if (action === "set-default") {
      const o = await ownedPm(c, caller.userId, str(b.paymentMethodId, 80));
      if (!o) return err(404, "card_not_found");
      await stripe(c).post(`/v1/customers/${o.row.stripeCustomerId}`, { invoice_settings: { default_payment_method: o.pm.id } });
      const r = await listCards(c, caller.userId);
      const holdRetries = holds.on(c) ? await holds.onCardChanged(caller.userId, Date.now(), { sync: true }).catch((e) => { log.warn("holds.onCardChanged", e.message); return []; }) : [];
      return { http: 200, cards: r.cards, defaultPaymentMethodId: r.defaultId, ...(holdRetries.length ? { holdRetries: holdRetries.map((h) => ({ requestId: h.requestId, status: h.status || h.skipped || null })) } : {}) };
    }
    if (action === "remove") {
      const o = await ownedPm(c, caller.userId, str(b.id || b.paymentMethodId, 80));
      if (!o) return err(404, "card_not_found");
      await stripe(c).post(`/v1/payment_methods/${o.pm.id}/detach`, {});
      await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: o.row.pk, sk: "stripe" }, UpdateExpression: "REMOVE defaultPaymentMethodId, defaultCard" }));
      const r = await listCards(c, caller.userId);
      return { http: 200, cards: r.cards, defaultPaymentMethodId: r.defaultId };
    }
    if (action === "retry-hold" || action === "retry") {
      const rid = str(b.requestId, 80);
      const row = await getRow(rid);
      if (!row || row.customerUserId !== caller.userId || row.kind !== "service") return err(404, "not_found");
      // One "Try again" button: a hold problem retries the hold, a failed charge retries the charge.
      if (action === "retry-hold" || row.payment?.holdProblem) {
        const r = await holds.retryHold(rid, Date.now());
        if (r?.skipped === "nothing_to_retry" && action === "retry-hold") return err(409, "nothing_to_retry", { status: row.payment?.status || "none" });
        return { http: 200, payment: paymentView(await getRow(rid), true), result: r?.status || r?.skipped || (r?.busy ? "busy" : null) };
      }
      return retryCharge(c, caller.userId, rid, Date.now());
    }
    if (action === "payment-action") {
      const rid = str(b.requestId, 80);
      const kind = str(b.kind, 20);
      if (kind === "hold" || (!kind && (await getRow(rid))?.payment?.holdProblem)) return holds.holdAction(c, caller.userId, rid);
      return paymentAction(c, caller.userId, rid, kind || "service");
    }
    return err(400, "unknown_action", { actions: ["setup-intent", "cards", "set-default", "remove", "retry", "retry-hold", "payment-action"] });
  }

  // ── mechanics: Connect Express ─────────────────────────────────────────
  async function saveConnect(mechanicUserId, view, extra = {}) {
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId },
      UpdateExpression: "SET stripeConnect.chargesEnabled = :c, stripeConnect.payoutsEnabled = :p, stripeConnect.detailsSubmitted = :d, stripeConnect.requirementsDue = :r, stripeConnect.disabledReason = :dr, stripeConnect.updatedAt = :n"
        + Object.keys(extra).map((k) => `, stripeConnect.${k} = :x_${k}`).join(""),
      ConditionExpression: "attribute_exists(stripeConnect.accountId)",
      ExpressionAttributeValues: { ":c": view.chargesEnabled, ":p": view.payoutsEnabled, ":d": view.detailsSubmitted, ":r": view.requirementsDue, ":dr": view.disabledReason,
        ":n": new Date().toISOString(), ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`:x_${k}`, v])) } }));
  }

  async function ensureAccount(c, profile) {
    if (profile.stripeConnect?.accountId) return profile.stripeConnect.accountId;
    const acct = await stripe(c).post("/v1/accounts", {
      country: c.value.connect.country,
      controller: { fees: { payer: "account" }, losses: { payments: "stripe" }, requirement_collection: "stripe", stripe_dashboard: { type: "express" } },
      capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
      business_profile: { mcc: "7538", product_description: "Mobile auto repair and maintenance booked through Carsido" },
      metadata: { carsidoMechanicUserId: profile.mechanicUserId, masterMechanicId: profile.masterMechanicId || "", env, app: "carsido-mechanic" },
    }, { idempotencyKey: `carsido-acct-${env}-${profile.mechanicUserId}` });
    try {
      await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: profile.mechanicUserId },
        UpdateExpression: "SET stripeConnect = :s", ConditionExpression: "attribute_exists(mechanicUserId) AND attribute_not_exists(stripeConnect.accountId)",
        ExpressionAttributeValues: { ":s": { accountId: acct.id, createdAt: new Date().toISOString(), chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false, requirementsDue: [] } } }));
      return acct.id;
    } catch (e) {
      if (!ccf(e)) throw e;
      return (await getProfile(profile.mechanicUserId))?.stripeConnect?.accountId || acct.id;
    }
  }

  /** Head office + (TEST MODE ONLY) a registration for the mechanic's state, so Stripe Tax computes on their account. */
  async function ensureTax(c, acctId, profile, acct) {
    if (!c.value.tax.enabled) return false;
    const s = stripe(c);
    const st = await s.get("/v1/tax/settings", {}, { account: acctId });
    if (st.status !== "active") {
      const a = acct?.individual?.address || acct?.company?.address || {};
      const state = a.state || profile?.serviceState;
      if (!state) return false;
      await s.post("/v1/tax/settings", { head_office: { address: { country: "US", state, postal_code: a.postal_code || undefined, city: a.city || undefined, line1: a.line1 || undefined } },
        defaults: { tax_behavior: "exclusive" } }, { account: acctId });
    }
    if (c.value.mode === "test" && c.value.tax.autoRegisterTestMode && profile?.serviceState) {
      const regs = await s.get("/v1/tax/registrations", { status: "active", limit: 100 }, { account: acctId });
      if (!(regs.data || []).some((r) => r.country === "US" && r.country_options?.us?.state === profile.serviceState)) {
        await s.post("/v1/tax/registrations", { country: "US", country_options: { us: { state: profile.serviceState, type: "state_sales_tax" } }, active_from: "now" },
          { account: acctId, idempotencyKey: `carsido-taxreg-${env}-${acctId}-${profile.serviceState}` });
      }
    }
    return true;
  }

  async function refreshConnect(c, profile) {
    const acctId = profile?.stripeConnect?.accountId;
    if (!acctId) return { ...connectView(null) };
    const acct = await stripe(c).get(`/v1/accounts/${acctId}`);
    const view = connectView(acct);
    let taxReady = !!profile.stripeConnect.taxReady;
    if (view.chargesEnabled && !taxReady) taxReady = await ensureTax(c, acctId, profile, acct).catch((e) => { log.warn("ensureTax", e.code || e.message); return false; });
    await saveConnect(profile.mechanicUserId, view, { taxReady });
    return { ...view, taxReady, acct };
  }

  async function mechanicSettings(action, profile, b) {
    const c = await on();
    if (!c) return err(409, "payments_disabled");
    if (action === "connect-onboarding-link") {
      const hosts = c.value.connect.returnUrlHosts;
      if (!allowedReturnUrl(b.returnUrl, hosts) || !allowedReturnUrl(b.refreshUrl, hosts)) {
        return err(400, "returnUrl and refreshUrl must be https on an allowed host", { allowedHosts: hosts });
      }
      if (profile.stripeConnect?.fixture) return err(409, "test_fixture_account");
      const acctId = await ensureAccount(c, profile);
      const link = await stripe(c).post("/v1/account_links", { account: acctId, type: "account_onboarding", return_url: b.returnUrl, refresh_url: b.refreshUrl,
        collection_options: { fields: "eventually_due" } });
      return { http: 200, url: link.url, expiresAt: iso(link.expires_at * 1000) };
    }
    if (action === "connect-status") {
      const v = await refreshConnect(c, profile);
      const { acct, ...view } = v;
      let dashboardUrl = null;
      if (acct && view.detailsSubmitted && acct.controller?.stripe_dashboard?.type === "express") {
        dashboardUrl = (await stripe(c).post(`/v1/accounts/${acct.id}/login_links`, {}).catch(() => null))?.url || null;
      }
      return { http: 200, ...view, dashboardUrl };
    }
    return err(400, "unknown_action");
  }

  /**
   * earnings-summary (Dec 26 2026): this week's take-home + recent payouts on the mechanic's OWN connected account.
   * weekEarned = sum of mechanicNetUsd over this mechanic's completed service jobs whose charge succeeded since
   * Monday 00:00 in their time zone (payment.chargedAt). payouts = Stripe payouts.list on the connected account
   * (Stripe-Account header, limit 20; DEV = Stripe TEST mode). Not connected -> zeros. A Stripe failure keeps the
   * earnings and answers payouts [] + payoutsUnavailable:true.
   */
  async function earningsSummary(profile, now) {
    const acctId = profile?.stripeConnect?.accountId;
    if (!acctId) return { connected: false, currency: "usd", weekEarned: 0, payouts: [] };
    const weekStart = weekStartMs(now, profile.timeZone);
    // A job charged this week may have started earlier (long jobs, charge retries): look back 14 days by start.
    const jobs = [];
    let ExclusiveStartKey;
    do {
      const r = await ddb.send(new QueryCommand({ TableName: T.job, IndexName: "MechanicStartIndex",
        KeyConditionExpression: "mechanicUserId = :m AND startAt BETWEEN :a AND :b",
        ExpressionAttributeValues: { ":m": profile.mechanicUserId, ":a": iso(weekStart - 14 * 86400000), ":b": iso(now + 86400000) }, ExclusiveStartKey }));
      jobs.push(...(r.Items || []));
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    let cents = 0;
    const seen = new Set();
    for (const j of jobs) {
      if (j.kind !== "service" || j.status !== "completed" || j.mechanicUserId !== profile.mechanicUserId || !j.requestId || seen.has(j.requestId)) continue;
      seen.add(j.requestId);
      const row = await getRow(j.requestId);
      const p = row?.payment;
      if (!row || row.jobId !== j.jobId || !p || !EARNED_STATUSES.has(p.status)) continue;
      const at = Date.parse(p.chargedAt);
      if (!(at >= weekStart && at <= now)) continue;
      cents += toCents(mechanicNetUsd(p));
    }
    let payouts = [], payoutsUnavailable = false;
    const c = await cfg();
    if (c) {
      try {
        const list = await stripe(c).get("/v1/payouts", { limit: 20 }, { account: acctId });
        payouts = (list.data || []).map(payoutView);
      } catch (e) { payoutsUnavailable = true; log.warn("payouts.list", e.code || e.message); }
    } else payoutsUnavailable = true;
    return { connected: true, currency: "usd", weekEarned: toUsd(cents), weekStart: iso(weekStart), payouts, ...(payoutsUnavailable ? { payoutsUnavailable } : {}) };
  }

  // ── gates ───────────────────────────────────────────────────────────────
  async function customerGate(action, caller) {
    if (!["submit", "accept-quote"].includes(action)) return null;
    const c = await on();
    if (!c || !c.value.requireCardToSubmit) return null;
    return (await hasCard(c, caller.userId)) ? null : err(402, "card_required", { message: "Add a card to book. You're charged only after the work is done." });
  }
  async function connectRequired() { const c = await on(); return !!(c && c.value.requireConnectToAccept); }
  const chargesEnabled = (profile) => profile?.stripeConnect?.chargesEnabled === true;
  async function mechanicGate(profile) {
    if (!(await connectRequired())) return null;
    return chargesEnabled(profile) ? null : err(409, "payments_not_set_up", { message: "Set up payouts before accepting jobs." });
  }

  // ── bills ───────────────────────────────────────────────────────────────
  async function absorbedThisMonth(now) {
    return Number((await getP("budget", iso(now).slice(0, 7)))?.absorbedUsd || 0);
  }
  function taxAddress(row) {
    const zip = row?.draft?.zip;
    const loc = zip ? lookupZip(zip) : null;
    return { country: "US", postal_code: zip, state: loc?.state || undefined, line1: str(row?.privateAddress?.address, 200) || undefined };
  }
  async function taxFor(c, acctId, items, address, reference) {
    if (!c.value.tax.enabled) return { taxCents: 0, taxStatus: "disabled" };
    if (!acctId) return { taxCents: 0, taxStatus: "at_booking" };
    if (!items.length) return { taxCents: 0, taxStatus: "calculated" };
    const body = (addr) => ({ currency: "usd", customer_details: { address: addr, address_source: "shipping" },
      line_items: items.map((l) => ({ ...l, tax_behavior: "exclusive" })), expand: ["line_items"] });
    let calc;
    try { calc = await stripe(c).post("/v1/tax/calculations", body(address), { account: acctId }); }
    catch (e) {
      if (e.code !== "customer_tax_location_invalid" || !address.line1) throw e;
      const { line1, ...rest } = address; // a free-form street line Stripe cannot place: ZIP + state are enough to rate it
      calc = await stripe(c).post("/v1/tax/calculations", body(rest), { account: acctId });
    }
    const reasons = (calc.tax_breakdown || []).map((x) => x.taxability_reason);
    const notReg = calc.tax_amount_exclusive === 0 && reasons.length > 0 && reasons.every((r) => r === "not_collecting");
    return { taxCents: calc.tax_amount_exclusive || 0, taxStatus: notReg ? "not_registered" : "calculated", taxCalculationId: calc.id, taxExpiresAt: calc.expires_at, reference };
  }

  /** Bill for a set of service lines and (optionally) a known mechanic. Stores nothing. */
  async function buildBill({ row, serviceLines, voucherUsd, mechanicUserId, stage, estimate, now }) {
    const c = (await cfg()) || { value: { tax: { enabled: false, codes: {} }, applicationFee: { keepBookingFee: true, keepPerJobFee: true } }, version: null };
    const { customerFees, plans } = await loadAll(["customerFees", "plans"]);
    const profile = mechanicUserId ? await getProfile(mechanicUserId) : null;
    const acctId = profile?.stripeConnect?.chargesEnabled ? profile.stripeConnect.accountId : null;
    const perJobFeeUsd = profile ? effectivePlan(profile, plans, now).perJobFeeUsd || 0 : 0;
    // alerts.stopAbsorbingAtBudget=false: keep absorbing past the monthly budget (the cap is then ignored).
    const absorbed = alertsCfg(c.value)?.stopAbsorbingAtBudget === false ? 0 : await absorbedThisMonth(now);
    const items = taxLineItems(serviceLines, customerFees.value, now, absorbed, c.value.tax.codes || {});
    let tax = { taxCents: 0, taxStatus: c.value.tax.enabled ? "at_booking" : "disabled" };
    if (c.value.enabled && acctId) {
      try { tax = await taxFor(c, acctId, items, taxAddress(row), row?.requestId); }
      catch (e) { log.warn("tax calculation", e.code || e.message); tax = { taxCents: 0, taxStatus: "unavailable" }; }
    }
    const bill = computeBill({ serviceLines, voucherUsd, taxCents: tax.taxCents, taxStatus: tax.taxStatus, fees: customerFees, perJobFeeUsd, absorbedThisMonthUsd: absorbed, now,
      estimate, keepBookingFee: c.value.applicationFee.keepBookingFee, keepPerJobFee: c.value.applicationFee.keepPerJobFee });
    return { ...bill, stage, computedAt: iso(now), mechanicUserId: mechanicUserId || null, connectedAccountId: acctId,
      ...(tax.taxCalculationId ? { taxCalculationId: tax.taxCalculationId } : {}),
      configVersion: { customerFees: customerFees.version, plans: plans.version, payments: c.version } };
  }
  const voucherUsdOf = (row) => ["reserved", "redeemed"].includes(row?.voucher?.status) ? Number(row.voucher.amount || 0) : 0;

  /** Estimate bill for a price-preview answer (instant lines, no mechanic yet: tax "at_booking"). */
  async function previewBill(preview, now) {
    if (!preview || preview.mode !== "instant" || !preview.lines) return null;
    const v = (preview.lines.find((l) => l.kind === "voucher")?.amount || 0) * -1;
    return billView(await buildBill({ row: null, serviceLines: preview.lines, voucherUsd: v, mechanicUserId: null, stage: "estimate", estimate: true, now }));
  }

  /** After send-quote: the bill for that quote, on that mechanic's account (tax at the service address). */
  async function onQuoteSent(requestId, mechanicUserId, now) {
    const row = await getRow(requestId);
    const q = row?.quotes?.[mechanicUserId];
    if (!q) return null;
    let v = 0;
    if (row.useVoucher) {
      const { voucher } = await loadAll(["voucher"]);
      const vrow = (await ddb.send(new GetCommand({ TableName: T.voucher, Key: { customerUserId: row.customerUserId, entry: "voucher" } }))).Item || null;
      const d = voucherDecision(vrow, voucher.value, q.total, now);
      if (d.applies) v = d.amount;
    }
    const bill = await buildBill({ row, serviceLines: q.lines, voucherUsd: v, mechanicUserId, stage: "quote", estimate: true, now });
    bill.quoteVersion = q.version;
    const qid = quoteIdFor(requestId, mechanicUserId);
    await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId }, UpdateExpression: "SET quoteBills = if_not_exists(quoteBills, :e)", ExpressionAttributeValues: { ":e": {} } }));
    await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId }, UpdateExpression: "SET quoteBills.#q = :b", ExpressionAttributeNames: { "#q": qid }, ExpressionAttributeValues: { ":b": bill } }));
    return bill;
  }

  /** At booking: the bill on the booked mechanic's account. */
  async function onBooked(row, job, now) {
    if (row.kind !== "service" || !row.pricing) return null;
    const bill = await buildBill({ row, serviceLines: row.pricing.lines, voucherUsd: voucherUsdOf(row), mechanicUserId: job.mechanicUserId, stage: "booking", estimate: true, now });
    await setRequest(row.requestId, { bill, bills: { ...((await getRow(row.requestId))?.bills || {}), booking: bill } });
    return bill;
  }

  /** Customer-facing `bill`, `payment` and per-quote bills for a detail answer. */
  async function decorateDetail(detail, customerUserId, now) {
    if (!detail?.requestId) return detail;
    const row = await getRow(detail.requestId);
    if (!row) return detail;
    const c = await cfg();
    let bill = row.bill ? billView(row.bill) : null;
    if (!bill && row.pricing?.lines && row.mode === "instant") {
      bill = billView(await buildBill({ row, serviceLines: row.pricing.lines, voucherUsd: voucherUsdOf(row) || -(row.pricing.lines.find((l) => l.kind === "voucher")?.amount || 0),
        mechanicUserId: null, stage: "estimate", estimate: true, now }));
    }
    const out = { ...detail, bill };
    if (Array.isArray(detail.quotes)) out.quotes = detail.quotes.map((q) => ({ ...q, bill: billView(row.quoteBills?.[q.quoteId]) }));
    if (detail.quote) out.quote = { ...detail.quote, bill: billView(row.quoteBills?.[detail.quote.quoteId]) || (row.acceptedQuote?.quoteId === detail.quote.quoteId ? bill : null) };
    const cust = c?.value.enabled ? await customerRow(customerUserId) : null;
    out.payment = paymentView(row, !!cust?.defaultPaymentMethodId);
    if (c?.value.enabled) delete out.noPaymentTaken;
    return out;
  }

  // ── charging (direct charge on the mechanic's connected account) ───────
  function returnUrl(requestId) { return `${SITE[env] || SITE.dev}/dashboard/service/appointments?requestId=${encodeURIComponent(requestId)}&payment=confirm`; }

  /** Clone the platform card onto the connected account (needed for direct charges). */
  async function clonePm(c, acctId, stripeCustomerId, pmId, requestId, tag) {
    return stripe(c).post("/v1/payment_methods", { customer: stripeCustomerId, payment_method: pmId }, { account: acctId, idempotencyKey: `carsido-pmclone-${env}-${requestId}-${tag}-${pmId}` });
  }

  /** Off-session confirm; on authentication_required get a hosted 3-D Secure link. */
  async function confirmOffSession(c, acctId, piId, clonedPmId) {
    try {
      return { pi: await stripe(c).post(`/v1/payment_intents/${piId}/confirm`, { payment_method: clonedPmId, off_session: true }, { account: acctId }) };
    } catch (e) { return { error: e }; }
  }
  async function actionLink(c, acctId, piId, clonedPmId, requestId) {
    try {
      const pi = await stripe(c).post(`/v1/payment_intents/${piId}/confirm`, { payment_method: clonedPmId, return_url: returnUrl(requestId) }, { account: acctId });
      return { pi, url: pi.next_action?.redirect_to_url?.url || null };
    } catch (e) { log.warn("payments action link", e.code || e.message); return { error: e }; }
  }

  /**
   * Create (or resume) the ONE PaymentIntent for `kind` ("service" | "late_fee") on a request.
   * Returns {status, pi?, actionUrl?, failure?}.
   */
  async function chargeOnce(c, { requestId, kind, amountCents, applicationFeeCents, customerUserId, acctId, description, metadata, attempt = 1 }) {
    const cust = await customerRow(customerUserId);
    const cards = cust?.stripeCustomerId ? await listCards(c, customerUserId) : { defaultId: null };
    if (!cards.defaultId) return { status: "failed", failure: { code: "no_card", message: "No saved card" } };
    const cloned = await clonePm(c, acctId, cust.stripeCustomerId, cards.defaultId, requestId, kind);
    const params = { amount: amountCents, currency: "usd", payment_method: cloned.id, confirm: true, off_session: true, payment_method_types: ["card"],
      description, metadata: { carsidoRequestId: requestId, kind, env, ...metadata }, application_fee_amount: Math.max(0, Math.round(applicationFeeCents || 0)) };
    // ALWAYS explicit, even 0: the platform has a Connect pricing scheme (the car-deal $100 fee) that Stripe applies
    // to direct charges sent WITHOUT application_fee_amount (verified in test: omitted -> min($100, amount)).
    let pi;
    try {
      pi = await stripe(c).post("/v1/payment_intents", params, { account: acctId, idempotencyKey: `carsido-pi-${env}-${kind}-${requestId}${attempt > 1 ? `-a${attempt}` : ""}` });
    } catch (e) {
      if (e.name !== "StripeError" || !e.paymentIntent) throw e;
      pi = e.paymentIntent;
      if (e.code === "authentication_required" || e.declineCode === "authentication_required") {
        // A failed clone (not attached to a customer on the connected account) can't be reused: clone again.
        const again = await clonePm(c, acctId, cust.stripeCustomerId, cards.defaultId, requestId, `${kind}-action-${attempt}`);
        const a = await actionLink(c, acctId, pi.id, again.id, requestId);
        return { status: "requires_action", pi: a.pi || pi, actionUrl: a.url, card: cards.defaultCard, clonedPm: again.id };
      }
      return { status: "failed", pi, card: cards.defaultCard, failure: { code: e.declineCode || e.code || "card_error", message: e.message } };
    }
    const st = piStatus(pi);
    if (st === "requires_action") {
      const a = await actionLink(c, acctId, pi.id, cloned.id, requestId);
      return { status: "requires_action", pi: a.pi || pi, actionUrl: a.url, card: cards.defaultCard, clonedPm: cloned.id };
    }
    return { status: st, pi, card: cards.defaultCard, clonedPm: cloned.id };
  }

  /** Job completed -> the final bill + ONE direct charge. Safe to call again (idempotent per request). */
  async function chargeOnComplete(job, now, { force = false } = {}) {
    if (job?.kind !== "service") return { skipped: "not_service" };
    const c = await on();
    if (!c || !c.value.chargeOnComplete) return { skipped: "payments_disabled" };
    let row = await getRow(job.requestId);
    if (!row) return { skipped: "no_request" };
    const st0 = row.payment?.holdProblem ? null : row.payment?.status; // a hold problem (auth_failed / requires_action) is not a charge state
    if (["charged", "processing", "requires_action", "refunded", "partially_refunded"].includes(st0)) return { idempotent: true, status: row.payment.status };
    // One flow per request: claim the charge row (a retried "completed" or a parallel call sees it).
    if (["failed", "failed_final"].includes(st0) && !force) return { idempotent: true, status: st0 }; // retried automatically / customer "retry" / staff
    const claimKey = { pk: `req#${row.requestId}`, sk: "charge" };
    const claimed = await claimCharge(claimKey, job, now);
    if (!claimed) return { idempotent: true, status: (await getRow(row.requestId))?.payment?.status || "processing" };

    row = await getRow(job.requestId);
    const profile = await getProfile(job.mechanicUserId);
    const acctId = profile?.stripeConnect?.chargesEnabled ? profile.stripeConnect.accountId : null;
    const bill = await buildBill({ row, serviceLines: row.pricing?.lines || [], voucherUsd: voucherUsdOf(row), mechanicUserId: job.mechanicUserId, stage: "completion", estimate: false, now });
    if (bill.taxStatus === "unavailable" && row.bills?.booking?.taxStatus === "calculated") bill.taxStatus = "from_booking";
    await setRequest(row.requestId, { bill, bills: { ...(row.bills || {}), completion: bill } });
    if (!acctId) return finishFailed(row, bill, { code: "no_connected_account", message: "Mechanic payouts are not set up" }, now);

    // Round 5: capture from the card holds first (final <= held, primary then extra-work holds); only the rest is charged off-session.
    let chargeCents = bill.split.chargeCents, feeCents = bill.split.applicationFeeCents, card = null, fromHolds = false;
    const prior = (await getP(claimKey.pk, claimKey.sk))?.parts || [];
    if (prior.length) { // captured on an earlier attempt: only what is left
      fromHolds = true;
      const got = prior.reduce((s, p) => s + p.cents, 0), gotFee = prior.reduce((s, p) => s + (p.feeCents || 0), 0);
      chargeCents = Math.max(0, chargeCents - got); feeCents = Math.max(0, Math.min(chargeCents, feeCents - gotFee));
    } else if (holds.on(c)) {
      const cap = await holds.captureForCompletion(c, row, bill, acctId, now);
      if (cap) {
        fromHolds = cap.parts.length > 0;
        if (fromHolds) await mergeP(claimKey.pk, claimKey.sk, { parts: cap.parts, connectedAccountId: acctId, card: cap.card || null });
        chargeCents = cap.remainderCents; feeCents = cap.remainderFeeCents; card = cap.card;
      }
    }
    if (fromHolds && chargeCents < 50) {
      if (chargeCents > 0) await audit(row.requestId, "remainder_waived", { cents: chargeCents, reason: "below Stripe minimum" }, now);
      return finalizeSucceeded(row.requestId, "service", null, now, { card });
    }
    if (chargeCents < 50) return finishFailed(row, bill, { code: "amount_too_small", message: "Total below $0.50" }, now);

    const r = await chargeOnce(c, { requestId: row.requestId, kind: "service", amountCents: chargeCents, applicationFeeCents: feeCents,
      customerUserId: row.customerUserId, acctId, description: fromHolds ? "Carsido mobile mechanic service (amount above the card hold)" : "Carsido mobile mechanic service",
      metadata: { jobId: job.jobId, ...(fromHolds ? { part: "remainder" } : {}) } }).catch((e) => ({ status: "failed", failure: { code: e.code || "stripe_error", message: e.message } }));
    return applyResult(row.requestId, "service", r, bill, acctId, now);
  }

  async function claimCharge(key, job, now) {
    // Captured hold parts and the retry bookkeeping survive a re-claim (a retry must never capture or count twice).
    const prev = await getP(key.pk, key.sk);
    const keep = prev ? Object.fromEntries(["parts", "firstFailedAt", "autoAttempts", "finalAt", "card"].filter((k) => prev[k] != null).map((k) => [k, prev[k]])) : {};
    try {
      await ddb.send(new PutCommand({ TableName: T.payment, Item: { ...key, ...keep, status: "creating", jobId: job.jobId, createdAt: iso(now) },
        ConditionExpression: "attribute_not_exists(pk) OR #s = :failed OR (#s = :creating AND createdAt < :stale)",
        ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":failed": "failed_retryable", ":creating": "creating", ":stale": iso(now - 120000) } }));
      return true;
    } catch (e) { if (ccf(e)) return false; throw e; }
  }

  async function finishFailed(row, bill, failure, now) {
    await mergeP(`req#${row.requestId}`, "charge", { status: "failed_retryable", failure, updatedAt: iso(now) });
    await setPayment(row.requestId, (cur) => ({ ...cur, status: "failed", amount: bill.total, failureCode: failure.code, failureMessage: customerFailure(failure), failedAt: iso(now) }));
    await audit(row.requestId, "charge_failed", { failure }, now);
    await sendEmail("payment_failed", row.customerEmail, { firstName: row.customerFirstName, total: bill.total, service: serviceName(row), vehicle: row.draft?.vehicle,
      reason: customerFailure(failure) });
    return { status: "failed", failure };
  }
  const customerFailure = (f) => ({ no_card: "no saved card", card_declined: "card declined", insufficient_funds: "insufficient funds", expired_card: "card expired",
    no_connected_account: "your mechanic's payouts aren't ready; we'll sort it out", authentication_required: "your bank needs you to confirm",
    hold_expired: "the card hold expired", do_not_honor: "card declined", lost_card: "card declined", stolen_card: "card declined" }[f?.code] || "the card was not accepted");
  const serviceName = (row) => (row?.draft?.serviceTypes || []).join(" + ").replace(/_/g, " ") || "service";

  /** Record a charge attempt result for "service" or "late_fee". */
  async function applyResult(requestId, kind, r, bill, acctId, now) {
    const row = await getRow(requestId);
    const sk = kind === "service" ? "charge" : "latefee";
    const amount = kind === "service" ? bill.total : bill.amount;
    if (r.status === "charged") return finalizeSucceeded(requestId, kind, r.pi, now, { card: r.card });
    if (r.status === "requires_action") {
      await mergeP(`req#${requestId}`, sk, { status: "requires_action", paymentIntentId: r.pi?.id, connectedAccountId: acctId, clonedPm: r.clonedPm, amountCents: toCents(amount), updatedAt: iso(now) });
      const p = { status: "requires_action", amount, paymentIntentId: r.pi?.id, actionUrl: r.actionUrl || null, card: r.card || null, at: iso(now) };
      if (kind === "service") await setPayment(requestId, (cur) => ({ ...cur, ...p }));
      else await setPayment(requestId, (cur) => ({ ...cur, lateFee: { ...p, reason: bill.reason } }));
      await audit(requestId, `${kind}_requires_action`, { paymentIntentId: r.pi?.id }, now);
      await sendEmail("payment_action", row.customerEmail, { firstName: row.customerFirstName, total: amount, service: serviceName(row), vehicle: row.draft?.vehicle });
      if (notifyCustomer) await Promise.resolve(notifyCustomer(row.customerUserId, "payment_action_required", { requestId })).catch(() => {});
      return { status: "requires_action", amount, paymentIntentId: r.pi?.id, actionUrl: r.actionUrl || null };
    }
    if (r.status === "processing") {
      await mergeP(`req#${requestId}`, sk, { status: "processing", paymentIntentId: r.pi?.id, connectedAccountId: acctId, amountCents: toCents(amount), updatedAt: iso(now) });
      if (kind === "service") await setPayment(requestId, (cur) => ({ ...cur, status: "processing", amount, paymentIntentId: r.pi?.id }));
      else await setPayment(requestId, (cur) => ({ ...cur, lateFee: { status: "processing", amount, paymentIntentId: r.pi?.id, reason: bill.reason, at: iso(now) } }));
      return { status: "processing", amount, paymentIntentId: r.pi?.id };
    }
    // failed
    await mergeP(`req#${requestId}`, sk, { status: "failed_retryable", paymentIntentId: r.pi?.id || null, connectedAccountId: acctId, clonedPm: r.clonedPm || null,
      failure: r.failure, amountCents: toCents(amount), updatedAt: iso(now) });
    const cNow = await cfg();
    const retrying = !!holds.retryOn(cNow);
    if (kind === "service") {
      await setPayment(requestId, (cur) => ({ ...cur, status: "failed", amount, paymentIntentId: r.pi?.id || null, failureCode: r.failure?.code, failureMessage: customerFailure(r.failure), card: r.card || null, failedAt: iso(now) }));
      if (!retrying) await sendEmail("payment_failed", row.customerEmail, { firstName: row.customerFirstName, total: amount, service: serviceName(row), vehicle: row.draft?.vehicle, reason: customerFailure(r.failure) });
    } else {
      await setPayment(requestId, (cur) => ({ ...cur, lateFee: { ...(cur.lateFee?.retry ? { retry: cur.lateFee.retry } : {}), status: "failed", amount, paymentIntentId: r.pi?.id || null, reason: bill.reason, failureCode: r.failure?.code, at: iso(now) } }));
    }
    await audit(requestId, `${kind}_failed`, { failure: r.failure, paymentIntentId: r.pi?.id || null }, now);
    // Round 5: automatic retries (payments.retry.scheduleHours after the FIRST failure), then failed_final + staff alert.
    const rt = retrying ? await holds.afterChargeFailure(cNow, requestId, kind, r.failure, now).catch((e) => { log.warn("afterChargeFailure", e.message); return null; }) : null;
    return { status: rt?.final ? "failed_final" : "failed", amount, paymentIntentId: r.pi?.id || null, reason: r.failure?.code, ...(rt?.nextAt ? { nextRetryAt: rt.nextAt } : {}) };
  }

  /** PaymentIntent succeeded (inline or via webhook): tax transaction, top-up transfer, receipt. Once. */
  async function finalizeSucceeded(requestId, kind, pi, now, { card, parts: newParts } = {}) {
    const row = await getRow(requestId);
    if (!row) return { status: "charged" };
    const sk = kind === "service" ? "charge" : "latefee";
    const claim = await getP(`req#${requestId}`, sk);
    const acctId = claim?.connectedAccountId || row.bill?.connectedAccountId || null;
    // Service = every captured hold part (Round 5) + the off-session PaymentIntent (if any), one receipt.
    let parts = null;
    if (kind === "service") {
      parts = [...(claim?.parts || [])];
      for (const p of newParts || []) if (!parts.some((q) => q.id === p.id)) parts.push(p);
      if (pi && !parts.some((q) => q.id === pi.id)) parts.push({ id: pi.id, cents: pi.amount_received || pi.amount, feeCents: pi.application_fee_amount || 0, kind: "charge" });
      if (!parts.length) return { status: "failed", reason: "nothing_captured" };
      pi = { ...(pi || {}), id: parts[0].id, amount: parts.reduce((s, p) => s + p.cents, 0), amount_received: parts.reduce((s, p) => s + p.cents, 0),
        application_fee_amount: parts.reduce((s, p) => s + (p.feeCents || 0), 0), payment_method: pi?.payment_method };
    }
    const amount = toUsd(pi.amount_received || pi.amount);
    const already = kind === "service" ? row.payment?.status === "charged" || row.payment?.status?.includes?.("refunded") : row.payment?.lateFee?.status === "charged";
    if (already) return { status: "charged", idempotent: true, amount, paymentIntentId: pi.id };
    // Single flight: the inline path and the payment_intent.succeeded webhook can arrive together.
    try {
      await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: `req#${requestId}`, sk }, UpdateExpression: "SET finalizingAt = :n",
        ConditionExpression: "attribute_not_exists(finalizingAt) OR finalizingAt < :stale", ExpressionAttributeValues: { ":n": iso(now), ":stale": iso(now - 120000) } }));
    } catch (e) { if (ccf(e)) return { status: "charged", idempotent: true, amount, paymentIntentId: pi.id }; throw e; }
    const c = await cfg();
    let chargeCard = card || (claim?.card) || row.payment?.card || null;
    if (!chargeCard && typeof pi.payment_method === "string" && acctId) { // webhook can win the race against the inline path
      chargeCard = cardOf(await stripe(c).get(`/v1/payment_methods/${pi.payment_method}`, {}, { account: acctId }).catch(() => null));
    }
    let transfer = null, taxTransactionId = null;
    if (kind === "service") {
      const bill = row.bills?.completion || row.bill;
      if (bill?.taxCalculationId && acctId) {
        taxTransactionId = (await stripe(c).post("/v1/tax/transactions/create_from_calculation", { calculation: bill.taxCalculationId, reference: `${requestId}` },
          { account: acctId, idempotencyKey: `carsido-taxtx-${env}-${requestId}` }).catch((e) => { log.warn("tax transaction", e.code || e.message); return null; }))?.id || null;
      }
      if (bill?.split?.transferCents > 0 && acctId) {
        try {
          const t = await stripe(c).post("/v1/transfers", { amount: bill.split.transferCents, currency: "usd", destination: acctId, transfer_group: requestId,
            description: "Carsido voucher / Carsido-covered fees", metadata: { carsidoRequestId: requestId, env, kind: "carsido_covers" } },
          { idempotencyKey: `carsido-topup-${env}-${requestId}` });
          transfer = { id: t.id, amount: toUsd(t.amount), status: "paid" };
        } catch (e) {
          transfer = { status: "failed", amount: toUsd(bill.split.transferCents), error: e.code || e.message };
          log.warn("top-up transfer", e.code || e.message);
        }
      }
      await mergeP(`req#${requestId}`, sk, { status: "charged", paymentIntentId: pi.id, connectedAccountId: acctId, amountCents: pi.amount, applicationFeeCents: pi.application_fee_amount || 0,
        transfer, taxTransactionId, card: chargeCard, chargedAt: iso(now), updatedAt: iso(now), parts, nextRetryAt: null });
      const r = await setPayment(requestId, (cur) => { const { holdProblem, ...rest } = cur; return { ...rest, status: "charged", amount, paymentIntentId: pi.id, chargedAt: iso(now), card: chargeCard,
        applicationFee: toUsd(pi.application_fee_amount || 0), ...(transfer ? { carsidoTransfer: transfer } : {}), actionUrl: null, failureCode: null, failureMessage: null, retry: null,
        ...(parts.length > 1 || parts[0]?.kind !== "charge" ? { capturedFromHold: toUsd(parts.filter((p) => p.kind !== "charge").reduce((s, p) => s + p.cents, 0)) } : {}) }; },
      { onlyIf: (cur) => cur.status !== "charged" });
      if (r?.skipped) return { status: "charged", idempotent: true, amount, paymentIntentId: pi.id };
      if (bill?.split?.absorbedCents > 0) {
        await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: "budget", sk: iso(now).slice(0, 7) }, UpdateExpression: "ADD absorbedUsd :a",
          ExpressionAttributeValues: { ":a": toUsd(bill.split.absorbedCents) } })).catch(() => {});
        await holds.checkBudget(iso(now).slice(0, 7), now).catch((e) => log.warn("budget alert", e.message)); // 80% / 100%, once per month each
      }
      await audit(requestId, "charged", { paymentIntentId: pi.id, amount, applicationFee: toUsd(pi.application_fee_amount || 0), transfer, taxTransactionId }, now);
      if (!c || c.value.receipts.email) {
        await sendEmail("receipt", row.customerEmail, { firstName: row.customerFirstName, total: amount, lines: billView(bill)?.lines || [], service: serviceName(row),
          vehicle: row.draft?.vehicle, card: chargeCard, mechanicFirstName: null });
      }
      return { status: "charged", amount, paymentIntentId: pi.id, applicationFee: toUsd(pi.application_fee_amount || 0), transfer };
    }
    // late fee
    await mergeP(`req#${requestId}`, sk, { status: "charged", paymentIntentId: pi.id, connectedAccountId: acctId, amountCents: pi.amount, applicationFeeCents: pi.application_fee_amount || 0,
      card: chargeCard, reason: claim?.reason || null, chargedAt: iso(now), updatedAt: iso(now) });
    await mergeP(`req#${requestId}`, sk, { nextRetryAt: null });
    const r = await setPayment(requestId, (cur) => ({ ...cur, lateFee: { status: "charged", amount, paymentIntentId: pi.id, reason: claim?.reason || cur.lateFee?.reason || null, at: iso(now),
      ...(claim?.fromHold ? { fromHold: true } : {}) } }),
      { onlyIf: (cur) => cur.lateFee?.status !== "charged" });
    if (r?.skipped) return { status: "charged", idempotent: true, amount, paymentIntentId: pi.id };
    await audit(requestId, "late_fee_charged", { paymentIntentId: pi.id, amount, reason: claim?.reason }, now);
    await sendEmail("late_fee", row.customerEmail, { firstName: row.customerFirstName, amount, reason: claim?.reason, card: chargeCard });
    return { status: "charged", amount, paymentIntentId: pi.id };
  }

  /** Customer retry after a failure, with their CURRENT default card. Same PaymentIntent (one charge per request). */
  async function retryCharge(c, customerUserId, requestId, now) {
    const row = await getRow(requestId);
    if (!row || row.customerUserId !== customerUserId || row.kind !== "service") return err(404, "not_found");
    const claim = await getP(`req#${requestId}`, "charge");
    if (!["failed", "failed_final"].includes(row.payment?.status) || !claim) return err(409, "nothing_to_retry", { status: row.payment?.status || "none" });
    const r = await retryChargeCore(c, requestId, now, { customer: true });
    if (r?.http >= 400) return r;
    return { http: 200, payment: paymentView(await getRow(requestId), true), ...(r?.result ? { result: r.result } : {}) };
  }

  /** One retry of the service charge with the customer's CURRENT default card (fresh clone). Customer, staff and the sweep use it. */
  async function retryChargeCore(c, requestId, now, { customer = false } = {}) {
    const row = await getRow(requestId);
    const claim = await getP(`req#${requestId}`, "charge");
    if (!row || !claim) return err(409, "nothing_to_retry");
    const customerUserId = row.customerUserId;
    const job = row.jobId ? (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId: row.jobId } }))).Item : null;
    if (!claim.paymentIntentId) {
      // No PaymentIntent was created (no card / no account at the time): run the completion charge again (captured hold parts are kept).
      if (!job || job.status !== "completed") return err(409, "job_not_completed");
      const r = await chargeOnComplete(job, now, { force: true });
      return { status: r.status, result: r.status || r.idempotent };
    }
    const cust = await customerRow(customerUserId);
    const cards = await listCards(c, customerUserId);
    if (!cards.defaultId) {
      if (customer) return err(402, "card_required");
      return applyResult(requestId, "service", { status: "failed", failure: { code: "no_card", message: "No saved card" } }, row.bills?.completion || row.bill, claim.connectedAccountId, now);
    }
    const cloned = await clonePm(c, claim.connectedAccountId, cust.stripeCustomerId, cards.defaultId, requestId, `retry${Date.now()}`);
    const x = await confirmOffSession(c, claim.connectedAccountId, claim.paymentIntentId, cloned.id);
    let r;
    if (x.pi) r = { status: piStatus(x.pi), pi: x.pi, card: cards.defaultCard, clonedPm: cloned.id };
    else if (x.error?.code === "authentication_required" || x.error?.declineCode === "authentication_required") {
      const again = await clonePm(c, claim.connectedAccountId, cust.stripeCustomerId, cards.defaultId, requestId, `retry-action${Date.now()}`);
      const a = await actionLink(c, claim.connectedAccountId, claim.paymentIntentId, again.id, requestId);
      r = { status: "requires_action", pi: a.pi || x.error.paymentIntent, actionUrl: a.url, card: cards.defaultCard, clonedPm: again.id };
    } else r = { status: "failed", pi: x.error?.paymentIntent, card: cards.defaultCard, failure: { code: x.error?.declineCode || x.error?.code || "card_error", message: x.error?.message } };
    if (r.status === "requires_action" && r.pi && !r.actionUrl) {
      const a = await actionLink(c, claim.connectedAccountId, claim.paymentIntentId, cloned.id, requestId);
      r.actionUrl = a.url;
    }
    return applyResult(requestId, "service", r, row.bills?.completion || row.bill, claim.connectedAccountId, now);
  }

  /** For a requires_action payment: what the browser needs to finish it with Stripe.js (or the hosted link). */
  async function paymentAction(c, customerUserId, requestId, kind) {
    const row = await getRow(requestId);
    if (!row || row.customerUserId !== customerUserId) return err(404, "not_found");
    const claim = await getP(`req#${requestId}`, kind === "late_fee" ? "latefee" : "charge");
    const st = kind === "late_fee" ? row.payment?.lateFee?.status : row.payment?.status;
    if (st !== "requires_action" || !claim?.paymentIntentId) return err(409, "no_action_needed", { status: st || "none" });
    const pi = await stripe(c).get(`/v1/payment_intents/${claim.paymentIntentId}`, {}, { account: claim.connectedAccountId });
    if (pi.status === "succeeded") { await finalizeSucceeded(requestId, kind === "late_fee" ? "late_fee" : "service", pi, Date.now()); return { http: 200, status: "charged" }; }
    return { http: 200, status: "requires_action", clientSecret: pi.client_secret, stripeAccount: claim.connectedAccountId, publishableKey: c.value.publishableKey || null,
      paymentMethodId: claim.clonedPm || null, actionUrl: (kind === "late_fee" ? row.payment?.lateFee?.actionUrl : row.payment?.actionUrl) || pi.next_action?.redirect_to_url?.url || null };
  }

  // ── late cancel / no-show fee (called by B's cancel / no-show flows) ───
  async function lateFeeQuote(requestId) {
    const row = await getRow(requestId);
    if (!row) return { amount: 0, reason: "not_found" };
    if (!row.jobId) return { amount: 0, reason: "not_booked" };
    const subtotal = Number(row.pricing?.subtotal || 0);
    if (!(subtotal > 0)) return { amount: 0, reason: "no_estimate" };
    const { cancellationPolicy } = await loadAll(["cancellationPolicy"]);
    const p = cancellationPolicy.value;
    return { amount: toUsd(lateFeeCents(subtotal, p)), currency: "USD", basis: "estimate_subtotal", pct: p.lateFeePct, minUsd: p.lateFeeMinUsd, policyVersion: cancellationPolicy.version };
  }

  async function chargeLateFee(requestId, reason, now = Date.now(), { auto = false } = {}) {
    const why = ["late_cancel", "no_show"].includes(reason) ? reason : "late_cancel";
    const c = await on();
    if (!c) return { status: "skipped", amount: 0, reason: "payments_disabled" };
    const row = await getRow(requestId);
    if (!row) return { status: "skipped", amount: 0, reason: "not_found" };
    if (row.payment?.lateFee && row.payment.lateFee.status !== "failed") return { ...row.payment.lateFee, idempotent: true };
    const q = await lateFeeQuote(requestId);
    if (!q.amount) return { status: "skipped", amount: 0, reason: q.reason };
    const profile = row.mechanicUserId ? await getProfile(row.mechanicUserId) : null;
    const acctId = profile?.stripeConnect?.chargesEnabled ? profile.stripeConnect.accountId : null;
    if (!acctId) return { status: "skipped", amount: q.amount, reason: "no_connected_account" };
    const pre = holds.on(c) ? await holds.getPre(requestId) : null;
    const hasHold = !!pre?.holds?.some((h) => h.status === "held" && h.acct === acctId);
    if (!hasHold && !(await hasCard(c, row.customerUserId))) {
      await setPayment(requestId, (cur) => ({ ...cur, lateFee: { status: "skipped", amount: q.amount, reason: why, failureCode: "no_card", at: iso(now) } }));
      return { status: "skipped", amount: q.amount, reason: "no_card" };
    }
    const prevFee = await getP(`req#${requestId}`, "latefee");
    const attempt = (prevFee?.attempt || 0) + 1;
    const keep = prevFee ? Object.fromEntries(["firstFailedAt", "autoAttempts", "finalAt"].filter((k) => prevFee[k] != null).map((k) => [k, prevFee[k]])) : {};
    try {
      await ddb.send(new PutCommand({ TableName: T.payment, Item: { pk: `req#${requestId}`, sk: "latefee", ...keep, status: "creating", reason: why, connectedAccountId: acctId, amountCents: toCents(q.amount), policyVersion: q.policyVersion, attempt, createdAt: iso(now) },
        ConditionExpression: "attribute_not_exists(pk) OR #s = :f", ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":f": "failed_retryable" } }));
    } catch (e) {
      if (!ccf(e)) throw e;
      const fresh = await getRow(requestId);
      return { ...(fresh?.payment?.lateFee || { status: "processing", amount: q.amount }), idempotent: true };
    }
    const fee = Math.round(toCents(q.amount) * (c.value.applicationFee.lateFeePct || 0) / 100);
    // Round 5: a card hold exists -> capture the fee from it (partial capture; Stripe releases the rest). Else off-session.
    const fromHold = hasHold ? await holds.captureLateFee(c, requestId, toCents(q.amount), fee, acctId, now).catch((e) => { log.warn("captureLateFee", e.message); return null; }) : null;
    if (fromHold) {
      await mergeP(`req#${requestId}`, "latefee", { fromHold: true, paymentIntentId: fromHold.pi.id, connectedAccountId: acctId });
      return applyResult(requestId, "late_fee", fromHold, { amount: q.amount, reason: why }, acctId, now);
    }
    const r = await chargeOnce(c, { requestId, kind: "late_fee", amountCents: toCents(q.amount), applicationFeeCents: fee, customerUserId: row.customerUserId, acctId,
      description: why === "no_show" ? "Missed appointment fee" : "Late cancellation fee", metadata: { reason: why, policyVersion: String(q.policyVersion) }, attempt })
      .catch((e) => ({ status: "failed", failure: { code: e.code || "stripe_error", message: e.message } }));
    return applyResult(requestId, "late_fee", r, { amount: q.amount, reason: why }, acctId, now);
  }

  // ── staff refund ────────────────────────────────────────────────────────
  /** Staff view (internal tool /service-payments): shape agreed with the internal-tool build. */
  async function staffGet(requestId) {
    const row = await getRow(requestId);
    if (!row || row.kind !== "service") return { error: "not_found" };
    const r = await ddb.send(new QueryCommand({ TableName: T.payment, KeyConditionExpression: "pk = :p", ExpressionAttributeValues: { ":p": `req#${requestId}` } }));
    const items = r.Items || [];
    const charge = items.find((x) => x.sk === "charge") || null, late = items.find((x) => x.sk === "latefee") || null;
    const mp = row.mechanicUserId ? await getProfile(row.mechanicUserId) : null;
    const first = (n) => (n ? String(n).trim().split(/\s+/)[0] : null);
    const p = row.payment || {};
    const card = p.card || charge?.card || late?.card || null;
    const refunds = [...(charge?.refunds || []).map((x) => ({ ...x, kind: "service" })), ...(late?.refunds || []).map((x) => ({ ...x, kind: "late_fee" }))]
      .map((x) => ({ amount: toUsd(x.cents), at: x.at, by: x.by, note: x.note, kind: x.kind, refundId: x.id }));
    const bill = row.bills?.completion || row.bill || null;
    return {
      request: { requestId, status: row.status, customerName: row.customerFirstName || null,
        mechanicName: first(mp?.kyc?.status === "VERIFIED" ? mp.kyc.name : null) || first(mp?.contactName) || null },
      bill: bill ? billView(bill) : null,
      payment: {
        status: p.status || "none", cardBrand: card?.brand || null, cardLast4: card?.last4 || null,
        amountCharged: charge?.status === "charged" ? toUsd(charge.amountCents) : 0, amountRefunded: toUsd(charge?.refundedCents || 0),
        refundable: charge?.status === "charged" ? toUsd(charge.amountCents - (charge.refundedCents || 0)) : 0,
        failureCode: p.failureCode || null, chargedAt: p.chargedAt || null,
        lateFee: p.lateFee || late ? { status: p.lateFee?.status || late?.status, amount: p.lateFee?.amount ?? (late ? toUsd(late.amountCents) : null), reason: p.lateFee?.reason || late?.reason || null,
          amountRefunded: toUsd(late?.refundedCents || 0), refundable: late?.status === "charged" ? toUsd(late.amountCents - (late.refundedCents || 0)) : 0 } : null,
        refunds,
      },
      hold: p.hold || null, retry: p.retry || null,
      internal: { paymentIntentId: charge?.paymentIntentId || null, connectedAccountId: charge?.connectedAccountId || null, parts: charge?.parts || null,
        holds: (items.find((x) => x.sk === "preauth")?.holds || []).map((h) => ({ id: h.id, kind: h.kind, amount: toUsd(h.amountCents), status: h.status, expiresAt: h.expiresAt || null, purpose: h.purpose || null })),
        applicationFee: charge?.applicationFeeCents != null ? toUsd(charge.applicationFeeCents) : null, carsidoTransfer: charge?.transfer || null,
        split: bill?.split ? Object.fromEntries(Object.entries(bill.split).map(([k, v]) => [k.replace(/Cents$/, ""), toUsd(v)])) : null,
        configVersion: bill?.configVersion || null },
      events: items.filter((x) => x.sk.startsWith("evt#")).map(({ pk, sk, ...e }) => e).sort((a, b) => (a.at < b.at ? -1 : 1)),
    };
  }

  async function staffRefund({ requestId, amount, note, by, kind = "service" }, now = Date.now()) {
    if (!by || !/^staff:/.test(by)) return { error: "by required (staff:<email>)" };
    if (!str(note, 500)) return { error: "note required" };
    const c = await on();
    if (!c) return { error: "payments_disabled" };
    const row = await getRow(requestId);
    if (!row) return { error: "not_found" };
    const sk = kind === "late_fee" ? "latefee" : "charge";
    const claim = await getP(`req#${requestId}`, sk);
    if (!claim || claim.status !== "charged") return { error: "state_changed", reason: "not_charged", status: claim?.status || "none" };
    const refunded = Number(claim.refundedCents || 0);
    const left = claim.amountCents - refunded;
    const cents = amount == null ? left : toCents(amount);
    if (!(cents > 0)) return { error: "invalid_amount", maxRefund: toUsd(left) };
    if (cents > left) return { error: "state_changed", reason: "more_than_refundable", maxRefund: toUsd(left) };
    const s = stripe(c);
    const n = (claim.refunds || []).length + 1;
    // Round 5: a service paid from card holds has several PaymentIntents (primary hold, extra-work hold, off-session rest):
    // refund them in order, each up to what is left on it. A single PaymentIntent keeps the original idempotency key.
    const multi = Array.isArray(claim.parts) && claim.parts.length > 1;
    const parts = multi ? claim.parts.map((p) => ({ ...p })) : [{ id: claim.paymentIntentId, cents: claim.amountCents, feeCents: Number(claim.applicationFeeCents || 0), refundedCents: refunded }];
    let rest = cents; const made = [];
    for (const [i, p] of parts.entries()) {
      const room = p.cents - (p.refundedCents || 0);
      if (rest <= 0 || room <= 0) continue;
      const amt = Math.min(room, rest);
      const rf = await s.post("/v1/refunds", { payment_intent: p.id, amount: amt, ...(Number(p.feeCents || 0) > 0 ? { refund_application_fee: true } : {}), reason: "requested_by_customer",
        metadata: { carsidoRequestId: requestId, by, env, kind } }, { account: claim.connectedAccountId, idempotencyKey: multi ? `carsido-refund-${env}-${kind}-${requestId}-${n}-p${i}-${amt}` : `carsido-refund-${env}-${kind}-${requestId}-${n}-${cents}` });
      p.refundedCents = (p.refundedCents || 0) + amt; rest -= amt; made.push(rf);
    }
    const refund = made[0];
    const out = { refundId: refund.id, ...(made.length > 1 ? { refundIds: made.map((x) => x.id) } : {}), amount: toUsd(cents), status: refund.status };
    // Carsido's top-up (voucher / covered fees) comes back in the same proportion.
    if (kind === "service" && claim.transfer?.id) {
      const back = Math.round(toCents(claim.transfer.amount) * cents / claim.amountCents) - 0;
      if (back > 0) out.transferReversal = await s.post(`/v1/transfers/${claim.transfer.id}/reversals`, { amount: back, metadata: { carsidoRequestId: requestId, by } },
        { idempotencyKey: `carsido-trrev-${env}-${requestId}-${n}` }).then((x) => ({ id: x.id, amount: toUsd(x.amount) })).catch((e) => ({ error: e.code || e.message }));
    }
    if (kind === "service" && claim.taxTransactionId) {
      const full = refunded === 0 && cents === claim.amountCents;
      out.taxReversal = await s.post("/v1/tax/transactions/create_reversal", full
        ? { mode: "full", original_transaction: claim.taxTransactionId, reference: `${requestId}-refund-${n}` }
        : { mode: "partial", original_transaction: claim.taxTransactionId, reference: `${requestId}-refund-${n}`, flat_amount: -cents },
      { account: claim.connectedAccountId, idempotencyKey: `carsido-taxrev-${env}-${requestId}-${n}` }).then((x) => x.id).catch((e) => ({ error: e.code || e.message }));
    }
    const total = refunded + cents;
    await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: `req#${requestId}`, sk }, UpdateExpression: `SET refundedCents = :t, refunds = list_append(if_not_exists(refunds, :e), :r), updatedAt = :n${multi ? ", parts = :parts" : ""}`,
      // charge.refunded (webhook) may already have recorded this refund's total.
      ConditionExpression: "attribute_not_exists(refundedCents) OR refundedCents IN (:was, :t)",
      ExpressionAttributeValues: { ":t": total, ":e": [], ":r": [{ id: refund.id, ...(made.length > 1 ? { ids: made.map((x) => x.id) } : {}), cents, by, note: str(note, 500), at: iso(now) }], ":n": iso(now), ":was": refunded,
        ...(multi ? { ":parts": parts } : {}) } }));
    if (kind === "service") {
      await setPayment(requestId, (cur) => ({ ...cur, status: total >= claim.amountCents ? "refunded" : "partially_refunded", refundedAmount: toUsd(total) }));
    } else {
      await setPayment(requestId, (cur) => ({ ...cur, lateFee: { ...(cur.lateFee || {}), status: total >= claim.amountCents ? "refunded" : "partially_refunded", refundedAmount: toUsd(total) } }));
    }
    await audit(requestId, "refund", { by, note: str(note, 500), amount: toUsd(cents), refundId: refund.id, kind, transferReversal: out.transferReversal || null }, now);
    await sendEmail("refund", row.customerEmail, { firstName: row.customerFirstName, amount: toUsd(cents), card: claim.card || null });
    const view = await staffGet(requestId);
    return { ok: true, ...out, refundedTotal: toUsd(total), payment: view.payment, request: view.request };
  }

  // ── webhook (connected-account events) ─────────────────────────────────
  async function webhook(headers, rawBody, now = Date.now()) {
    const c = await cfg();
    if (!c) return { http: 503, error: "payments_not_configured" };
    const secret = await secretFor(`carsido/stripe/mechanic-connect-webhook-secret/${env}`).catch(() => null);
    const sig = headers["Stripe-Signature"] || headers["stripe-signature"];
    const v = verifyStripeSignature(rawBody, sig, secret, Math.floor(now / 1000), hmacHex);
    if (!v.ok) return { http: 400, error: v.reason };
    const evt = JSON.parse(rawBody);
    if (evt.livemode && c.value.mode !== "live") return { http: 200, ignored: "livemode_event" };
    const obj = evt.data?.object || {};
    if ((obj.metadata?.env || null) !== env) return { http: 200, ignored: "other_env" }; // dev + staging share the Stripe test account
    try { await putP({ pk: "whevt", sk: evt.id, type: evt.type, at: iso(now), ttl: Math.floor(now / 1000) + 30 * 86400 }, "attribute_not_exists(sk)"); }
    catch (e) { if (ccf(e)) return { http: 200, duplicate: true }; throw e; }
    try {
      return { http: 200, handled: await handleEvent(c, evt, obj, now) };
    } catch (e) {
      await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: "whevt", sk: evt.id }, UpdateExpression: "SET failed = :t", ExpressionAttributeValues: { ":t": true } })).catch(() => {});
      // Let Stripe retry: drop the de-dup row so the retry is processed.
      await ddb.send(new (cmd.DeleteCommand)({ TableName: T.payment, Key: { pk: "whevt", sk: evt.id } })).catch(() => {});
      throw e;
    }
  }

  async function handleEvent(c, evt, obj, now) {
    if (evt.type === "account.updated") {
      const id = obj.metadata?.carsidoMechanicUserId;
      const p = id ? await getProfile(id) : null;
      if (!p || p.stripeConnect?.accountId !== obj.id) return "unknown_account";
      const view = connectView(obj);
      let taxReady = !!p.stripeConnect.taxReady;
      if (view.chargesEnabled && !taxReady) taxReady = await ensureTax(c, obj.id, p, obj).catch(() => false);
      await saveConnect(id, view, { taxReady });
      return "account_updated";
    }
    const requestId = obj.metadata?.carsidoRequestId;
    // Round 5: card holds (manual capture) have their own handler (held / released / captured).
    if (obj.metadata?.kind === "hold" && evt.type.startsWith("payment_intent.")) return holds.onWebhook(c, evt, obj, now);
    const kind = obj.metadata?.kind === "late_fee" ? "late_fee" : "service";
    if (evt.type.startsWith("payment_intent.")) {
      if (!requestId) return "no_request";
      if (evt.type === "payment_intent.succeeded") { await finalizeSucceeded(requestId, kind, obj, now); return "succeeded"; }
      if (evt.type === "payment_intent.payment_failed") {
        const row = await getRow(requestId);
        const done = kind === "service" ? row?.payment?.status === "charged" : row?.payment?.lateFee?.status === "charged";
        if (done) return "already_charged";
        const f = obj.last_payment_error || {};
        const code = f.decline_code || f.code || "card_error";
        // An off-session "authentication_required" is turned into requires_action by the inline path (hosted 3-D Secure
        // link); this event can arrive after that. Never let it overwrite requires_action / a newer attempt.
        const cur = kind === "service" ? row?.payment : row?.payment?.lateFee;
        if (cur?.status === "requires_action" && (code === "authentication_required" || (cur.paymentIntentId && cur.paymentIntentId !== obj.id))) return "awaiting_action";
        const live = await stripe(c).get(`/v1/payment_intents/${obj.id}`, {}, { account: evt.account }).catch(() => null);
        if (live && !["requires_payment_method", "canceled"].includes(live.status)) return "stale_event";
        // Round 5: the inline path may already have moved it to failed_final (last automatic retry): keep that.
        const keep = (st) => st === "charged" || st === "failed_final";
        if (kind === "service") await setPayment(requestId, (cur) => (keep(cur.status) ? cur : { ...cur, status: "failed", failureCode: code, failureMessage: customerFailure({ code }), failedAt: iso(now) }));
        else await setPayment(requestId, (cur) => ({ ...cur, lateFee: { ...(cur.lateFee || {}), status: keep(cur.lateFee?.status) ? cur.lateFee.status : "failed", failureCode: code } }));
        await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: `req#${requestId}`, sk: kind === "service" ? "charge" : "latefee" }, UpdateExpression: "SET #s = :f",
          ConditionExpression: "#s <> :c", ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":f": "failed_retryable", ":c": "charged" } })).catch(() => {});
        return "failed";
      }
      if (evt.type === "payment_intent.requires_action") {
        const url = obj.next_action?.redirect_to_url?.url || null;
        if (kind === "service") await setPayment(requestId, (cur) => (cur.status === "charged" ? cur : { ...cur, status: "requires_action", ...(url ? { actionUrl: url } : {}) }));
        return "requires_action";
      }
      return "ignored";
    }
    if (evt.type === "charge.refunded") {
      if (!requestId) return "no_request";
      // A captured hold's charge may belong to the service (parts) or to a late fee taken from the hold.
      const sks = obj.metadata?.kind === "hold" ? ["charge", "latefee"] : [kind === "service" ? "charge" : "latefee"];
      let claim = null, part = null;
      for (const k of sks) {
        const cl = await getP(`req#${requestId}`, k);
        const ps = cl?.parts?.length > 1 ? cl.parts : cl ? [{ id: cl.paymentIntentId, cents: cl.amountCents, refundedCents: Number(cl.refundedCents || 0) }] : [];
        const pt = ps.find((p) => p.id === obj.payment_intent);
        if (pt) { claim = cl; part = pt; break; }
      }
      if (!claim) return "unknown_charge";
      const multi = claim.parts?.length > 1;
      const kindOf = claim.sk === "charge" ? "service" : "late_fee";
      if ((obj.amount_refunded || 0) > Number(part.refundedCents || 0)) {
        // Refunded outside Carsido (the mechanic's dashboard): record it.
        part.refundedCents = obj.amount_refunded;
        const refunded = multi ? claim.parts.reduce((s2, p) => s2 + (p.refundedCents || 0), 0) : obj.amount_refunded;
        await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: claim.pk, sk: claim.sk }, UpdateExpression: `SET refundedCents = :r${multi ? ", parts = :p" : ""}`,
          ExpressionAttributeValues: { ":r": refunded, ...(multi ? { ":p": claim.parts } : {}) } }));
        const status = refunded >= claim.amountCents ? "refunded" : "partially_refunded";
        if (kindOf === "service") await setPayment(requestId, (cur) => ({ ...cur, status, refundedAmount: toUsd(refunded) }));
        await audit(requestId, "refund_external", { amount: toUsd(refunded), chargeId: obj.id }, now);
      }
      return "refund_recorded";
    }
    return "ignored";
  }

  // ── DEV-ONLY test fixtures (test mode + dev env, refused elsewhere) ────
  async function fixtureAccount(c) {
    const saved = await getP("fixture", "connect");
    if (saved?.accountId) return saved.accountId;
    const s = stripe(c);
    const acct = await s.post("/v1/accounts", {
      country: "US", business_type: "individual",
      // Test fixture only: platform-collected requirements so it can be onboarded by API (Stripe forbids
      // that for Express). Production mechanics get the Express / merchant-of-record account above.
      controller: { fees: { payer: "application" }, losses: { payments: "application" }, requirement_collection: "application", stripe_dashboard: { type: "none" } },
      capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
      individual: { first_name: "Jenny", last_name: "Rosen", dob: { day: 1, month: 1, year: 1901 }, ssn_last_4: "0000", id_number: "000000000", email: "jenny.rosen@example.com",
        phone: "+18888675309", address: { line1: "address_full_match", city: "San Francisco", state: "CA", postal_code: "94107" } },
      business_profile: { mcc: "7538", url: "https://carsido.com", support_phone: "+18888675309", product_description: "Mobile auto repair (TEST FIXTURE)" },
      external_account: "btok_us_verified", tos_acceptance: { date: Math.floor(Date.now() / 1000), ip: "8.8.8.8" },
      metadata: { purpose: "carsido-e2e-fixture", env },
    }, { idempotencyKey: `carsido-fixture-${env}-v1` });
    await ensureTax(c, acct.id, { serviceState: "CA" }, acct);
    await putP({ pk: "fixture", sk: "connect", accountId: acct.id, createdAt: new Date().toISOString() });
    return acct.id;
  }

  async function devFixture(b) {
    const c = await cfg();
    if (env !== "dev" || !c || c.value.mode !== "test") return { error: "dev_test_mode_only" };
    const out = {};
    if (b.mechanicUserId) {
      const id = str(b.mechanicUserId, 80);
      const p = await getProfile(id);
      if (!p) return { error: "no_profile" };
      if (b.remove) {
        if (p.stripeConnect?.fixture) await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: id }, UpdateExpression: "REMOVE stripeConnect" }));
        out.mechanic = "removed";
      } else {
        if (p.stripeConnect?.accountId && !p.stripeConnect.fixture) return { error: "mechanic_has_real_account" };
        const acctId = b.accountId && /^acct_/.test(b.accountId) ? b.accountId : await fixtureAccount(c);
        const acct = await stripe(c).get(`/v1/accounts/${acctId}`);
        if (acct.metadata?.purpose !== "carsido-e2e-fixture") return { error: "not_a_fixture_account" };
        const v = connectView(acct);
        await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: id }, UpdateExpression: "SET stripeConnect = :s",
          ExpressionAttributeValues: { ":s": { accountId: acctId, fixture: true, chargesEnabled: v.chargesEnabled, payoutsEnabled: v.payoutsEnabled, detailsSubmitted: v.detailsSubmitted,
            requirementsDue: v.requirementsDue, taxReady: true, updatedAt: new Date().toISOString() } } }));
        out.mechanic = { accountId: acctId, chargesEnabled: v.chargesEnabled };
      }
    }
    if (b.customerUserId) {
      const id = str(b.customerUserId, 80);
      if (b.remove) {
        const r = await listCards(c, id);
        for (const card of r.cards) await stripe(c).post(`/v1/payment_methods/${card.id}/detach`, {}).catch(() => {});
        await ddb.send(new UpdateCommand({ TableName: T.payment, Key: { pk: `cust#${id}`, sk: "stripe" }, UpdateExpression: "REMOVE defaultPaymentMethodId, defaultCard" })).catch(() => {});
        out.customer = "cards_removed";
      } else {
        const row = await ensureCustomer(c, id, null);
        const pm = TEST_CARDS[b.card || "visa"];
        if (!pm) return { error: "card: visa | auth_required | auth_on_setup | decline | insufficient_funds" };
        let si;
        if (ATTACH_ONLY.has(b.card)) {
          // Off-session auth test: attach without a SetupIntent (setup would demand 3DS first), so the charge asks for it.
          const pmo = await stripe(c).post(`/v1/payment_methods/${pm}/attach`, { customer: row.stripeCustomerId }).catch((e) => ({ error: e.code || e.message }));
          if (pmo.error) return { error: pmo.error };
          si = { status: "succeeded", payment_method: pmo.id };
        } else try {
          si = await stripe(c).post("/v1/setup_intents", { customer: row.stripeCustomerId, payment_method: pm, confirm: true, usage: "off_session", payment_method_types: ["card"],
            return_url: returnUrl("fixture"), metadata: { carsidoUserId: id, env, fixture: "true" } });
        } catch (e) { return { error: e.code || e.message }; }
        if (si.status === "succeeded" && b.makeDefault !== false) await stripe(c).post(`/v1/customers/${row.stripeCustomerId}`, { invoice_settings: { default_payment_method: si.payment_method } });
        const r = await listCards(c, id);
        out.customer = { setupIntentStatus: si.status, paymentMethodId: si.payment_method, defaultPaymentMethodId: r.defaultId, cards: r.cards.length };
      }
    }
    return out;
  }

  /** DEV + test mode only: run the budget threshold check for a (test) month with an injected absorbed amount. */
  async function devBudgetCheck(b, now) {
    const c = await cfg();
    if (env !== "dev" || !c || c.value.mode !== "test") return { error: "dev_test_mode_only" };
    const month = /^\d{4}-\d{2}$/.test(b.month || "") ? b.month : null;
    if (!month) return { error: "month YYYY-MM required" };
    if (b.reset) { await ddb.send(new cmd.DeleteCommand({ TableName: T.payment, Key: { pk: "budget", sk: month } })); return { reset: month }; }
    return holds.checkBudget(month, now, { injectAbsorbedUsd: b.absorbedUsd ?? null });
  }

  // Round 5: holds / retries / alerts (paymentsHolds.mjs) get this module's helpers.
  holds = makeHolds({
    ddb, T, cmd, env, log, getP, mergeP, audit, getRow, setPayment, customerRow, listCards, clonePm, actionLink, buildBill, voucherUsdOf, sendEmail, notifyCustomer,
    pushMechanic, opsAlert, onRequestEnded, getProfile, stripe, on, cfg, loadAll, customerFailure, serviceName, finalizeSucceeded, retryChargeCore, chargeLateFee,
  });

  return {
    cfg, on, customerHttp, mechanicSettings, earningsSummary, customerGate, mechanicGate, connectRequired, chargesEnabled, previewBill, onQuoteSent, onBooked,
    decorateDetail, chargeOnComplete, lateFeeQuote, chargeLateFee, staffRefund, staffGet, webhook, devFixture, buildBill, hasCard, listCards,
    holds, retryChargeCore, devBudgetCheck,
  };
}
