// CarsidoMapsRoute — driving route for the in-app maps (consumer + mechanic apps).
//
// POST /maps/route, Cognito-authorized, on
//   consumer gateway 4mtzppkye5 (CognitoAuthorizerDev, stages Dev + dev)
//   mechanic gateway h7g4lqgvof (CognitoMechanicAuthorizer, stage dev)
// Both integrations call the Dev alias (-> $LATEST). DEV ONLY: no Staging/Prod alias.
//
// Routes come from Amazon Location v2 CalculateRoutes with this function's IAM role
// (CarsidoMapsRouteRole: geo-routes:CalculateRoutes on provider/default + its logs).
// The apps never hold a routing key; their map key is tile-only (geo-maps:GetTile).
//
// Privacy: coordinates are never logged; logs carry the caller's sub, distance and status.
import { GeoRoutesClient, CalculateRoutesCommand } from "@aws-sdk/client-geo-routes";
import { InputError, parseInput, buildRequest, toContract, makeLimiter } from "./route.mjs";

const geo = new GeoRoutesClient({ region: process.env.AWS_REGION || "us-west-2" });
const allow = makeLimiter({ perMinute: Number(process.env.ROUTE_PER_MINUTE || 20) });

const HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
  "Access-Control-Allow-Methods": "POST,OPTIONS",
  "Cache-Control": "no-store",
};
const reply = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });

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
export const handler = (event) => handle(event, { send: (cmd) => geo.send(cmd) });

export async function handle(event, deps) {
  if (event?.httpMethod === "OPTIONS") return reply(200, {});
  const claims = event?.requestContext?.authorizer?.claims || {};
  const caller = claims.sub || (event?.requestContext ? "unknown" : "direct-invoke");
  try {
    const input = parseInput(readBody(event));
    if (!allow(caller)) return reply(429, { error: "rate_limited", message: "Too many route requests. Try again in a minute." });
    let resp;
    try {
      resp = await deps.send(new CalculateRoutesCommand(buildRequest(input)));
    } catch (e) {
      const name = e?.name || "Error";
      console.log(JSON.stringify({ caller, status: "geo_error", name, msg: String(e?.message || "").slice(0, 200) }));
      if (name === "ThrottlingException") return reply(429, { error: "rate_limited", message: "Routing is busy. Try again shortly." });
      if (name === "ValidationException") return reply(422, { error: "no_route", message: "No driving route found between these places." });
      return reply(502, { error: "route_unavailable", message: "Routing is unavailable right now." });
    }
    const out = toContract(resp);
    if (!out) {
      console.log(JSON.stringify({ caller, status: "no_route" }));
      return reply(422, { error: "no_route", message: "No driving route found between these places." });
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
