import { test } from "node:test";
import assert from "node:assert/strict";
import { verifiedStaff, enginePayload, auditLine, envFromContext, describeCredential, ACTIONS } from "./index.mjs";

const POOL = "us-west-2_TXqy6UVpM";
const ev = (claims) => ({ requestContext: { authorizer: { claims } } });

test("staff claims: pool, id token, email", () => {
  const good = { iss: `https://cognito-idp.us-west-2.amazonaws.com/${POOL}`, token_use: "id", email: "A@B.com", sub: "s" };
  assert.deepEqual(verifiedStaff(ev(good), POOL), { ok: true, email: "a@b.com", sub: "s" });
  assert.equal(verifiedStaff(ev({ ...good, iss: "https://x/us-west-2_other" }), POOL).reason, "wrong_environment_token");
  assert.equal(verifiedStaff(ev({ ...good, token_use: "access" }), POOL).reason, "id_token_required");
  assert.equal(verifiedStaff(ev({ ...good, email: "" }), POOL).reason, "no_email_claim");
  assert.equal(verifiedStaff({}, POOL).reason, "no_claims");
  assert.equal(verifiedStaff(ev(good), "").reason, "staff_pool_not_configured");
});

test("by always comes from the token, never the body", () => {
  const p = enginePayload("staff-review-credential", { mechanicUserId: "m", credentialId: "c", decision: "rejected", note: "blurry", by: "staff:evil" }, "staff:me@x.com");
  assert.equal(p.by, "staff:me@x.com");
  const bg = enginePayload("staff-set-background", { mechanicUserId: "m", status: "clear", by: "x" }, "staff:me@x.com");
  assert.equal(bg.by, "staff:me@x.com");
});

test("review payload drops unknown fields and passes override only when true", () => {
  const p = enginePayload("staff-review-credential", { mechanicUserId: "m", credentialId: "c", decision: "verified", overrideNameMatch: "yes", evil: 1, aseAreas: ["A5", 7] }, "staff:a@b.c");
  assert.equal(p.overrideNameMatch, undefined);
  assert.equal(p.evil, undefined);
  assert.deepEqual(p.aseAreas, ["A5", "7"]);
  assert.equal(enginePayload("staff-review-credential", { overrideNameMatch: true }, "b").overrideNameMatch, true);
});

test("unknown actions are not forwarded", () => {
  assert.equal(enginePayload("config-put", {}, "b"), null);
  assert.equal(Object.hasOwn(ACTIONS, "book"), false);
});

test("audit line has ids and decision only", () => {
  const a = auditLine("me@x.com", "staff-review-credential", { mechanicUserId: "m", credentialId: "c", decision: "rejected", note: "secret", number: "ARD-1" }, { ok: true });
  assert.equal(a.decision, "rejected");
  assert.equal(JSON.stringify(a).includes("secret"), false);
  assert.equal(JSON.stringify(a).includes("ARD-1"), false);
});

test("env from alias", () => {
  assert.equal(envFromContext({ invokedFunctionArn: "arn:aws:lambda:us-west-2:1:function:F:Dev" }), "dev");
  assert.equal(envFromContext({ invokedFunctionArn: "arn:aws:lambda:us-west-2:1:function:F:Prod" }), "prod");
  assert.equal(envFromContext({ invokedFunctionArn: "arn:aws:lambda:us-west-2:1:function:F" }), "dev");
});

test("lookup link from config", () => {
  const types = { state_repair_registration: { label: "State", byState: { CA: { label: "BAR ARD", lookupUrl: "https://search.dca.ca.gov/" } } } };
  assert.deepEqual(describeCredential(types, { type: "state_repair_registration", state: "CA" }), { typeLabel: "BAR ARD", lookupUrl: "https://search.dca.ca.gov/" });
  assert.deepEqual(describeCredential(types, { type: "ase", state: "CA" }), { typeLabel: "ase", lookupUrl: null });
});
