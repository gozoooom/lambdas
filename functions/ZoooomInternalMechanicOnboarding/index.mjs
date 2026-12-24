/**
 * ZoooomInternalMechanicOnboarding: the STAFF side of mobile-mechanic onboarding.
 *
 *   GET|POST /mechanic-onboarding   internal staff API (ZoooomInternalUserAPI), Cognito
 *                                   authorizer ZoooomInternalStaffAuth (staff pool).
 *   GET  ?action=...&mechanicUserId=...&fileKey=...   read actions only
 *   POST {action, ...}                                read + write actions
 *
 * Staff review credentials and background checks here. The rules and the data live
 * in CarsidoMechanicEngine, whose staff actions are IAM direct-invoke only. This
 * function is the one door from the staff dashboard to them:
 *   - it verifies the staff token (issuer = THIS env's staff pool, id token, email),
 *   - forwards only the allow-listed actions below,
 *   - sets `by` = "staff:<email>" from the verified claims, never from the body,
 *   - writes one audit line per decision to CloudWatch (no license numbers, names
 *     or file URLs: ids, action and decision only).
 *
 * The engine alias follows this function's own invoked alias (Dev/Staging/Prod),
 * the same way the engine's envFromContext picks its tables.
 *
 * list-mechanics is answered here from CarsidoMechanicProfile_{env} with a
 * projection, so the engine stays untouched.
 *
 * ENV: STAFF_POOL_ID (required; fail closed), ENGINE_FUNCTION (default CarsidoMechanicEngine).
 */
// AWS SDK v3 ships in the nodejs22.x runtime. Loaded lazily so test.mjs can import
// the pure helpers below without node_modules.
let sdk;
const loadSdk = async () => {
  if (sdk) return sdk;
  const [l, d, doc] = await Promise.all([import("@aws-sdk/client-lambda"), import("@aws-sdk/client-dynamodb"), import("@aws-sdk/lib-dynamodb")]);
  sdk = {
    lambda: new l.LambdaClient({ region: REGION }), InvokeCommand: l.InvokeCommand,
    ddb: doc.DynamoDBDocumentClient.from(new d.DynamoDBClient({ region: REGION })),
    ScanCommand: doc.ScanCommand, BatchGetCommand: doc.BatchGetCommand, GetCommand: doc.GetCommand,
  };
  return sdk;
};

const REGION = process.env.AWS_REGION || "us-west-2";
const ENGINE = process.env.ENGINE_FUNCTION || "CarsidoMechanicEngine";


const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
};
const reply = (statusCode, body) => ({ statusCode, headers: { ...CORS, "Content-Type": "application/json" }, body: JSON.stringify(body) });

const str = (v, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/** dev | staging | prod, from this function's own invoked alias. */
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

// Actions staff may run. write=true means POST only and an audit line.
export const ACTIONS = {
  "list-mechanics": { write: false },
  "staff-credential-queue": { write: false },
  "staff-credential-file-url": { write: false },
  "staff-photo-url": { write: false },
  "onboarding-view": { write: false },
  "staff-review-credential": { write: true },
  "staff-set-background": { write: true },
  "staff-flag-complaint": { write: true },
  "staff-clear-complaint": { write: true },
  "staff-review-photo": { write: true },
};

/** Build the engine payload from the request: allow-listed fields only, `by` from the token. */
export function enginePayload(action, b, by) {
  const id = str(b.mechanicUserId, 80);
  switch (action) {
    case "staff-credential-queue": return { action };
    case "staff-credential-file-url": return { action, fileKey: str(b.fileKey, 200) };
    case "staff-photo-url": return { action, mechanicUserId: id };
    case "onboarding-view": return { action, mechanicUserId: id };
    case "staff-review-credential": return {
      action, mechanicUserId: id, credentialId: str(b.credentialId, 80), decision: b.decision, by,
      note: str(b.note, 300) || undefined,
      expiresAt: str(b.expiresAt, 10) || undefined,
      aseAreas: Array.isArray(b.aseAreas) ? b.aseAreas.map((x) => str(String(x), 4)).filter(Boolean) : undefined,
      lookupChecked: str(b.lookupChecked, 300) || undefined,
      overrideNameMatch: b.overrideNameMatch === true ? true : undefined,
    };
    case "staff-set-background": return { action, mechanicUserId: id, status: b.status, by, vendorRef: str(b.vendorRef, 80) || undefined };
    case "staff-flag-complaint": return { action, mechanicUserId: id, kind: b.kind, by, note: str(b.note, 300) || undefined, jobId: str(b.jobId, 80) || undefined };
    case "staff-clear-complaint": return { action, mechanicUserId: id, complaintId: str(b.complaintId, 80), by };
    case "staff-review-photo": return { action, mechanicUserId: id, decision: b.decision, by, note: str(b.note, 300) || undefined };
    default: return null;
  }
}

/** Ids and outcomes only. Never numbers, names, notes or URLs. */
export function auditLine(staff, action, p, result) {
  return {
    audit: "mechanic-onboarding", staff, action,
    mechanicUserId: p.mechanicUserId || null, credentialId: p.credentialId || null, complaintId: p.complaintId || null,
    decision: p.decision || p.status || p.kind || (action === "staff-clear-complaint" ? "cleared" : null),
    ok: !result?.error, error: result?.error ? String(result.error).slice(0, 120) : null, at: new Date().toISOString(),
  };
}

async function invokeEngine(env, payload) {
  const { lambda, InvokeCommand } = await loadSdk();
  const r = await lambda.send(new InvokeCommand({
    FunctionName: `${ENGINE}:${ALIAS[env]}`, InvocationType: "RequestResponse",
    Payload: Buffer.from(JSON.stringify(payload)),
  }));
  const text = r.Payload ? Buffer.from(r.Payload).toString("utf8") : "null";
  if (r.FunctionError) {
    const e = new Error("engine_error"); e.status = 502; throw e;
  }
  return JSON.parse(text);
}

const statusFor = (err) => {
  const e = String(err || "");
  if (e === "not_found" || e === "no_profile" || e.startsWith("complaint not found")) return 404;
  if (e === "unknown_action") return 501; // engine does not have it yet
  if (e === "name_mismatch") return 409;
  return 400;
};

async function listMechanics(env) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const { ddb, ScanCommand } = await loadSdk();
    const r = await ddb.send(new ScanCommand({
      TableName: `CarsidoMechanicProfile_${env}`, ExclusiveStartKey,
      ProjectionExpression: "mechanicUserId, contactName, contactEmail, serviceState, #lv, eligibleClasses, backgroundCheck.#st, activation.#st, kyc.#st, kycSkippedAt, joinedAt, complaints",
      ExpressionAttributeNames: { "#lv": "level", "#st": "status" },
    }));
    items.push(...(r.Items || []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey && items.length < 5000);
  const mechanics = items.map((p) => ({
    mechanicUserId: p.mechanicUserId,
    contactName: p.contactName || null,
    contactEmail: p.contactEmail || null,
    serviceState: p.serviceState || null,
    level: typeof p.level === "string" ? p.level : p.level?.id || null,
    eligibleClasses: p.eligibleClasses || [],
    backgroundCheck: { status: p.backgroundCheck?.status || "not_started" },
    activation: { status: p.activation?.status || null },
    kyc: { status: p.kyc?.status || (p.kycSkippedAt ? "skipped" : "not_started") },
    openComplaints: (p.complaints || []).filter((c) => !c.cleared).length,
    joinedAt: p.joinedAt || null,
  })).sort((a, b) => String(b.joinedAt || "").localeCompare(String(a.joinedAt || "")));
  return { mechanics, count: mechanics.length };
}

async function contactsFor(env, ids) {
  const out = {};
  const uniq = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 100) {
    const { ddb, BatchGetCommand } = await loadSdk();
    const r = await ddb.send(new BatchGetCommand({ RequestItems: { [`CarsidoMechanicProfile_${env}`]: {
      Keys: uniq.slice(i, i + 100).map((mechanicUserId) => ({ mechanicUserId })),
      ProjectionExpression: "mechanicUserId, contactName, contactEmail, kyc.#st", ExpressionAttributeNames: { "#st": "status" },
    } } }));
    for (const p of r.Responses?.[`CarsidoMechanicProfile_${env}`] || []) out[p.mechanicUserId] = p;
  }
  return out;
}

/** Labels + the public license-lookup link for a credential, from the engine's credentials config. */
export function describeCredential(types, c) {
  const t = types?.[c.type] || {};
  const s = t.byState?.[c.state] || {};
  return { typeLabel: s.label || t.label || c.type, lookupUrl: s.lookupUrl || null };
}

async function credentialTypes(env) {
  try {
    const r = await invokeEngine(env, { action: "config-get", key: "credentials" });
    return r?.value?.types || {};
  } catch { return {}; }
}

async function queue(env) {
  const [r, types] = await Promise.all([invokeEngine(env, { action: "staff-credential-queue" }), credentialTypes(env)]);
  if (r?.error) return r;
  const pending = r?.pending || [];
  const contacts = await contactsFor(env, pending.map((c) => c.mechanicUserId));
  return {
    pending: pending.map((c) => {
      const p = contacts[c.mechanicUserId] || {};
      return { ...c, ...describeCredential(types, c), contactName: p.contactName || null, contactEmail: p.contactEmail || null,
        // The engine's queue carries owner.{kycStatus,idName} (idName only once the ID check is VERIFIED).
        kycName: c.owner?.idName || null, kycStatus: c.owner?.kycStatus || p.kyc?.status || null };
    }).sort((a, b) => String(a.submittedAt || "").localeCompare(String(b.submittedAt || ""))),
  };
}

async function onboardingView(env, mechanicUserId) {
  if (!mechanicUserId) return { error: "mechanicUserId required" };
  const { ddb, GetCommand } = await loadSdk();
  const [view, prof] = await Promise.all([
    invokeEngine(env, { action: "onboarding-view", mechanicUserId }),
    ddb.send(new GetCommand({ TableName: `CarsidoMechanicProfile_${env}`, Key: { mechanicUserId },
      ProjectionExpression: "mechanicUserId, contactName, contactEmail, complaints, joinedAt, backgroundCheck" })),
  ]);
  if (view?.error) return view;
  const p = prof.Item || {};
  const bg = p.backgroundCheck || {};
  return {
    onboarding: view,
    mechanic: { mechanicUserId, contactName: p.contactName || null, contactEmail: p.contactEmail || null, joinedAt: p.joinedAt || null },
    // The engine's view carries status + consentAt; staff also need who/when and the vendor reference.
    backgroundDetail: { status: bg.status || "not_started", consentAt: bg.consentAt || null, updatedAt: bg.updatedAt || null,
      by: bg.by || null, vendorRef: bg.vendorRef || null, recheckDue: bg.recheckDue || null },
    complaints: (p.complaints || []).map((c) => ({ id: c.id, kind: c.kind, note: c.note || null, at: c.at, by: c.by, jobId: c.jobId || null,
      cleared: !!c.cleared, clearedBy: c.clearedBy || null, clearedAt: c.clearedAt || null })),
  };
}

function parse(event) {
  if (event.httpMethod === "GET") return { ...(event.queryStringParameters || {}) };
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

  let b;
  try { b = parse(event); } catch { return reply(400, { error: "invalid_json" }); }
  const action = str(b.action, 60);
  const spec = action && Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
  if (!spec) return reply(400, { error: "unknown_action", actions: Object.keys(ACTIONS) });
  if (spec.write && event.httpMethod !== "POST") return reply(405, { error: "use POST for this action" });

  const by = `staff:${staff.email}`;
  let payload = null;
  try {
    let result;
    if (action === "list-mechanics") result = await listMechanics(env);
    else if (action === "staff-credential-queue") result = await queue(env);
    else if (action === "onboarding-view") result = await onboardingView(env, str(b.mechanicUserId, 80));
    else {
      payload = enginePayload(action, b, by);
      result = await invokeEngine(env, payload);
      if (spec.write) console.log(JSON.stringify(auditLine(staff.email, action, payload, result)));
    }
    // Engine errors carry a plain `detail` (e.g. name_mismatch, identity_not_verified): pass it to staff.
    if (result?.error) return reply(statusFor(result.error), result);
    return reply(200, result);
  } catch (e) {
    if (spec.write && payload) console.log(JSON.stringify(auditLine(staff.email, action, payload, { error: e?.name || "internal" })));
    console.error("ZoooomInternalMechanicOnboarding", action, e?.name, e?.message);
    return reply(e.status || 500, { error: e.status === 502 ? "engine_error" : "internal" });
  }
};
