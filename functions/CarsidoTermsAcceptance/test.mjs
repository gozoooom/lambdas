// node --test functions/CarsidoTermsAcceptance/test.mjs   (no deps; excluded from the deploy zip)
import { test } from "node:test";
import assert from "node:assert/strict";
import { handle, routeOf, callerFor, validateConfig, buildStatus, parseAccept, acceptanceRow } from "./terms.mjs";

const CUST = "us-west-2_YbCcOFoOH";
const MECH = "us-west-2_txbLud6fS";
const DEV_CTX = { invokedFunctionArn: "arn:aws:lambda:us-west-2:1:function:CarsidoTermsAcceptance:Dev" };
const PROD_CTX = { invokedFunctionArn: "arn:aws:lambda:us-west-2:1:function:CarsidoTermsAcceptance:Prod" };
const claims = (pool, sub = "u1", extra = {}) => ({ sub, iss: `https://cognito-idp.us-west-2.amazonaws.com/${pool}`, token_use: "id", email: "a@b.co", ...extra });

const CONFIG = (cv = "2027-01-draft", mv = "2027-01-draft", version = 1) => ({
  subject: "config#terms", sk: `v#${String(version).padStart(10, "0")}`, version,
  value: {
    customer: [{ documentType: "customer-terms", version: cv, url: "https://dev.carsido.com/terms/service", title: "T", summary: ["a"], draft: true }],
    mechanic: [{ documentType: "mechanic-terms", version: mv, url: "https://dev.example.com/mechanics/terms/mechanic", draft: true }],
  },
});

function memStore(config) {
  const rows = [];
  return {
    rows,
    config,
    async latestConfig() { return this.config; },
    async acceptances(subject) { return rows.filter((r) => r.subject === subject).sort((a, b) => (a.sk < b.sk ? 1 : -1)); },
    async putAcceptance(row) {
      if (rows.some((r) => r.subject === row.subject && r.sk === row.sk)) throw new Error("ConditionalCheckFailed");
      rows.push(row);
    },
  };
}
const ev = (resource, method, cl, body, headers = {}) => ({
  resource, httpMethod: method, headers,
  body: body === undefined ? null : JSON.stringify(body),
  requestContext: { authorizer: cl ? { claims: cl } : undefined, identity: { sourceIp: "203.0.113.9", userAgent: "UA/1" } },
});
const parse = (r) => ({ status: r.statusCode, body: JSON.parse(r.body) });
let clock = 0;
const now = () => new Date(Date.UTC(2026, 11, 24, 12, 0, 0) + (clock += 1000));

test("routes map to a side", () => {
  assert.deepEqual(routeOf({ resource: "/TermsStatus" }), { side: "customer", op: "status" });
  assert.deepEqual(routeOf({ resource: "/TermsAccept" }), { side: "customer", op: "accept" });
  assert.deepEqual(routeOf({ resource: "/MechanicTermsStatus" }), { side: "mechanic", op: "status" });
  assert.deepEqual(routeOf({ resource: "/MechanicTermsAccept" }), { side: "mechanic", op: "accept" });
  assert.equal(routeOf({ resource: "/Other" }), null);
});

test("issuer bound to side and env", () => {
  assert.equal(callerFor("customer", ev("/TermsStatus", "GET", claims(CUST)), DEV_CTX, {}).ok, true);
  assert.equal(callerFor("customer", ev("/TermsStatus", "GET", claims(MECH)), DEV_CTX, {}).reason, "wrong_environment_token");
  assert.equal(callerFor("mechanic", ev("/x", "GET", claims(CUST)), DEV_CTX, {}).reason, "wrong_environment_token");
  assert.equal(callerFor("customer", ev("/x", "GET", claims(CUST)), PROD_CTX, {}).reason, "wrong_environment_token");
  assert.equal(callerFor("customer", ev("/x", "GET", claims(CUST, "u", { token_use: "access" })), DEV_CTX, {}).reason, "not_an_id_token");
  assert.equal(callerFor("customer", ev("/x", "GET", null), DEV_CTX, {}).reason, "no_verified_claims");
  assert.equal(callerFor("customer", ev("/x", "GET", claims(CUST, "u", { email_verified: "false" })), DEV_CTX, {}).email, null);
});

test("config validation", () => {
  assert.deepEqual(validateConfig(CONFIG().value), []);
  assert.ok(validateConfig({ customer: [], mechanic: [] }).length >= 2);
  assert.ok(validateConfig({ ...CONFIG().value, customer: [{ documentType: "customer-terms", version: "bad version", url: "http://x" }] }).length >= 2);
  assert.ok(validateConfig(null).length);
});

test("accept body validation; who/when never from the body", () => {
  assert.equal(parseAccept({ documentType: "customer-terms" }).error, "invalid_version");
  assert.equal(parseAccept({ documentType: "X", version: "1" }).error, "invalid_document_type");
  assert.equal(parseAccept({ documentType: "customer-terms", version: "1", appSurface: "tv" }).error, "invalid_app_surface");
  assert.equal(parseAccept({ documentType: "customer-terms", version: "1", locale: "<script>" }).error, "invalid_locale");
  assert.deepEqual(parseAccept({ documentType: "customer-terms", version: "1", acceptedAt: "1999", userSub: "evil" }),
    { documentType: "customer-terms", version: "1", appSurface: "web", source: "gate", locale: null });
});

test("status before/after, exact log row, idempotent repeat", async () => {
  const store = memStore(CONFIG());
  let r = parse(await handle(ev("/TermsStatus", "GET", claims(CUST)), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.status, 200);
  assert.equal(r.body.accepted, false);
  assert.deepEqual(r.body.pending, ["customer-terms"]);
  assert.equal(r.body.required[0].version, "2027-01-draft");
  assert.equal(r.body.required[0].draft, true);

  r = parse(await handle(ev("/TermsAccept", "POST", claims(CUST), { documentType: "customer-terms", version: "2027-01-draft", locale: "en-US" },
    { "X-Carsido-Proxy": "carsido-web", "x-carsido-client-ip": "198.51.100.7, 10.0.0.1", "x-carsido-user-agent": "Mozilla/5.0 Test" }), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.status, 201);
  assert.equal(r.body.status.accepted, true);
  assert.equal(store.rows.length, 1);
  const row = store.rows[0];
  assert.equal(row.subject, "customer#u1");
  assert.equal(row.sk, `${row.acceptedAt}#customer-terms@2027-01-draft`);
  assert.match(row.acceptedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(row.ip, "198.51.100.7");
  assert.equal(row.sourceIp, "203.0.113.9");
  assert.equal(row.ipReportedBy, "web-proxy");
  assert.equal(row.userAgent, "Mozilla/5.0 Test");
  assert.equal(row.appSurface, "web");
  assert.equal(row.locale, "en-US");
  assert.equal(row.source, "gate");
  assert.equal(row.email, "a@b.co");

  r = parse(await handle(ev("/TermsAccept", "POST", claims(CUST), { documentType: "customer-terms", version: "2027-01-draft" }), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.status, 200);
  assert.equal(r.body.idempotent, true);
  assert.equal(store.rows.length, 1);
});

test("version bump forces re-accept; stale version refused", async () => {
  const store = memStore(CONFIG());
  await handle(ev("/TermsAccept", "POST", claims(CUST), { documentType: "customer-terms", version: "2027-01-draft" }), DEV_CTX, store, { now, env: {} });
  store.config = CONFIG("2027-02-draft", "2027-01-draft", 2);
  let r = parse(await handle(ev("/TermsStatus", "GET", claims(CUST)), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.body.accepted, false);
  assert.equal(r.body.configVersion, 2);
  assert.equal(r.body.acceptances[0].version, "2027-01-draft");
  r = parse(await handle(ev("/TermsAccept", "POST", claims(CUST), { documentType: "customer-terms", version: "2027-01-draft" }), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.status, 409);
  assert.equal(r.body.currentVersion, "2027-02-draft");
  r = parse(await handle(ev("/TermsAccept", "POST", claims(CUST), { documentType: "customer-terms", version: "2027-02-draft" }), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.status, 201);
  assert.equal(store.rows.length, 2);
  // rolling back to the old version: the old acceptance still counts (it was agreed to)
  store.config = CONFIG("2027-01-draft", "2027-01-draft", 3);
  r = parse(await handle(ev("/TermsStatus", "GET", claims(CUST)), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.body.accepted, true);
});

test("mechanic side is separate from customer side", async () => {
  const store = memStore(CONFIG());
  await handle(ev("/TermsAccept", "POST", claims(CUST), { documentType: "customer-terms", version: "2027-01-draft" }), DEV_CTX, store, { now, env: {} });
  let r = parse(await handle(ev("/MechanicTermsStatus", "GET", claims(MECH)), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.body.accepted, false);
  assert.deepEqual(r.body.pending, ["mechanic-terms"]);
  r = parse(await handle(ev("/MechanicTermsAccept", "POST", claims(MECH), { documentType: "customer-terms", version: "2027-01-draft" }), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, "unknown_document_type");
  r = parse(await handle(ev("/MechanicTermsAccept", "POST", claims(MECH), { documentType: "mechanic-terms", version: "2027-01-draft", appSurface: "ios" }), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.status, 201);
  const row = store.rows.find((x) => x.subject === "mechanic#u1");
  assert.equal(row.appSurface, "ios");
  assert.equal(row.ip, "203.0.113.9");
  assert.equal(row.ipReportedBy, "gateway");
  assert.equal(row.userAgent, "UA/1");
  // a customer token on a mechanic route is refused
  r = parse(await handle(ev("/MechanicTermsStatus", "GET", claims(CUST)), DEV_CTX, store, { now, env: {} }));
  assert.equal(r.status, 401);
});

test("errors: method, missing config, bad json", async () => {
  const store = memStore(CONFIG());
  assert.equal((await handle(ev("/TermsStatus", "POST", claims(CUST)), DEV_CTX, store, { now, env: {} })).statusCode, 405);
  assert.equal((await handle({ ...ev("/TermsAccept", "POST", claims(CUST)), body: "{" }, DEV_CTX, store, { now, env: {} })).statusCode, 400);
  store.config = null;
  assert.equal((await handle(ev("/TermsStatus", "GET", claims(CUST)), DEV_CTX, store, { now, env: {} })).statusCode, 503);
  assert.equal((await handle({ httpMethod: "OPTIONS", resource: "/TermsStatus" }, DEV_CTX, store)).statusCode, 200);
});

test("buildStatus with no rows", () => {
  const s = buildStatus("customer", CONFIG(), []);
  assert.equal(s.accepted, false);
  assert.deepEqual(s.acceptances, []);
  const row = acceptanceRow({ side: "customer", caller: { sub: "s", email: null, env: "dev" }, fields: { documentType: "customer-terms", version: "1", appSurface: "web", source: "signup", locale: null }, event: { headers: { "Accept-Language": "es-MX,es;q=0.9" } }, now: new Date(0) });
  assert.equal(row.locale, "es-MX");
  assert.equal(row.source, "signup");
  assert.equal(row.ip, null);
});
