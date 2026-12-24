// node --test functions/ZoooomInternalServiceCoverage/test.mjs   (no deps; excluded from the deploy zip)
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifiedStaff, enginePayload, routeOf, statusFor, auditLine, envFromContext, handler } from "./index.mjs";

const POOL = "us-west-2_TXqy6UVpM";
const good = { iss: `https://cognito-idp.us-west-2.amazonaws.com/${POOL}`, token_use: "id", email: "A@B.com", sub: "s" };
const ev = (claims) => ({ requestContext: { authorizer: { claims } } });

test("staff claims: pool, id token, email", () => {
  assert.deepEqual(verifiedStaff(ev(good), POOL), { ok: true, email: "a@b.com", sub: "s" });
  assert.equal(verifiedStaff(ev({ ...good, iss: "https://x/us-west-2_other" }), POOL).reason, "wrong_environment_token");
  assert.equal(verifiedStaff(ev({ ...good, token_use: "access" }), POOL).reason, "id_token_required");
  assert.equal(verifiedStaff({}, POOL).reason, "no_claims");
  assert.equal(verifiedStaff(ev(good), "").reason, "staff_pool_not_configured");
});

test("routes", () => {
  assert.equal(routeOf({ resource: "/service-coverage" }), "");
  assert.equal(routeOf({ resource: "/service-coverage/history" }), "history");
  assert.equal(routeOf({ path: "/dev/service-coverage/check" }), "check");
  assert.equal(routeOf({ resource: "/other" }), null);
});

test("changedBy comes from the token, never the body; only allow-listed fields", () => {
  const p = enginePayload("", "POST", {}, { action: "save", value: { x: 1 }, expectVersion: 3, note: " n ", changedBy: "staff:evil", evil: 1 }, "staff:me@x.com");
  assert.deepEqual(p, { action: "coverage-put", value: { x: 1 }, expectVersion: 3, note: "n", changedBy: "staff:me@x.com" });
  assert.equal(enginePayload("", "POST", {}, { action: "delete" }, "b").invalid, 'action must be "save"');
  assert.deepEqual(enginePayload("", "GET", { states: "nv, or,bad1" }, {}, "b"), { action: "coverage-get", states: ["NV", "OR"] });
  assert.deepEqual(enginePayload("history", "GET", { limit: "500" }, {}, "b"), { action: "coverage-history", limit: 100 });
  assert.deepEqual(enginePayload("check", "GET", { zip: "94107" }, {}, "b"), { action: "coverage-check", zip: "94107" });
  assert.equal(enginePayload("check", "POST", {}, {}, "b").status, 405);
});

test("status mapping + audit line", () => {
  assert.equal(statusFor("version_conflict"), 409);
  assert.equal(statusFor("invalid_config"), 400);
  const a = auditLine("a@b.c", { expectVersion: 2, value: { consumerEnabled: true, regions: [{ id: "nv", enabled: true }, { id: "ca-rest", enabled: false }] } }, { version: 3 });
  assert.deepEqual(a.regionsOn, ["nv"]); assert.equal(a.version, 3); assert.equal(a.ok, true);
});

test("handler: OPTIONS 200, no claims 401, unknown route 404", async () => {
  process.env.STAFF_POOL_ID = POOL;
  assert.equal((await handler({ httpMethod: "OPTIONS" }, {})).statusCode, 200);
  assert.equal((await handler({ httpMethod: "GET", resource: "/service-coverage" }, {})).statusCode, 401);
  assert.equal((await handler({ httpMethod: "GET", resource: "/x", ...ev(good) }, {})).statusCode, 404);
  assert.equal(envFromContext({ invokedFunctionArn: "arn:aws:lambda:us-west-2:1:function:F:Staging" }), "staging");
});
