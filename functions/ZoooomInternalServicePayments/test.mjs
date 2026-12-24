// node --test functions/ZoooomInternalServicePayments/test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { enginePayload, verifiedStaff, statusFor, handler } from "./index.mjs";

test("payload: by comes from the token, note required, amount in dollars", () => {
  assert.deepEqual(enginePayload("GET", { requestId: "srq_abc123" }, {}, "staff:a@b.c"), { action: "payments-get", requestId: "srq_abc123" });
  assert.equal(enginePayload("POST", {}, { action: "refund", requestId: "srq_abc123" }, "staff:a@b.c").invalid, "note required");
  const p = enginePayload("POST", {}, { action: "refund", requestId: "srq_abc123", note: "bad job", amount: 10.5, by: "staff:evil@x" }, "staff:a@b.c");
  assert.equal(p.by, "staff:a@b.c"); assert.equal(p.amount, 10.5); assert.equal(p.kind, "service");
  assert.ok(enginePayload("POST", {}, { action: "refund", requestId: "srq_abc123", note: "x", amount: 1.005 }, "s").invalid);
  assert.equal(enginePayload("POST", {}, { action: "refund", requestId: "srq_abc123", note: "x" }, "s").amount, null);
});
test("staff token must come from this env's staff pool", () => {
  const ev = (iss) => ({ requestContext: { authorizer: { claims: { iss, email: "A@B.co", token_use: "id" } } } });
  assert.equal(verifiedStaff(ev("https://x/us-west-2_TXqy6UVpM"), "us-west-2_TXqy6UVpM").email, "a@b.co");
  assert.equal(verifiedStaff(ev("https://x/other"), "us-west-2_TXqy6UVpM").ok, false);
});
test("errors map to http", () => {
  assert.equal(statusFor("state_changed"), 409); assert.equal(statusFor("not_found"), 404); assert.equal(statusFor("invalid_amount"), 400);
});
test("no token -> 401", async () => {
  process.env.STAFF_POOL_ID = "p";
  assert.equal((await handler({ httpMethod: "GET", resource: "/service-payments" }, {})).statusCode, 401);
});
