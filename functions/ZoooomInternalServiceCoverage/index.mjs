/**
 * ZoooomInternalServiceCoverage: the STAFF side of consumer service coverage
 * (where the mobile-mechanic service is shown to customers; Dec 23 2026).
 *
 *   GET  /service-coverage                 -> {value, version, changedAt, changedBy, counties, waitlist}
 *                                             ?states=NV,OR adds county lists for states not split yet
 *   POST /service-coverage {action:"save", value, expectVersion, note}
 *                                          -> {version} | 409 stale version | 400 {error, details}
 *   GET  /service-coverage/history?limit=20 -> {history:[{version, changedAt, changedBy, note, summary}]}
 *   GET  /service-coverage/check?zip=      -> the same body the public GET /ServiceCoverage returns
 *
 * Internal staff API (ZoooomInternalUserAPI), Cognito authorizer ZoooomInternalStaffAuth.
 * Same pattern as ZoooomInternalMechanicOnboarding: the rules and data live in
 * CarsidoMechanicEngine (IAM direct-invoke actions coverage-*); this function
 *   - verifies the staff token (issuer = THIS env's staff pool, id token, email),
 *   - forwards allow-listed fields only,
 *   - sets changedBy = "staff:<email>" from the verified claims, never from the body,
 *   - writes one audit line per save (who, versions, on/off counts; no emails of customers).
 * The engine alias follows this function's own invoked alias (Dev/Staging/Prod).
 *
 * ENV: STAFF_POOL_ID (required; fail closed), ENGINE_FUNCTION (default CarsidoMechanicEngine).
 */
let sdk;
const loadSdk = async () => {
  if (sdk) return sdk;
  const l = await import("@aws-sdk/client-lambda");
  sdk = { lambda: new l.LambdaClient({ region: REGION }), InvokeCommand: l.InvokeCommand };
  return sdk;
};

const REGION = process.env.AWS_REGION || "us-west-2";
const ENGINE = process.env.ENGINE_FUNCTION || "CarsidoMechanicEngine";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
};
const reply = (statusCode, body) => ({ statusCode, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body) });
const str = (v, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

export function envFromContext(context) {
  const q = (context?.invokedFunctionArn || "").split(":").pop() || "";
  if (/staging/i.test(q)) return "staging";
  if (/prod/i.test(q)) return "prod";
  return "dev";
}
const ALIAS = { dev: "Dev", staging: "Staging", prod: "Prod" };

/** The staff member, from the authorizer's verified claims only. */
export function verifiedStaff(event, poolId) {
  const c = event?.requestContext?.authorizer?.claims || event?.requestContext?.authorizer?.jwt?.claims;
  if (!c) return { ok: false, reason: "no_claims" };
  if (!poolId) return { ok: false, reason: "staff_pool_not_configured" };
  if (!String(c.iss || "").endsWith(`/${poolId}`)) return { ok: false, reason: "wrong_environment_token" };
  if (c.token_use && c.token_use !== "id") return { ok: false, reason: "id_token_required" };
  const email = String(c.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) return { ok: false, reason: "no_email_claim" };
  return { ok: true, email, sub: c.sub || null };
}

/** Which sub-route: "" | "history" | "check" | null (unknown). */
export function routeOf(event) {
  const p = String(event?.resource || event?.path || "");
  if (/\/service-coverage\/history$/.test(p)) return "history";
  if (/\/service-coverage\/check$/.test(p)) return "check";
  if (/\/service-coverage$/.test(p)) return "";
  return null;
}

/** Engine payload for a request, built from allow-listed fields; changedBy from the token. */
export function enginePayload(route, method, q, b, by) {
  if (route === "" && method === "GET") {
    const states = String(q.states || "").split(",").map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s)).slice(0, 60);
    return { action: "coverage-get", ...(states.length ? { states } : {}) };
  }
  if (route === "" && method === "POST") {
    if (b.action !== "save") return { invalid: "action must be \"save\"" };
    return { action: "coverage-put", value: b.value, expectVersion: b.expectVersion, note: str(b.note, 300) || undefined, changedBy: by };
  }
  if (route === "history" && method === "GET") return { action: "coverage-history", limit: Math.min(Math.max(parseInt(q.limit, 10) || 20, 1), 100) };
  if (route === "check" && method === "GET") return { action: "coverage-check", zip: str(q.zip, 10) };
  return { invalid: "method_not_allowed", status: 405 };
}

export function statusFor(err) {
  const e = String(err || "");
  if (e === "version_conflict") return 409;
  if (e === "config_missing" || e === "unknown_action") return 503;
  return 400;
}

/** Who, versions and counts only. */
export function auditLine(staff, payload, result) {
  const regions = Array.isArray(payload?.value?.regions) ? payload.value.regions : [];
  return {
    audit: "service-coverage", staff, action: "save", expectVersion: payload?.expectVersion ?? null, version: result?.version ?? null,
    consumerEnabled: payload?.value?.consumerEnabled ?? null, regionsOn: regions.filter((r) => r?.enabled === true).map((r) => r.id).slice(0, 100),
    ok: !result?.error, error: result?.error ? String(result.error).slice(0, 80) : null, at: new Date().toISOString(),
  };
}

async function invokeEngine(env, payload) {
  const { lambda, InvokeCommand } = await loadSdk();
  const r = await lambda.send(new InvokeCommand({
    FunctionName: `${ENGINE}:${ALIAS[env]}`, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify(payload)),
  }));
  if (r.FunctionError) { const e = new Error("engine_error"); e.status = 502; throw e; }
  return JSON.parse(r.Payload ? Buffer.from(r.Payload).toString("utf8") : "null");
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  const b = JSON.parse(raw);
  return b && typeof b === "object" && !Array.isArray(b) ? b : {};
}

export const handler = async (event, context) => {
  if (event?.httpMethod === "OPTIONS") return reply(200, {});
  const env = envFromContext(context);
  const staff = verifiedStaff(event, process.env.STAFF_POOL_ID);
  if (!staff.ok) return reply(401, { error: "unauthorized", reason: staff.reason });
  const route = routeOf(event);
  if (route === null) return reply(404, { error: "not_found" });

  let b = {};
  if (event.httpMethod === "POST") { try { b = parseBody(event); } catch { return reply(400, { error: "invalid_json" }); } }
  const payload = enginePayload(route, event.httpMethod, event.queryStringParameters || {}, b, `staff:${staff.email}`);
  if (payload.invalid) return reply(payload.status || 400, { error: payload.invalid });
  try {
    const result = await invokeEngine(env, payload);
    if (payload.action === "coverage-put") console.log(JSON.stringify(auditLine(staff.email, payload, result)));
    if (result?.error) return reply(statusFor(result.error), result);
    return reply(200, result);
  } catch (e) {
    if (payload.action === "coverage-put") console.log(JSON.stringify(auditLine(staff.email, payload, { error: e?.name || "internal" })));
    console.error("ZoooomInternalServiceCoverage", payload.action, e?.name, e?.message);
    return reply(e.status || 500, { error: e.status === 502 ? "engine_error" : "internal" });
  }
};
