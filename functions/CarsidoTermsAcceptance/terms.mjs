/**
 * CarsidoTermsAcceptance — pure logic (no AWS SDK imports, so `node --test` runs without deps).
 *
 * WHAT IT DOES
 *   Records which version of the Carsido terms each signed-in customer / mechanic accepted, when,
 *   from where, and answers "does this person still need to accept the current version?".
 *
 *   GET  /TermsStatus           (customer authorizer)  -> status for the caller
 *   POST /TermsAccept           (customer authorizer)  {documentType, version, appSurface?, locale?, source?}
 *   GET  /MechanicTermsStatus   (mechanic authorizer)  -> same shape
 *   POST /MechanicTermsAccept   (mechanic authorizer)  same body
 *
 * TABLE  CarsidoTermsAcceptance_{env}   (append-only: this code only ever PUTs new rows, with
 *        attribute_not_exists, and its IAM role has no UpdateItem/DeleteItem)
 *   subject (HASH)  "customer#<sub>" | "mechanic#<sub>" | "config#terms"
 *   sk      (RANGE) acceptance rows: "<acceptedAt ISO>#<documentType>@<version>"
 *                   config rows:     "v#<10-digit version>"
 *
 * REQUIRED VERSIONS live in versioned config rows (subject "config#terms"); the newest row wins.
 * Staff bump it with lib/terms-config.sh (writes version N+1, never edits N). A bump changes the
 * required version, so every person whose newest acceptance is for an older version is asked again.
 *
 * IDENTITY: the gateway's Cognito authorizer proves the token signature; this file binds the
 * token's issuer to the pool of the env the alias runs as (same pattern as
 * CarsidoMechanicEngine/customerAuth.mjs and mechanicAuth.mjs), so a dev token can never write
 * into staging/prod and a mechanic token can never pose as a customer.
 */

export const CUSTOMER_POOLS = { dev: "us-west-2_YbCcOFoOH", staging: "us-west-2_MBEiUbUEv", prod: "us-west-2_aWEnHDaAh" };
export const MECHANIC_POOLS = { dev: "us-west-2_txbLud6fS", staging: "us-west-2_ApaugdMWV", prod: "us-west-2_Zouus0I8a" };

export const CONFIG_SUBJECT = "config#terms";
export const SIDES = ["customer", "mechanic"];
const SURFACES = new Set(["web", "ios", "android"]);
const SOURCES = new Set(["gate", "signup"]);
const DOC_RE = /^[a-z][a-z0-9-]{2,40}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;

export function envFromContext(context) {
  const q = (context?.invokedFunctionArn || "").split(":").pop() || "";
  if (/staging/i.test(q)) return "staging";
  if (/prod/i.test(q)) return "prod";
  return "dev";
}

/** Which side a route serves. The authorizer on that route decides which pool may call it. */
export function routeOf(event) {
  const r = String(event?.resource || event?.path || "");
  if (/\/MechanicTermsStatus$/.test(r)) return { side: "mechanic", op: "status" };
  if (/\/MechanicTermsAccept$/.test(r)) return { side: "mechanic", op: "accept" };
  if (/\/TermsStatus$/.test(r)) return { side: "customer", op: "status" };
  if (/\/TermsAccept$/.test(r)) return { side: "customer", op: "accept" };
  return null;
}

/** Verified caller for the side, or {ok:false, reason}. Claims are only trusted when the authorizer ran. */
export function callerFor(side, event, context, envOverride = process.env) {
  const claims = event?.requestContext?.authorizer?.claims;
  if (!claims?.sub) return { ok: false, reason: "no_verified_claims" };
  const env = envFromContext(context);
  const expected = side === "mechanic"
    ? (envOverride.MECHANIC_USER_POOL_ID || MECHANIC_POOLS[env])
    : (envOverride.CUSTOMER_USER_POOL_ID || CUSTOMER_POOLS[env]);
  const iss = String(claims.iss || "");
  if (!expected || !iss.endsWith(`/${expected}`)) {
    return { ok: false, reason: "wrong_environment_token", detail: `token issued by ${iss.split("/").pop() || "unknown"}, this stage expects ${expected}` };
  }
  if (claims.token_use && claims.token_use !== "id") return { ok: false, reason: "not_an_id_token" };
  const email = claims.email_verified === false || claims.email_verified === "false" ? null : (claims.email || null);
  return { ok: true, sub: String(claims.sub), email, env };
}

/** Validate a config value: {customer:[doc], mechanic:[doc]}; doc = {documentType, version, url, title?, summary?[] , draft?}. */
export function validateConfig(value) {
  const errors = [];
  if (!value || typeof value !== "object") return ["value must be an object"];
  for (const side of SIDES) {
    const docs = value[side];
    if (!Array.isArray(docs) || docs.length === 0) { errors.push(`${side} must be a non-empty array`); continue; }
    const seen = new Set();
    docs.forEach((d, i) => {
      const at = `${side}[${i}]`;
      if (!DOC_RE.test(String(d?.documentType || ""))) errors.push(`${at}.documentType invalid`);
      if (seen.has(d?.documentType)) errors.push(`${at}.documentType duplicated`);
      seen.add(d?.documentType);
      if (!VERSION_RE.test(String(d?.version || ""))) errors.push(`${at}.version invalid`);
      if (!/^https:\/\/[^\s]+$/.test(String(d?.url || ""))) errors.push(`${at}.url must be https`);
      if (d?.summary !== undefined && (!Array.isArray(d.summary) || d.summary.some((s) => typeof s !== "string" || s.length > 400))) {
        errors.push(`${at}.summary must be an array of short strings`);
      }
    });
  }
  return errors;
}

/** What the caller must have accepted, from the newest config row. */
export function requiredFor(side, configRow) {
  const docs = configRow?.value?.[side] || [];
  return docs.map((d) => ({
    documentType: d.documentType,
    version: d.version,
    url: d.url,
    title: d.title || null,
    summary: Array.isArray(d.summary) ? d.summary : [],
    draft: d.draft === true,
  }));
}

/** Newest acceptance per documentType from rows sorted newest-first (or any order). */
export function latestAcceptances(rows) {
  const best = new Map();
  for (const r of rows || []) {
    if (!r?.documentType || !r?.acceptedAt) continue;
    const prev = best.get(r.documentType);
    if (!prev || String(r.acceptedAt) > String(prev.acceptedAt)) best.set(r.documentType, r);
  }
  return [...best.values()].map((r) => ({ documentType: r.documentType, version: r.version, acceptedAt: r.acceptedAt }));
}

/** Has the caller accepted THIS exact version of this document (ever)? */
export function hasAccepted(rows, documentType, version) {
  return (rows || []).some((r) => r.documentType === documentType && r.version === version);
}

export function buildStatus(side, configRow, rows) {
  const required = requiredFor(side, configRow);
  const pending = required.filter((d) => !hasAccepted(rows, d.documentType, d.version));
  return {
    side,
    configVersion: configRow?.version ?? null,
    required,
    pending: pending.map((d) => d.documentType),
    accepted: pending.length === 0,
    acceptances: latestAcceptances(rows),
  };
}

function header(event, name) {
  const h = event?.headers || {};
  const k = Object.keys(h).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? String(h[k] ?? "") : "";
}

/**
 * Parse + validate an accept body. Returns {error} or the cleaned fields. The log row's who/when/
 * where come from the server (claims, clock, requestContext), never from the body.
 */
export function parseAccept(body) {
  const documentType = String(body?.documentType || "");
  const version = String(body?.version || "");
  if (!DOC_RE.test(documentType)) return { error: "invalid_document_type" };
  if (!VERSION_RE.test(version)) return { error: "invalid_version" };
  const appSurface = body?.appSurface === undefined ? "web" : String(body.appSurface);
  if (!SURFACES.has(appSurface)) return { error: "invalid_app_surface" };
  const source = body?.source === undefined ? "gate" : String(body.source);
  if (!SOURCES.has(source)) return { error: "invalid_source" };
  const locale = body?.locale === undefined || body?.locale === null || body?.locale === "" ? null : String(body.locale);
  if (locale !== null && !LOCALE_RE.test(locale)) return { error: "invalid_locale" };
  return { documentType, version, appSurface, source, locale };
}

/** The append-only log row. */
export function acceptanceRow({ side, caller, fields, event, now }) {
  const acceptedAt = now.toISOString();
  const identity = event?.requestContext?.identity || {};
  // Requests through the Carsido web (carumas repo) same-origin proxy arrive from the Amplify server, so the
  // gateway's sourceIp is the server. The proxy reports the browser's address and agent in
  // x-carsido-client-ip / x-carsido-user-agent; they are kept as reported, next to sourceIp.
  const viaProxy = header(event, "x-carsido-proxy") === "carsido-web";
  const clientIp = viaProxy ? header(event, "x-carsido-client-ip").split(",")[0].trim().slice(0, 64) : "";
  const ua = (viaProxy && header(event, "x-carsido-user-agent")) || identity.userAgent || header(event, "user-agent") || "";
  const accLang = header(event, "accept-language").split(",")[0].split(";")[0].trim();
  const locale = fields.locale || (LOCALE_RE.test(accLang) ? accLang : null);
  return {
    subject: `${side}#${caller.sub}`,
    sk: `${acceptedAt}#${fields.documentType}@${fields.version}`,
    side,
    userSub: caller.sub,
    email: caller.email || null,
    documentType: fields.documentType,
    version: fields.version,
    acceptedAt,
    ip: (clientIp || identity.sourceIp || "").slice(0, 64) || null,
    sourceIp: identity.sourceIp || null,
    ipReportedBy: clientIp ? "web-proxy" : "gateway",
    userAgent: String(ua).slice(0, 400) || null,
    appSurface: fields.appSurface,
    locale,
    source: fields.source,
    env: caller.env,
  };
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Cache-Control": "no-store",
};
export const reply = (statusCode, body) => ({ statusCode, headers: { "Content-Type": "application/json", ...CORS }, body: JSON.stringify(body) });

/**
 * The whole request, with the store injected:
 *   store.latestConfig() -> config row | null
 *   store.acceptances(subject) -> rows (newest first)
 *   store.putAcceptance(row) -> void (conditional: never overwrites)
 */
export async function handle(event, context, store, { now = () => new Date(), env = process.env } = {}) {
  if (event?.httpMethod === "OPTIONS") return reply(200, {});
  const route = routeOf(event);
  if (!route) return reply(404, { error: "not_found" });
  const method = String(event?.httpMethod || "").toUpperCase();
  if ((route.op === "status" && method !== "GET") || (route.op === "accept" && method !== "POST")) {
    return reply(405, { error: "method_not_allowed" });
  }
  const caller = callerFor(route.side, event, context, env);
  if (!caller.ok) return reply(401, { error: caller.reason, detail: caller.detail });

  const config = await store.latestConfig();
  if (!config || validateConfig(config.value).length) return reply(503, { error: "terms_config_missing" });
  const subject = `${route.side}#${caller.sub}`;

  if (route.op === "status") {
    const rows = await store.acceptances(subject);
    return reply(200, buildStatus(route.side, config, rows));
  }

  let body = {};
  try { body = event?.body ? JSON.parse(event.body) : {}; } catch { return reply(400, { error: "invalid_json" }); }
  const fields = parseAccept(body);
  if (fields.error) return reply(400, { error: fields.error });
  const required = requiredFor(route.side, config);
  const doc = required.find((d) => d.documentType === fields.documentType);
  if (!doc) return reply(400, { error: "unknown_document_type", required: required.map((d) => d.documentType) });
  if (doc.version !== fields.version) {
    // Accepting a version that is no longer current would record agreement to text the person
    // did not see. The client re-reads status and shows the current version.
    return reply(409, { error: "version_not_current", documentType: doc.documentType, currentVersion: doc.version });
  }
  const rows = await store.acceptances(subject);
  if (hasAccepted(rows, fields.documentType, fields.version)) {
    return reply(200, { ok: true, idempotent: true, status: buildStatus(route.side, config, rows) });
  }
  const row = acceptanceRow({ side: route.side, caller, fields, event, now: now() });
  await store.putAcceptance(row);
  const after = [row, ...rows];
  console.log(JSON.stringify({ evt: "terms_accepted", side: route.side, sub: caller.sub, documentType: row.documentType, version: row.version, acceptedAt: row.acceptedAt, appSurface: row.appSurface, source: row.source }));
  return reply(201, {
    ok: true,
    acceptance: { documentType: row.documentType, version: row.version, acceptedAt: row.acceptedAt },
    status: buildStatus(route.side, config, after),
  });
}
