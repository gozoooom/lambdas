/**
 * ZoooomInternalServiceOffenders: STAFF view of the service offender ledger (Round 3, Dec 24 2026, DEV).
 *
 *   GET  /service-offenders?type=customer|mechanic   -> {type, offenders:[{subjectId, status, offenses90d, since?,
 *                                                       lastAt, liftedAt, legacyStrikes?, events:[{at, kind, offense,
 *                                                       requestId, jobId, hoursBefore, reason, by, note}]}]}
 *   POST /service-offenders {action:"lift", subjectId, type, note}
 *                                                    -> {ok, subjectId, type, previous, standing}
 *
 * Internal staff API (ZoooomInternalUserAPI dev 0ntan6ver9), Cognito authorizer ZoooomInternalStaffAuth.
 * Same pattern as ZoooomInternalServiceCoverage: the rules and data live in CarsidoMechanicEngine
 * (IAM direct-invoke offenders-list / offenders-lift); this function verifies the staff token (issuer = THIS
 * env's staff pool, id token, email), forwards allow-listed fields only, sets by = "staff:<email>" from the
 * verified claims (never the body), and writes one audit line per lift. The engine ALSO writes the lift into
 * its append-only ledger (who/when/note/previous status).
 *
 * ENV: STAFF_POOL_ID (required; fail closed), ENGINE_FUNCTION (default CarsidoMechanicEngine).
 */
const REGION = process.env.AWS_REGION || "us-west-2";
const ENGINE = process.env.ENGINE_FUNCTION || "CarsidoMechanicEngine";
let sdk;
const loadSdk = async () => {
  if (sdk) return sdk;
  const l = await import("@aws-sdk/client-lambda");
  sdk = { lambda: new l.LambdaClient({ region: REGION }), InvokeCommand: l.InvokeCommand };
  return sdk;
};

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,Authorization" };
const reply = (statusCode, body) => ({ statusCode, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body) });
const str = (v, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const TYPES = ["customer", "mechanic"];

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

/** Engine payload from allow-listed fields; `by` from the token. */
export function enginePayload(method, q, b, by) {
  if (method === "GET") {
    const type = str(q.type, 20) || "customer";
    if (!TYPES.includes(type)) return { invalid: "type: customer | mechanic" };
    return { action: "offenders-list", type, limit: Math.min(Math.max(parseInt(q.limit, 10) || 100, 1), 200) };
  }
  if (method === "POST") {
    if (b.action !== "lift") return { invalid: 'action must be "lift"' };
    const type = str(b.type, 20);
    if (!TYPES.includes(type)) return { invalid: "type: customer | mechanic" };
    const subjectId = str(b.subjectId, 80);
    if (!subjectId) return { invalid: "subjectId required" };
    const note = str(b.note, 500);
    if (!note || note.length < 3) return { invalid: "note required (why the block/pause is lifted)" };
    return { action: "offenders-lift", type, subjectId, note, by };
  }
  return { invalid: "method_not_allowed", status: 405 };
}

export const auditLine = (staff, p, result) => ({ audit: "service-offenders", staff, action: "lift", type: p.type, subjectId: p.subjectId,
  previous: result?.previous?.status ?? null, now: result?.standing?.status ?? null, ok: !!result?.ok, error: result?.error ? String(result.error).slice(0, 80) : null,
  at: new Date().toISOString() });

async function invokeEngine(env, payload) {
  const { lambda, InvokeCommand } = await loadSdk();
  const r = await lambda.send(new InvokeCommand({ FunctionName: `${ENGINE}:${ALIAS[env]}`, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify(payload)) }));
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
  if (!/\/service-offenders$/.test(String(event?.resource || event?.path || ""))) return reply(404, { error: "not_found" });
  let b = {};
  if (event.httpMethod === "POST") { try { b = parseBody(event); } catch { return reply(400, { error: "invalid_json" }); } }
  const payload = enginePayload(event.httpMethod, event.queryStringParameters || {}, b, `staff:${staff.email}`);
  if (payload.invalid) return reply(payload.status || 400, { error: payload.invalid });
  try {
    const result = await invokeEngine(env, payload);
    if (payload.action === "offenders-lift") console.log(JSON.stringify(auditLine(staff.email, payload, result)));
    if (result?.error) return reply(result.error === "unknown_action" || result.error === "config_missing" ? 503 : 400, result);
    return reply(200, result);
  } catch (e) {
    console.error("ZoooomInternalServiceOffenders", payload.action, e?.name, e?.message);
    return reply(e.status || 500, { error: e.status === 502 ? "engine_error" : "internal" });
  }
};
