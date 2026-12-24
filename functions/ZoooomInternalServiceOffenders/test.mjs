// node --test functions/ZoooomInternalServiceOffenders/test.mjs   (no deps; excluded from the deploy zip)
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifiedStaff, enginePayload, envFromContext, handler, auditLine } from "./index.mjs";

const POOL = "us-west-2_TXqy6UVpM";
const good = { iss: `https://cognito-idp.us-west-2.amazonaws.com/${POOL}`, token_use: "id", email: "A@B.com", sub: "s" };
const ev = (claims) => ({ requestContext: { authorizer: { claims } } });

test("staff claims: pool, id token, email", () => {
  assert.deepEqual(verifiedStaff(ev(good), POOL), { ok: true, email: "a@b.com", sub: "s" });
  assert.equal(verifiedStaff(ev({ ...good, iss: "https://x/us-west-2_other" }), POOL).reason, "wrong_environment_token");
  assert.equal(verifiedStaff(ev({ ...good, token_use: "access" }), POOL).reason, "id_token_required");
  assert.equal(verifiedStaff(ev(good), "").reason, "staff_pool_not_configured");
});

test("lift: by comes from the token, never the body; note required; allow-listed fields only", () => {
  assert.deepEqual(enginePayload("POST", {}, { action: "lift", type: "mechanic", subjectId: " m1 ", note: " ok now ", by: "staff:evil", extra: 1 }, "staff:me@x.com"),
    { action: "offenders-lift", type: "mechanic", subjectId: "m1", note: "ok now", by: "staff:me@x.com" });
  assert.ok(enginePayload("POST", {}, { action: "lift", type: "mechanic", subjectId: "m1" }, "b").invalid);
  assert.ok(enginePayload("POST", {}, { action: "lift", type: "admin", subjectId: "m1", note: "xxx" }, "b").invalid);
  assert.ok(enginePayload("POST", {}, { action: "delete" }, "b").invalid);
  assert.deepEqual(enginePayload("GET", { type: "mechanic", limit: "999" }, {}, "b"), { action: "offenders-list", type: "mechanic", limit: 200 });
  assert.ok(enginePayload("GET", { type: "x" }, {}, "b").invalid);
  assert.equal(enginePayload("DELETE", {}, {}, "b").status, 405);
});

test("env from alias; handler refuses without staff claims; audit line has no free text", async () => {
  assert.equal(envFromContext({ invokedFunctionArn: "arn:...:function:F:Prod" }), "prod");
  assert.equal(envFromContext({ invokedFunctionArn: "arn:...:function:F:Dev" }), "dev");
  process.env.STAFF_POOL_ID = POOL;
  assert.equal((await handler({ httpMethod: "GET", resource: "/service-offenders" }, {})).statusCode, 401);
  const a = auditLine("me@x.com", { type: "customer", subjectId: "c1", note: "secret note" }, { ok: true, previous: { status: "blocked" }, standing: { status: "ok" } });
  assert.equal(JSON.stringify(a).includes("secret note"), false);
  assert.deepEqual([a.previous, a.now], ["blocked", "ok"]);
});
