/**
 * ZoooomInternalPush: staff push-notification campaigns for the Carsido consumer app
 * (native APNs/FCM via SNS) and the Carsido Mechanic app (Expo push). DEV first (Dec 25 2026).
 *
 * Internal staff API (ZoooomInternalUserAPI, dev 0ntan6ver9), Cognito authorizer
 * ZoooomInternalStaffAuth. The staff actor is read from the VERIFIED claims only
 * (issuer = this env's staff pool, id token, email), never from the body.
 *
 *   GET  /push?kind=campaign|template&status=&q=      list (headline stats on campaigns)
 *   GET  /push/campaign?id=                           one campaign + stats + recipients
 *   GET  /push/templates                              templates
 *   GET  /push/users?app=consumer|mechanic&q=         user search for the audience builder
 *   GET  /push/devices?app=&userId=                   reachable devices (counts + per-user list)
 *   POST /push/audience {filters}                     counts + sample (no send)
 *   POST /push {action, ...}
 *        save-draft      {campaignId?, name, app, audience, message}
 *        preview-payload {message}                    the exact SNS/Expo JSON + byte sizes (no send)
 *        test-send       {campaignId?, name, app, audience, message, testUserIds[]}
 *        send-now        {campaignId, expectRecipients?}
 *        schedule        {campaignId, sendAt:"YYYY-MM-DDTHH:mm", timezone:"America/Los_Angeles"}
 *        cancel          {campaignId}
 *        duplicate       {campaignId}
 *        save-template   {templateId?, name, app, audience, message}
 *        delete-template {templateId}
 *
 * Non-HTTP invocations (IAM only; API Gateway always sets httpMethod):
 *   {internal:"scheduled-send", campaignId}   EventBridge Scheduler one-time schedule
 *   {internal:"send-chunk", campaignId, recipients}  self-invoke for audiences > INLINE_MAX devices
 *   {awslogs:{data}}                          CloudWatch Logs subscription on the SNS delivery-status
 *                                             log groups -> provider delivery result per push
 *
 * Tables: ZoooomPushCampaign_<env> (campaigns + templates, GSI kind-createdAt-index),
 *         ZoooomPushEvent_<env> (pk pushId, sk kind = send|delivery|received|opened|dismissed|action#<id>;
 *         GSI campaignId-index, GSI messageId-index). Audience tables: see audience.mjs.
 */
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, DeleteCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { SNSClient, PublishCommand, DeleteEndpointCommand } from "@aws-sdk/client-sns";
import { CATEGORIES, normalizeMessage, sizeCheck, snsMessage, apnsAttributes, expoMessage, LIMITS } from "./payload.mjs";
import { resolveAudience, normalizeFilters, searchPeople } from "./audience.mjs";
import { zonedToUtc, computeStats } from "./util.mjs";

const REGION = process.env.AWS_REGION || "us-west-2";
export const T = {
  campaign: process.env.CAMPAIGN_TABLE || "ZoooomPushCampaign_dev",
  event: process.env.EVENT_TABLE || "ZoooomPushEvent_dev",
  user: process.env.USER_TABLE || "ZoooomUser_dev",
  token: process.env.TOKEN_TABLE || "MobileNotificationToken_dev",
  vehicle: process.env.VEHICLE_TABLE || "ZoooomVehicle_dev",
  listing: process.env.LISTING_TABLE || "ZoooomVehicleListing_dev",
  kyc: process.env.KYC_TABLE || "KycSession_dev",
  mechProfile: process.env.MECH_PROFILE_TABLE || "CarsidoMechanicProfile_dev",
};
const STAFF_POOL_ID = process.env.STAFF_POOL_ID;
const SCHEDULER_ROLE_ARN = process.env.SCHEDULER_ROLE_ARN;
const SCHEDULE_GROUP = process.env.SCHEDULE_GROUP || "default";
const SCHEDULE_PREFIX = process.env.SCHEDULE_PREFIX || "push-dev-";
const INLINE_MAX = Number(process.env.INLINE_MAX || "1000");
const CHUNK = Number(process.env.CHUNK_SIZE || "500");
const CONCURRENCY = Number(process.env.SEND_CONCURRENCY || "20");
const MAX_TEST_USERS = 10;
const EXPO_SEND = "https://exp.host/--/api/v2/push/send";
const EXPO_RECEIPTS = "https://exp.host/--/api/v2/push/getReceipts";

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), { marshallOptions: { removeUndefinedValues: true } });
export const sns = new SNSClient({ region: REGION });
let _lambda, _sched;
const lambdaSdk = async () => _lambda ||= await import("@aws-sdk/client-lambda").then((m) => ({ c: new m.LambdaClient({ region: REGION }), InvokeCommand: m.InvokeCommand }));
const schedSdk = async () => _sched ||= await import("@aws-sdk/client-scheduler").then((m) => ({ c: new m.SchedulerClient({ region: REGION }), CreateScheduleCommand: m.CreateScheduleCommand, DeleteScheduleCommand: m.DeleteScheduleCommand }));

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,Authorization" };
const reply = (statusCode, body) => ({ statusCode, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, body: JSON.stringify(body) });
const nowIso = () => new Date().toISOString();
const str = (v, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/** The staff member, from the authorizer's verified claims only (same rule as ZoooomInternalServiceCoverage). */
export function verifiedStaff(event, poolId) {
  const c = event?.requestContext?.authorizer?.claims || event?.requestContext?.authorizer?.jwt?.claims;
  if (!c) return { ok: false, reason: "no_claims" };
  if (!poolId) return { ok: false, reason: "staff_pool_not_configured" };
  if (!String(c.iss || "").endsWith(`/${poolId}`)) return { ok: false, reason: "wrong_environment_token" };
  if (c.token_use && c.token_use !== "id") return { ok: false, reason: "id_token_required" };
  const email = String(c.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) return { ok: false, reason: "no_email_claim" };
  return { ok: true, email, actor: `staff:${email}` };
}

// ───────────────────────────── campaigns ─────────────────────────────

const auditEntry = (actor, action, detail) => ({ at: nowIso(), by: actor, action, ...(detail ? { detail } : {}) });
const audit = (actor, action, campaignId, detail) => console.log(JSON.stringify({ audit: "push", actor, action, campaignId, ...(detail || {}) }));

async function getItem(id) {
  if (!id) return null;
  const r = await ddb.send(new GetCommand({ TableName: T.campaign, Key: { campaignId: id } }));
  return r.Item || null;
}

/** Build the stored draft fields from a request body (lenient: drafts may be half-written). */
function draftFields(body) {
  const nm = normalizeMessage(body.message || {});
  const audience = normalizeFilters(body.audience || {});
  if (body.app) audience.app = body.app === "mechanic" ? "mechanic" : "consumer";
  return { name: str(body.name, 120) || "Untitled campaign", app: audience.app, platform: audience.platform, audience, message: nm.message, validationErrors: nm.errors };
}

async function saveDraft(actor, body, kind = "campaign") {
  const idKey = kind === "template" ? "templateId" : "campaignId";
  const id = str(body[idKey] || body.campaignId, 80);
  const f = draftFields(body);
  const t = nowIso();
  if (id) {
    const cur = await getItem(id);
    if (!cur || cur.kind !== kind) return { status: 404, body: { error: "not_found" } };
    if (kind === "campaign" && cur.status !== "draft") return { status: 409, body: { error: "not_a_draft", status: cur.status, message: "Only drafts can be edited. Duplicate it to make changes." } };
    const r = await ddb.send(new UpdateCommand({
      TableName: T.campaign, Key: { campaignId: id },
      ConditionExpression: kind === "campaign" ? "#s = :d" : "attribute_exists(campaignId)",
      UpdateExpression: "SET #n=:n, app=:a, platform=:p, audience=:au, message=:m, validationErrors=:v, updatedAt=:t, updatedBy=:by, audit=list_append(if_not_exists(audit,:e), :ae)",
      ExpressionAttributeNames: { "#n": "name", ...(kind === "campaign" ? { "#s": "status" } : {}) },
      ExpressionAttributeValues: { ":n": f.name, ":a": f.app, ":p": f.platform, ":au": f.audience, ":m": f.message, ":v": f.validationErrors, ":t": t, ":by": actor, ":e": [], ":ae": [auditEntry(actor, "update")], ...(kind === "campaign" ? { ":d": "draft" } : {}) },
      ReturnValues: "ALL_NEW",
    }));
    audit(actor, `${kind}-update`, id);
    return { status: 200, body: { [kind]: r.Attributes } };
  }
  const item = { campaignId: `${kind === "template" ? "t" : "c"}_${randomUUID()}`, kind, ...f, ...(kind === "campaign" ? { status: "draft", counts: {} } : {}), createdAt: t, createdBy: actor, updatedAt: t, updatedBy: actor, audit: [auditEntry(actor, "create")] };
  await ddb.send(new PutCommand({ TableName: T.campaign, Item: item, ConditionExpression: "attribute_not_exists(campaignId)" }));
  audit(actor, `${kind}-create`, item.campaignId);
  return { status: 200, body: { [kind]: item } };
}

async function listItems(kind, { status, q } = {}) {
  const items = []; let key;
  do {
    const r = await ddb.send(new QueryCommand({ TableName: T.campaign, IndexName: "kind-createdAt-index", KeyConditionExpression: "kind = :k", ExpressionAttributeValues: { ":k": kind }, ScanIndexForward: false, ExclusiveStartKey: key }));
    items.push(...(r.Items || [])); key = r.LastEvaluatedKey;
  } while (key && items.length < 1000);
  const ql = String(q || "").toLowerCase();
  return items
    .filter((i) => !status || i.status === status)
    .filter((i) => !ql || `${i.name} ${i.message?.title || ""} ${i.message?.body || ""} ${i.createdBy || ""}`.toLowerCase().includes(ql))
    .map(({ audit: _a, ...i }) => ({ ...i, openRate: i.counts?.sent ? (i.counts.opened || 0) / i.counts.sent : null }));
}

// ───────────────────────────── sending ─────────────────────────────

/** Bounded-concurrency map. */
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

/** Flatten an audience into one recipient per device. */
const recipientsOf = (people) => people.flatMap((p) => p.devices.map((d) => ({ userId: p.userId, label: p.label, platform: d.platform, endpointArn: d.endpointArn, token: d.token, expo: !!d.expo })));

/** Devices for explicitly typed test userIds (they need not pass any filter or even be in the user table). */
async function testRecipients(app, userIds, platform) {
  const out = [];
  for (const userId of userIds) {
    if (app === "mechanic") {
      const r = await ddb.send(new GetCommand({ TableName: T.mechProfile, Key: { mechanicUserId: userId }, ProjectionExpression: "devices, contactEmail" }));
      for (const [token, d] of Object.entries(r.Item?.devices || {})) out.push({ userId, label: r.Item?.contactEmail || userId, platform: String(d?.platform).toLowerCase() === "ios" ? "ios" : "android", token, expo: true });
    } else {
      const r = await ddb.send(new QueryCommand({ TableName: T.token, KeyConditionExpression: "userId = :u", ExpressionAttributeValues: { ":u": userId } }));
      for (const t of r.Items || []) if (t.endpointArn) out.push({ userId, label: userId, platform: t.platform === "ios" ? "ios" : "android", endpointArn: t.endpointArn, token: t.token, expo: false });
    }
  }
  return out.filter((r) => platform === "both" || !platform || r.platform === platform);
}

async function forgetConsumerToken(rec) {
  await sns.send(new DeleteEndpointCommand({ EndpointArn: rec.endpointArn })).catch(() => {});
  await ddb.send(new DeleteCommand({ TableName: T.token, Key: { userId: rec.userId, token: rec.token } })).catch(() => {});
}

async function sendSns(campaign, m, rec, test) {
  const pushId = `p_${randomUUID()}`;
  const ids = { campaignId: campaign.campaignId, pushId };
  const row = { pushId, kind: "send", campaignId: campaign.campaignId, userId: rec.userId, label: rec.label, platform: rec.platform, app: "consumer", sentAt: nowIso(), ...(test ? { test: true } : {}) };
  try {
    const r = await sns.send(new PublishCommand({
      TargetArn: rec.endpointArn, MessageStructure: "json", Message: snsMessage(rec.platform, m, ids),
      ...(rec.platform === "ios" ? { MessageAttributes: apnsAttributes(m) } : m.ttlSeconds != null ? { MessageAttributes: { "AWS.SNS.MOBILE.FCM.TTL": { DataType: "String", StringValue: String(m.ttlSeconds) } } } : {}),
    }));
    Object.assign(row, { status: "sent", messageId: r.MessageId });
  } catch (e) {
    Object.assign(row, { status: "failed", error: `${e.name}: ${e.message}`.slice(0, 500) });
    if (e.name === "EndpointDisabledException") { row.tokenRemoved = true; await forgetConsumerToken(rec); }
  }
  await ddb.send(new PutCommand({ TableName: T.event, Item: row }));
  return row;
}

async function sendExpoBatch(campaign, m, recs, test) {
  const rows = recs.map((rec) => ({ pushId: `p_${randomUUID()}`, kind: "send", campaignId: campaign.campaignId, userId: rec.userId, label: rec.label, platform: rec.platform, app: "mechanic", sentAt: nowIso(), ...(test ? { test: true } : {}), _token: rec.token }));
  try {
    const res = await fetch(EXPO_SEND, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(rows.map((r) => expoMessage(m, { campaignId: campaign.campaignId, pushId: r.pushId }, r._token))),
    });
    const body = await res.json().catch(() => ({}));
    const tickets = Array.isArray(body.data) ? body.data : [];
    rows.forEach((r, i) => {
      const t = tickets[i];
      if (t?.status === "ok") Object.assign(r, { status: "sent", messageId: `expo:${t.id}`, expoTicket: t.id });
      else Object.assign(r, { status: "failed", error: String(t?.message || t?.details?.error || body?.errors?.[0]?.message || `expo http ${res.status}`).slice(0, 500), expoError: t?.details?.error || null });
    });
  } catch (e) {
    rows.forEach((r) => Object.assign(r, { status: "failed", error: `expo: ${e.message}`.slice(0, 500) }));
  }
  const dead = rows.filter((r) => r.expoError === "DeviceNotRegistered");
  const byUser = new Map(); dead.forEach((r) => { r.tokenRemoved = true; byUser.set(r.userId, [...(byUser.get(r.userId) || []), r._token]); });
  for (const [mechanicUserId, toks] of byUser) {
    await ddb.send(new UpdateCommand({ TableName: T.mechProfile, Key: { mechanicUserId }, UpdateExpression: `REMOVE ${toks.map((_, i) => `devices.#d${i}`).join(", ")}`, ExpressionAttributeNames: Object.fromEntries(toks.map((t, i) => [`#d${i}`, t])) })).catch(() => {});
  }
  await pool(rows, 10, ({ _token, ...r }) => ddb.send(new PutCommand({ TableName: T.event, Item: r })));
  return rows;
}

/** Send to a list of recipients; returns {sent, failed}. */
async function deliver(campaign, recs, test = false) {
  const m = campaign.message;
  const viaSns = recs.filter((r) => !r.expo);
  const expo = recs.filter((r) => r.expo);
  const rows = await pool(viaSns, CONCURRENCY, (r) => sendSns(campaign, m, r, test));
  for (let i = 0; i < expo.length; i += 100) rows.push(...(await sendExpoBatch(campaign, m, expo.slice(i, i + 100), test)));
  return { sent: rows.filter((r) => r.status === "sent").length, failed: rows.filter((r) => r.status === "failed").length, rows };
}

/** Add a chunk's results; the chunk that completes the campaign flips it to "sent". */
async function tally(campaignId, sent, failed, processed) {
  const r = await ddb.send(new UpdateCommand({
    TableName: T.campaign, Key: { campaignId },
    // "processed" is a DynamoDB reserved word.
    UpdateExpression: "ADD counts.sent :s, counts.failed :f, counts.#p :p", ExpressionAttributeNames: { "#p": "processed" },
    ExpressionAttributeValues: { ":s": sent, ":f": failed, ":p": processed }, ReturnValues: "ALL_NEW",
  }));
  const c = r.Attributes;
  if (c.status === "sending" && (c.counts?.processed || 0) >= (c.counts?.devices || 0)) {
    await ddb.send(new UpdateCommand({ TableName: T.campaign, Key: { campaignId }, ConditionExpression: "#s = :sending", UpdateExpression: "SET #s = :sent, completedAt = :t", ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":sending": "sending", ":sent": "sent", ":t": nowIso() } })).catch(() => {});
  }
}

/**
 * Start sending a campaign: claim it (draft|scheduled -> sending, exactly once), resolve the
 * audience NOW, then send inline or fan out in async chunks.
 */
async function startSend(campaignId, actor, { fromStatus, expectRecipients, context }) {
  const c = await getItem(campaignId);
  if (!c || c.kind !== "campaign") return { status: 404, body: { error: "not_found" } };
  const v = normalizeMessage(c.message || {});
  const size = sizeCheck(v.message);
  if (!v.ok || size.errors.length) return { status: 400, body: { error: "invalid_message", details: [...v.errors, ...size.errors] } };
  const aud = await resolveAudience(ddb, T, c.audience);
  const recs = recipientsOf(aud.people);
  if (expectRecipients != null && Number(expectRecipients) !== recs.length) {
    return { status: 409, body: { error: "audience_changed", message: `The audience is now ${recs.length} devices (you confirmed ${expectRecipients}). Check the count and confirm again.`, counts: aud.counts } };
  }
  try {
    await ddb.send(new UpdateCommand({
      TableName: T.campaign, Key: { campaignId }, ConditionExpression: "#s IN (" + fromStatus.map((_, i) => `:f${i}`).join(",") + ")",
      UpdateExpression: "SET #s = :sending, message = :m, sentBy = :by, sendStartedAt = :t, counts = :c, audienceSnapshot = :snap, audit = list_append(if_not_exists(audit,:e), :ae)",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ...Object.fromEntries(fromStatus.map((s, i) => [`:f${i}`, s])), ":sending": "sending", ":m": v.message, ":by": actor, ":t": nowIso(),
        ":c": { targetedUsers: aud.counts.users, devices: recs.length, ios: aud.counts.ios, android: aud.counts.android, sent: 0, failed: 0, processed: 0, opened: 0, delivered: 0, deliveryFailed: 0 },
        ":snap": { counts: aud.counts, truncated: aud.truncated, ignoredFilters: aud.ignoredFilters }, ":e": [], ":ae": [auditEntry(actor, "send", { devices: recs.length, users: aud.counts.users })] },
    }));
  } catch (e) {
    if (e.name === "ConditionalCheckFailedException") return { status: 409, body: { error: "not_sendable", message: `This campaign is ${c.status}; it can't be sent again. Duplicate it instead.` } };
    throw e;
  }
  audit(actor, "send", campaignId, { devices: recs.length, users: aud.counts.users });
  const campaign = { ...c, message: v.message };
  if (!recs.length) { await tally(campaignId, 0, 0, 0); return { status: 200, body: { campaignId, status: "sent", counts: aud.counts, note: "No reachable devices." } }; }
  if (recs.length <= INLINE_MAX) {
    const r = await deliver(campaign, recs);
    await tally(campaignId, r.sent, r.failed, recs.length);
    return { status: 200, body: { campaignId, status: "sent", sent: r.sent, failed: r.failed, counts: aud.counts } };
  }
  const { c: lambda, InvokeCommand } = await lambdaSdk();
  for (let i = 0; i < recs.length; i += CHUNK) {
    await lambda.send(new InvokeCommand({ FunctionName: context.invokedFunctionArn, InvocationType: "Event", Payload: Buffer.from(JSON.stringify({ internal: "send-chunk", campaignId, recipients: recs.slice(i, i + CHUNK) })) }));
  }
  return { status: 202, body: { campaignId, status: "sending", chunks: Math.ceil(recs.length / CHUNK), counts: aud.counts } };
}

// ───────────────────────────── scheduling ─────────────────────────────

async function schedule(actor, body, context) {
  const c = await getItem(str(body.campaignId, 80));
  if (!c || c.kind !== "campaign") return { status: 404, body: { error: "not_found" } };
  if (c.status !== "draft") return { status: 409, body: { error: "not_a_draft", message: `This campaign is ${c.status}.` } };
  const v = normalizeMessage(c.message || {}); const size = sizeCheck(v.message);
  if (!v.ok || size.errors.length) return { status: 400, body: { error: "invalid_message", details: [...v.errors, ...size.errors] } };
  const tz = str(body.timezone, 64) || "America/Los_Angeles";
  const local = str(body.sendAt, 25);
  const utc = zonedToUtc(local, tz);
  if (utc == null) return { status: 400, body: { error: "invalid_time", message: "Pick a date, time and a valid time zone." } };
  if (utc < Date.now() + 60_000) return { status: 400, body: { error: "time_in_past", message: "Pick a time at least a minute from now." } };
  if (utc > Date.now() + 365 * 86400_000) return { status: 400, body: { error: "too_far", message: "Schedule within a year." } };
  if (!SCHEDULER_ROLE_ARN) return { status: 500, body: { error: "scheduler_not_configured" } };
  const name = `${SCHEDULE_PREFIX}${c.campaignId}`.slice(0, 64);
  const { c: sch, CreateScheduleCommand } = await schedSdk();
  await sch.send(new CreateScheduleCommand({
    Name: name, GroupName: SCHEDULE_GROUP, ScheduleExpression: `at(${local.length === 16 ? `${local}:00` : local})`, ScheduleExpressionTimezone: tz,
    FlexibleTimeWindow: { Mode: "OFF" }, ActionAfterCompletion: "DELETE",
    Description: `Push campaign ${c.campaignId} (${String(c.name).slice(0, 60)})`,
    Target: { Arn: context.invokedFunctionArn, RoleArn: SCHEDULER_ROLE_ARN, Input: JSON.stringify({ internal: "scheduled-send", campaignId: c.campaignId }), RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 3600 } },
  }));
  try {
    await ddb.send(new UpdateCommand({
      TableName: T.campaign, Key: { campaignId: c.campaignId }, ConditionExpression: "#s = :d",
      UpdateExpression: "SET #s = :sc, scheduledAt = :at, scheduledLocal = :l, #tz = :tz, scheduleName = :n, scheduledBy = :by, updatedAt = :t, audit = list_append(if_not_exists(audit,:e), :ae)",
      ExpressionAttributeNames: { "#s": "status", "#tz": "timezone" },   // timezone is a reserved word
      ExpressionAttributeValues: { ":d": "draft", ":sc": "scheduled", ":at": new Date(utc).toISOString(), ":l": local, ":tz": tz, ":n": name, ":by": actor, ":t": nowIso(), ":e": [], ":ae": [auditEntry(actor, "schedule", { at: new Date(utc).toISOString(), tz })] },
    }));
  } catch (e) {
    await deleteSchedule(name);
    throw e;
  }
  audit(actor, "schedule", c.campaignId, { at: new Date(utc).toISOString(), tz });
  return { status: 200, body: { campaignId: c.campaignId, status: "scheduled", scheduledAt: new Date(utc).toISOString(), timezone: tz } };
}

async function deleteSchedule(name) {
  const { c: sch, DeleteScheduleCommand } = await schedSdk();
  try { await sch.send(new DeleteScheduleCommand({ Name: name, GroupName: SCHEDULE_GROUP })); return true; }
  catch (e) { if (e.name === "ResourceNotFoundException") return false; throw e; }
}

async function cancel(actor, body) {
  const c = await getItem(str(body.campaignId, 80));
  if (!c || c.kind !== "campaign") return { status: 404, body: { error: "not_found" } };
  if (c.status !== "scheduled") return { status: 409, body: { error: "not_scheduled", message: `Only scheduled campaigns can be cancelled; this one is ${c.status}.` } };
  // Flip status first: if the schedule fires in between, scheduled-send sees "cancelled" and stops.
  await ddb.send(new UpdateCommand({
    TableName: T.campaign, Key: { campaignId: c.campaignId }, ConditionExpression: "#s = :sc",
    UpdateExpression: "SET #s = :x, cancelledAt = :t, cancelledBy = :by, audit = list_append(if_not_exists(audit,:e), :ae)",
    ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":sc": "scheduled", ":x": "cancelled", ":t": nowIso(), ":by": actor, ":e": [], ":ae": [auditEntry(actor, "cancel")] },
  }));
  const removed = c.scheduleName ? await deleteSchedule(c.scheduleName) : false;
  audit(actor, "cancel", c.campaignId, { scheduleRemoved: removed });
  return { status: 200, body: { campaignId: c.campaignId, status: "cancelled", scheduleRemoved: removed } };
}

async function duplicate(actor, body) {
  const c = await getItem(str(body.campaignId, 80));
  if (!c || c.kind !== "campaign") return { status: 404, body: { error: "not_found" } };
  return saveDraft(actor, { name: `Copy of ${c.name}`.slice(0, 120), app: c.app, audience: c.audience, message: c.message });
}

// ───────────────────────────── stats ─────────────────────────────

async function eventsFor(campaignId) {
  const rows = []; let key;
  do {
    const r = await ddb.send(new QueryCommand({ TableName: T.event, IndexName: "campaignId-index", KeyConditionExpression: "campaignId = :c", ExpressionAttributeValues: { ":c": campaignId }, ExclusiveStartKey: key }));
    rows.push(...(r.Items || [])); key = r.LastEvaluatedKey;
  } while (key && rows.length < 100000);
  return rows;
}

/** Ask Expo for receipts (provider delivery result) for mechanic sends that have none yet. */
async function refreshExpoReceipts(campaign, rows) {
  const have = new Set(rows.filter((r) => r.kind === "delivery").map((r) => r.pushId));
  const pending = rows.filter((r) => r.kind === "send" && r.expoTicket && !have.has(r.pushId) && Date.now() - Date.parse(r.sentAt) < 24 * 3600_000);
  const added = [];
  for (let i = 0; i < pending.length; i += 300) {
    const part = pending.slice(i, i + 300);
    try {
      const res = await fetch(EXPO_RECEIPTS, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ ids: part.map((r) => r.expoTicket) }) });
      const data = (await res.json().catch(() => ({})))?.data || {};
      for (const r of part) {
        const rc = data[r.expoTicket]; if (!rc) continue;   // not ready yet
        const row = { pushId: r.pushId, kind: "delivery", campaignId: r.campaignId, userId: r.userId, platform: r.platform, app: "mechanic", status: rc.status === "ok" ? "delivered" : "failed", providerResponse: rc.status === "ok" ? "ok" : String(rc.message || rc.details?.error || "error").slice(0, 300), at: nowIso(), test: r.test || undefined };
        const first = await ddb.send(new PutCommand({ TableName: T.event, Item: row, ConditionExpression: "attribute_not_exists(pushId)" })).then(() => true, () => false);
        if (first) { added.push(row); if (!r.test) await bump(campaign.campaignId, row.status === "delivered" ? "delivered" : "deliveryFailed"); }
      }
    } catch (e) { console.warn("[push] expo receipts", e.message); }
  }
  return added;
}

const bump = (campaignId, field) => ddb.send(new UpdateCommand({ TableName: T.campaign, Key: { campaignId }, ConditionExpression: "attribute_exists(campaignId)", UpdateExpression: "ADD counts.#f :one", ExpressionAttributeNames: { "#f": field }, ExpressionAttributeValues: { ":one": 1 } })).catch(() => {});

async function campaignDetail(id) {
  const c = await getItem(id);
  if (!c) return { status: 404, body: { error: "not_found" } };
  let rows = await eventsFor(id);
  if (c.app === "mechanic") { const added = await refreshExpoReceipts(c, rows); if (added.length) rows = rows.concat(added); }
  return { status: 200, body: { campaign: c, stats: computeStats(rows, c), deliveryNote: c.app === "mechanic" ? "Delivered = Expo receipt ok (Expo handed it to Apple/Google)." : "Delivered = provider (APNs/FCM) accepted it, from SNS delivery-status logs. Can lag by about a minute." } };
}

async function devicesView(app, userId) {
  const aud = await resolveAudience(ddb, T, { app: app === "mechanic" ? "mechanic" : "consumer", pushEnabled: true, ...(userId ? { userIds: [userId] } : {}) });
  const mask = (t) => (t ? `…${String(t).slice(-6)}` : null);
  const users = aud.people.map((p) => ({ userId: p.userId, name: p.name, email: p.email, devices: p.devices.map((d) => ({ platform: d.platform, token: mask(d.token), createdAt: d.createdAt })) }));
  let orphanDevices;
  if (app !== "mechanic" && !userId) {
    // Tokens whose userId has no ZoooomUser row (test accounts, deleted users): reachable only by test send.
    const { ScanCommand } = await import("@aws-sdk/lib-dynamodb");
    const r = await ddb.send(new ScanCommand({ TableName: T.token, Select: "COUNT" }));
    orphanDevices = Math.max(0, (r.Count || 0) - aud.counts.devices);
  }
  return { status: 200, body: { app: aud.filters.app, counts: aud.counts, orphanDevices, users } };
}

// ───────────────────────────── delivery logs ─────────────────────────────

/** CloudWatch Logs subscription: SNS delivery-status lines -> one "delivery" row per push. */
export async function ingestDeliveryLogs(event) {
  const payload = JSON.parse(gunzipSync(Buffer.from(event.awslogs.data, "base64")).toString("utf8"));
  let written = 0, unmatched = 0;
  for (const le of payload.logEvents || []) {
    let m; try { m = JSON.parse(le.message); } catch { continue; }
    const messageId = m?.notification?.messageId; if (!messageId) continue;
    const r = await ddb.send(new QueryCommand({ TableName: T.event, IndexName: "messageId-index", KeyConditionExpression: "messageId = :m", ExpressionAttributeValues: { ":m": messageId } }));
    const send = (r.Items || []).find((x) => x.kind === "send");
    if (!send) { unmatched++; continue; }   // not a campaign push (e.g. deal notifications, staging traffic)
    const ok = String(m.status).toUpperCase() === "SUCCESS";
    const row = { pushId: send.pushId, kind: "delivery", campaignId: send.campaignId, userId: send.userId, platform: send.platform, app: "consumer", status: ok ? "delivered" : "failed", statusCode: m.delivery?.statusCode ?? null, providerResponse: String(m.delivery?.providerResponse ?? "").slice(0, 500), at: new Date(le.timestamp || Date.now()).toISOString(), ...(send.test ? { test: true } : {}) };
    const first = await ddb.send(new PutCommand({ TableName: T.event, Item: row, ConditionExpression: "attribute_not_exists(pushId)" })).then(() => true, () => false);
    if (first) { written++; if (!send.test) await bump(send.campaignId, ok ? "delivered" : "deliveryFailed"); }
  }
  console.log(JSON.stringify({ deliveryLogs: payload.logGroup, events: (payload.logEvents || []).length, written, unmatched }));
  return { written, unmatched };
}

// ───────────────────────────── handler ─────────────────────────────

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  return typeof raw === "string" ? JSON.parse(raw) : raw;
}

export const handler = async (event = {}, context = {}) => {
  // ── non-HTTP (IAM-only) invocations ──
  if (event.awslogs?.data) return ingestDeliveryLogs(event);
  if (!event.httpMethod && event.internal === "scheduled-send") {
    const c = await getItem(event.campaignId);
    if (!c || c.status !== "scheduled") { console.log(JSON.stringify({ scheduledSend: event.campaignId, skipped: c?.status || "missing" })); return { skipped: true }; }
    const r = await startSend(event.campaignId, c.scheduledBy || "system:scheduler", { fromStatus: ["scheduled"], context });
    console.log(JSON.stringify({ scheduledSend: event.campaignId, result: r.body }));
    return r.body;
  }
  if (!event.httpMethod && event.internal === "send-chunk") {
    const c = await getItem(event.campaignId);
    if (!c || c.status !== "sending") return { skipped: true };
    const r = await deliver(c, event.recipients || []);
    await tally(event.campaignId, r.sent, r.failed, (event.recipients || []).length);
    return { sent: r.sent, failed: r.failed };
  }
  if (!event.httpMethod) return { error: "unsupported_invocation" };

  if (event.httpMethod === "OPTIONS") return { statusCode: 200, headers: CORS, body: "" };
  const staff = verifiedStaff(event, STAFF_POOL_ID);
  if (!staff.ok) return reply(401, { error: "unauthorized", reason: staff.reason });

  const path = String(event.resource || event.path || "").replace(/\/+$/, "");
  const qs = event.queryStringParameters || {};
  let body;
  try { body = parseBody(event); } catch { return reply(400, { error: "invalid_json" }); }

  try {
    if (event.httpMethod === "GET") {
      if (path.endsWith("/push/campaign")) { const r = await campaignDetail(str(qs.id, 80)); return reply(r.status, r.body); }
      if (path.endsWith("/push/templates")) return reply(200, { templates: await listItems("template", { q: qs.q }) });
      if (path.endsWith("/push/users")) return reply(200, { users: await searchPeople(ddb, T, { app: qs.app, q: qs.q, limit: Number(qs.limit || 25) }) });
      if (path.endsWith("/push/devices")) { const r = await devicesView(qs.app, str(qs.userId, 80)); return reply(r.status, r.body); }
      if (path.endsWith("/push")) {
        return reply(200, { campaigns: await listItems(qs.kind === "template" ? "template" : "campaign", { status: str(qs.status, 20), q: qs.q }), categories: CATEGORIES, limits: LIMITS });
      }
      return reply(404, { error: "no_route" });
    }
    if (event.httpMethod !== "POST") return reply(405, { error: "method_not_allowed" });

    if (path.endsWith("/push/audience")) {
      const aud = await resolveAudience(ddb, T, body.filters || body.audience || body);
      const sample = aud.people.slice(0, 25).map((p) => ({ userId: p.userId, name: p.name, email: p.email, ios: p.devices.filter((d) => d.platform === "ios").length, android: p.devices.filter((d) => d.platform === "android").length }));
      return reply(200, { counts: aud.counts, sample, truncated: aud.truncated, ignoredFilters: aud.ignoredFilters, filters: aud.filters });
    }
    if (!path.endsWith("/push")) return reply(404, { error: "no_route" });

    const action = str(body.action, 40);
    const done = (r) => reply(r.status, r.body);
    switch (action) {
      case "save-draft": return done(await saveDraft(staff.actor, body, "campaign"));
      case "save-template": return done(await saveDraft(staff.actor, { ...body, templateId: body.templateId }, "template"));
      case "delete-template": {
        const id = str(body.templateId, 80); const cur = await getItem(id);
        if (!cur || cur.kind !== "template") return reply(404, { error: "not_found" });
        await ddb.send(new DeleteCommand({ TableName: T.campaign, Key: { campaignId: id } }));
        audit(staff.actor, "template-delete", id);
        return reply(200, { deleted: id });
      }
      case "preview-payload": {
        const v = normalizeMessage(body.message || {});
        const size = sizeCheck(v.message);
        const ids = { campaignId: "c_preview", pushId: "p_preview" };
        return reply(200, { ok: v.ok && !size.errors.length, errors: [...v.errors, ...size.errors], size, message: v.message,
          sns: { ios: JSON.parse(snsMessage("ios", v.message, ids)), android: JSON.parse(snsMessage("android", v.message, ids)), iosAttributes: apnsAttributes(v.message) },
          expo: expoMessage(v.message, ids, "ExponentPushToken[…]") });
      }
      case "test-send": {
        const userIds = (Array.isArray(body.testUserIds) ? body.testUserIds : []).map((x) => String(x).trim()).filter(Boolean);
        if (!userIds.length || userIds.length > MAX_TEST_USERS) return reply(400, { error: "test_users", message: `Pick 1 to ${MAX_TEST_USERS} test users.` });
        let c = body.campaignId ? await getItem(str(body.campaignId, 80)) : null;
        if (!c || c.status === "draft") {
          // Save what is on screen first, so the test is exactly what would be sent.
          const r = await saveDraft(staff.actor, body, "campaign");
          if (r.status !== 200) return done(r);
          c = r.body.campaign;
        }
        const v = normalizeMessage(c.message || {}); const size = sizeCheck(v.message);
        if (!v.ok || size.errors.length) return reply(400, { error: "invalid_message", details: [...v.errors, ...size.errors], campaignId: c.campaignId });
        const recs = await testRecipients(c.app, userIds, c.audience?.platform);
        const r = await deliver({ ...c, message: v.message }, recs, true);
        await ddb.send(new UpdateCommand({ TableName: T.campaign, Key: { campaignId: c.campaignId }, UpdateExpression: "SET audit = list_append(if_not_exists(audit,:e), :ae), lastTestAt = :t", ExpressionAttributeValues: { ":e": [], ":ae": [auditEntry(staff.actor, "test-send", { userIds, devices: recs.length })], ":t": nowIso() } }));
        audit(staff.actor, "test-send", c.campaignId, { users: userIds.length, devices: recs.length });
        return reply(200, { campaignId: c.campaignId, devices: recs.length, sent: r.sent, failed: r.failed, results: r.rows.map((x) => ({ userId: x.userId, platform: x.platform, status: x.status, error: x.error || null, pushId: x.pushId })), note: recs.length ? undefined : "None of these users has a registered device on the selected platform." });
      }
      case "send-now": return done(await startSend(str(body.campaignId, 80), staff.actor, { fromStatus: ["draft"], expectRecipients: body.expectRecipients, context }));
      case "schedule": return done(await schedule(staff.actor, body, context));
      case "cancel": return done(await cancel(staff.actor, body));
      case "duplicate": return done(await duplicate(staff.actor, body));
      default: return reply(400, { error: "unknown_action", actions: ["save-draft", "preview-payload", "test-send", "send-now", "schedule", "cancel", "duplicate", "save-template", "delete-template"] });
    }
  } catch (e) {
    console.error("[push] failed", e);
    return reply(500, { error: "server_error", message: e.message });
  }
};
