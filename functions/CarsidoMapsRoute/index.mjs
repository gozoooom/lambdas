// CarsidoMapsRoute — driving route for the in-app maps (consumer + mechanic apps).
//
// POST /maps/route, Cognito-authorized, on
//   consumer gateway 4mtzppkye5 (CognitoAuthorizerDev, stages Dev + dev)
//   mechanic gateway h7g4lqgvof (CognitoMechanicAuthorizer, stage dev)
// Both integrations call the Dev alias (-> $LATEST). DEV ONLY: no Staging/Prod alias.
//
// Routes come from the Google Routes API (computeRoutes). Owner decision Dec 27 2026:
// Google routes for both apps, no Amazon Location. The server key lives in Secrets
// Manager `carsido/maps/google-routes` as {"apiKey":"..."}; this function's role
// (CarsidoMapsRouteRole) may read only that secret + write its own logs. The apps never
// hold a routing key. With no key (empty secret) every call answers 502
// route_unavailable, which both apps show as "route unavailable".
//
// Privacy: coordinates are never logged, and the key is never logged; logs carry the
// caller's sub, distance and status.
import { InputError, parseInput, buildRequest, toContract, makeLimiter, GOOGLE_ROUTES_URL, FIELD_MASK } from "./route.mjs";

export const SECRET_ID = "carsido/maps/google-routes";
const GOOGLE_TIMEOUT_MS = 7000; // function timeout is 10 s

// The SDK (bundled in the nodejs22.x runtime) loads on first use, so tests can import handle().
let sm = null;
async function readSecret() {
  const { SecretsManagerClient, GetSecretValueCommand } = await import("@aws-sdk/client-secrets-manager");
  sm ||= new SecretsManagerClient({ region: process.env.AWS_REGION || "us-west-2" });
  return sm.send(new GetSecretValueCommand({ SecretId: SECRET_ID }));
}
const allow = makeLimiter({ perMinute: Number(process.env.ROUTE_PER_MINUTE || 20) });

// Key cache per container. A found key is kept; an empty/missing key is re-checked
// every 5 minutes so filling in the secret works without a redeploy.
let keyCache = { key: "", at: 0 };
async function getKey() {
  const now = Date.now();
  if (keyCache.key) return keyCache.key;
  if (keyCache.at && now - keyCache.at < 5 * 60_000) return "";
  try {
    const r = await readSecret();
    let k = "";
    try { k = String(JSON.parse(r.SecretString || "{}").apiKey || "").trim(); } catch { k = ""; }
    keyCache = { key: k, at: now };
    return k;
  } catch (e) {
    keyCache = { key: "", at: now - 4 * 60_000 }; // retry a read failure after ~1 minute
    console.log(JSON.stringify({ status: "secret_error", name: e?.name || "Error" }));
    return "";
  }
}

const HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
  "Access-Control-Allow-Methods": "POST,OPTIONS",
  "Cache-Control": "no-store",
};
const reply = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });
const UNAVAILABLE = () => reply(502, { error: "route_unavailable", message: "Routing is unavailable right now." });
const NO_ROUTE = () => reply(422, { error: "no_route", message: "No driving route found between these places." });

function readBody(event) {
  if (event && typeof event.body === "string") {
    const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
    if (raw.length > 4096) throw new InputError("bad_body", "Body too large");
    try { return JSON.parse(raw); } catch { throw new InputError("bad_body", "Body must be JSON"); }
  }
  if (event && event.body && typeof event.body === "object") return event.body;
  return event; // direct invoke with the contract object
}

// Lambda passes a callback as the 3rd argument, so deps go through handle(), not handler().
export const handler = (event) => handle(event, { fetch: (...a) => globalThis.fetch(...a), getKey });

export async function handle(event, deps) {
  if (event?.httpMethod === "OPTIONS") return reply(200, {});
  const claims = event?.requestContext?.authorizer?.claims || {};
  const caller = claims.sub || (event?.requestContext ? "unknown" : "direct-invoke");
  try {
    const input = parseInput(readBody(event));
    if (!allow(caller)) return reply(429, { error: "rate_limited", message: "Too many route requests. Try again in a minute." });
    const key = await deps.getKey();
    if (!key) {
      console.log(JSON.stringify({ caller, status: "no_key" }));
      return UNAVAILABLE();
    }
    let data;
    try {
      const res = await deps.fetch(GOOGLE_ROUTES_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": FIELD_MASK },
        body: JSON.stringify(buildRequest(input)),
        signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
      });
      data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Log Google's status word only (never the message or headers).
        console.log(JSON.stringify({ caller, status: "google_error", http: res.status, code: String(data?.error?.status || "").slice(0, 40) }));
        if (res.status === 429) return reply(429, { error: "rate_limited", message: "Routing is busy. Try again shortly." });
        return UNAVAILABLE();
      }
    } catch (e) {
      console.log(JSON.stringify({ caller, status: "google_error", name: e?.name || "Error" }));
      return UNAVAILABLE();
    }
    const out = toContract(data);
    if (!out) {
      console.log(JSON.stringify({ caller, status: "no_route" }));
      return NO_ROUTE();
    }
    console.log(JSON.stringify({ caller, status: "ok", km: Math.round(out.distanceMeters / 100) / 10, min: Math.round(out.durationSeconds / 60), steps: out.steps.length, points: out.coordinates.length }));
    return reply(200, out);
  } catch (e) {
    if (e instanceof InputError) {
      console.log(JSON.stringify({ caller, status: "bad_input", code: e.code }));
      return reply(e.status, { error: e.code, message: e.message });
    }
    console.log(JSON.stringify({ caller, status: "error", msg: String(e?.message || e).slice(0, 200) }));
    return reply(500, { error: "internal", message: "Something went wrong." });
  }
}
