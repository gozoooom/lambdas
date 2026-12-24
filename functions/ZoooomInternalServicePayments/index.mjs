/**
 * ZoooomInternalServicePayments: the STAFF side of customer service payments (Round 3, Dec 24 2026, DEV).
 *
 *   GET  /service-payments?requestId=   -> {request:{requestId,status,customerName,mechanicName}, bill, payment:{status,
 *                                          cardBrand, cardLast4, amountCharged, amountRefunded, refundable, lateFee?,
 *                                          refunds:[{amount, at, by, note, kind}]}, internal:{...}, events:[...]}
 *   POST /service-payments {action:"refund", requestId, amount? (dollars; omitted = all that is left), note, kind?}
 *                                       -> {ok, refundId, amount, refundedTotal, payment, request}
 *                                          409 {error:"state_changed"} | 400 {error} | 404 not_found
 *
 * Internal staff API (ZoooomInternalUserAPI), Cognito authorizer ZoooomInternalStaffAuth. Same pattern as
 * ZoooomInternalServiceCoverage: the money logic lives in CarsidoMechanicEngine (direct-invoke actions
 * payments-get / payments-refund); this function verifies the staff token (issuer = THIS env's staff pool,
 * id token, email), forwards allow-listed fields only, sets by = "staff:<email>" from the verified claims
 * (never from the body), requires a note for every refund, and writes one audit line per refund.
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
const RID = /^[A-Za-z0-9_-]{4,80}$/;

export function envFromContext(context) {
  const q = (context?.invokedFunctionArn || "").split(":").pop() || "";
  if (/staging/i.test(q)) return "staging";
  if (/prod/i.test(q)) return "prod";
  return "dev";
}
const ALIAS = { dev: "Dev", staging: "Staging", prod: "Prod" };

export function verifiedStaff(event, poolId) {
  const c = event?.requestContext?.authorizer?.claims || event?.requestContext?.authorizer?.jwt?.claims;
  if (!c) return { ok: false, reason: "no_claims" };
  if (!poolId) return { ok: false, reason: "staff_pool_not_configured" };
  if (!String(c.iss || "").endsWith(`/${poolId}`)) return { ok: false, reason: "wrong_environment_token" };
  if (c.token_use && c.token_use !== "id") return { ok: false, reason: "id_token_required" };
  const email = String(c.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) return { ok: false, reason: "no_email_claim" };
  return { ok: true, email };
}

/** Engine payload from allow-listed fields; `by` from the token only. */
export function enginePayload(method, q, b, by) {
  if (method === "GET") {
    const requestId = str(q.requestId, 80);
    if (!requestId || !RID.test(requestId)) return { invalid: "requestId required" };
    return { action: "payments-get", requestId };
  }
  if (method === "POST") {
    if (b.action !== "refund") return { invalid: 'action must be "refund"' };
    const requestId = str(b.requestId, 80);
    if (!requestId || !RID.test(requestId)) return { invalid: "requestId required" };
    const note = str(b.note, 500);
    if (!note) return { invalid: "note required" };
    let amount = null;
    if (b.amount !== undefined && b.amount !== null && b.amount !== "") {
      amount = Number(b.amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100000 || Math.round(amount * 100) !== amount * 100) return { invalid: "amount: dollars, > 0, at most 2 decimals" };
    }
    return { action: "payments-refund", requestId, amount, note, by, kind: b.kind === "late_fee" ? "late_fee" : "service" };
  }
  return { invalid: "method_not_allowed", status: 405 };
}

export function statusFor(err) {
  const e = String(err || "");
  if (e === "not_found") return 404;
  if (e === "state_changed" || e === "payment_busy") return 409;
  if (e === "payments_disabled" || e === "config_missing") return 503;
  return 400;
}

async function invokeEngine(env, payload) {
  const { lambda, InvokeCommand } = await loadSdk();
  const r = await lambda.send(new InvokeCommand({ FunctionName: `${ENGINE}:${ALIAS[env]}`, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify(payload)) }));
  if (r.FunctionError) { const e = new Error("engine_error"); e.status = 502; throw e; }
  return JSON.parse(r.Payload ? Buffer.from(r.Payload).toString("utf8") : "null");
}

export const handler = async (event, context) => {
  if (event?.httpMethod === "OPTIONS") return reply(200, {});
  const env = envFromContext(context);
  const staff = verifiedStaff(event, process.env.STAFF_POOL_ID);
  if (!staff.ok) return reply(401, { error: "unauthorized", reason: staff.reason });
  if (!/\/service-payments$/.test(String(event?.resource || event?.path || ""))) return reply(404, { error: "not_found" });
  let b = {};
  if (event.httpMethod === "POST") {
    try { const raw = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : (event.body || "{}"); b = JSON.parse(raw) || {}; }
    catch { return reply(400, { error: "invalid_json" }); }
  }
  const payload = enginePayload(event.httpMethod, event.queryStringParameters || {}, b, `staff:${staff.email}`);
  if (payload.invalid) return reply(payload.status || 400, { error: payload.invalid });
  try {
    const result = await invokeEngine(env, payload);
    if (payload.action === "payments-refund") {
      console.log(JSON.stringify({ audit: "service-payments", action: "refund", staff: staff.email, requestId: payload.requestId, amount: payload.amount, kind: payload.kind,
        ok: !result?.error, error: result?.error || null, refundId: result?.refundId || null, at: new Date().toISOString() }));
    }
    if (result?.error) return reply(statusFor(result.error), result);
    return reply(200, result);
  } catch (e) {
    console.error("ZoooomInternalServicePayments", payload.action, e?.name, e?.message);
    return reply(e.status || 500, { error: e.status === 502 ? "engine_error" : "internal" });
  }
};
