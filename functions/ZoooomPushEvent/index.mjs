/**
 * ZoooomPushEvent: the apps report what happened to a push.
 *
 *   POST /push_notifications/event      (consumer gateway, Cognito authorizer, same as register_token;
 *                                        mechanic gateway with the mechanic authorizer)
 *   body { pushId?, campaignId?, event: "received"|"opened"|"action"|"dismissed",
 *          action?: string, platform: "ios"|"android", at?: ISO }
 *
 * userId comes from the verified token claims (sub), never the body.
 * "received" = arrived while the app was in the foreground; "dismissed" is iOS only (needs a
 * category on the push, which every campaign push carries: carsido_basic by default).
 *
 * IDEMPOTENT per (pushId, event, action): the row key is pk=pushId, sk=event or "action#<id>",
 * written with attribute_not_exists, so a retried report is a 200 { duplicate: true } and is
 * not double-counted. The first "opened" also bumps the campaign's headline counts.opened.
 *
 * If pushId belongs to a send row for ANOTHER user, the report is refused (403): one user
 * cannot inflate another campaign's stats. campaignId always comes from the send row when
 * there is one. Reports without a pushId (e.g. an older app build) are kept, keyed by
 * campaign + user, so they still count once per user.
 *
 * Env: EVENT_TABLE (ZoooomPushEvent_<env>), CAMPAIGN_TABLE (ZoooomPushCampaign_<env>),
 *      APP ("consumer" | "mechanic" label stored on the row; optional, else from the pool).
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const REGION = process.env.AWS_REGION || "us-west-2";
const EVENT_TABLE = process.env.EVENT_TABLE || "ZoooomPushEvent_dev";
const CAMPAIGN_TABLE = process.env.CAMPAIGN_TABLE || "ZoooomPushCampaign_dev";
const MECHANIC_POOLS = new Set((process.env.MECHANIC_POOL_IDS || "us-west-2_txbLud6fS").split(",").map((x) => x.trim()).filter(Boolean));

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), { marshallOptions: { removeUndefinedValues: true } });

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token" };
const reply = (statusCode, body) => ({ statusCode, headers: { ...CORS, "Content-Type": "application/json" }, body: JSON.stringify(body) });

const EVENTS = new Set(["received", "opened", "action", "dismissed"]);
const ID_RE = /^[A-Za-z0-9_\-:.]{1,100}$/;

export function validate(body) {
  const errors = [];
  const event = String(body.event || "");
  if (!EVENTS.has(event)) errors.push("event must be received, opened, action or dismissed");
  const platform = String(body.platform || "");
  if (!["ios", "android"].includes(platform)) errors.push("platform must be ios or android");
  const pushId = body.pushId == null || body.pushId === "" ? null : String(body.pushId);
  const campaignId = body.campaignId == null || body.campaignId === "" ? null : String(body.campaignId);
  if (pushId && !ID_RE.test(pushId)) errors.push("pushId is not valid");
  if (campaignId && !ID_RE.test(campaignId)) errors.push("campaignId is not valid");
  if (!pushId && !campaignId) errors.push("pushId or campaignId is required");
  let action = null;
  if (event === "action") {
    action = String(body.action || "").trim();
    if (!/^[A-Za-z0-9_\-]{1,40}$/.test(action)) errors.push("action (the button id) is required for event=action");
  }
  let at = new Date().toISOString();
  if (body.at) {
    const t = Date.parse(body.at);
    // Accept device clocks within a week back / 10 minutes ahead; otherwise use server time.
    if (!Number.isNaN(t) && t > Date.now() - 7 * 86400_000 && t < Date.now() + 600_000) at = new Date(t).toISOString();
  }
  return { ok: errors.length === 0, errors, v: { event, platform, pushId, campaignId, action, at } };
}

export const handler = async (event = {}) => {
  if (event.httpMethod === "OPTIONS") return { statusCode: 200, headers: CORS, body: "" };
  const claims = event.requestContext?.authorizer?.claims || event.requestContext?.authorizer?.jwt?.claims;
  const userId = claims?.sub;
  if (!userId) return reply(401, { error: "Unauthorized" });
  const pool = String(claims.iss || "").split("/").pop();
  const app = process.env.APP || (MECHANIC_POOLS.has(pool) ? "mechanic" : "consumer");

  let body;
  try { body = typeof event.body === "string" ? JSON.parse(event.body) : event.body || {}; }
  catch { return reply(400, { error: "invalid JSON body" }); }
  const { ok, errors, v } = validate(body);
  if (!ok) return reply(400, { error: "invalid", details: errors });

  try {
    let campaignId = v.campaignId, test;
    if (v.pushId) {
      const s = await ddb.send(new GetCommand({ TableName: EVENT_TABLE, Key: { pushId: v.pushId, kind: "send" } }));
      if (s.Item) {
        if (s.Item.userId !== userId) return reply(403, { error: "this push was not sent to you" });
        campaignId = s.Item.campaignId; test = s.Item.test;
      }
    }
    const pk = v.pushId || `nopush#${campaignId}#${userId}`;
    const kind = v.event === "action" ? `action#${v.action}` : v.event;
    const row = { pushId: pk, kind, campaignId: campaignId || undefined, userId, platform: v.platform, app, event: v.event, action: v.action || undefined, at: v.at, receivedAt: new Date().toISOString(), ...(test ? { test: true } : {}) };
    try {
      await ddb.send(new PutCommand({ TableName: EVENT_TABLE, Item: row, ConditionExpression: "attribute_not_exists(pushId)" }));
    } catch (e) {
      if (e.name === "ConditionalCheckFailedException") return reply(200, { success: true, duplicate: true });
      throw e;
    }
    if (v.event === "opened" && campaignId && !test) {
      await ddb.send(new UpdateCommand({ TableName: CAMPAIGN_TABLE, Key: { campaignId }, ConditionExpression: "attribute_exists(campaignId)", UpdateExpression: "ADD #c.#o :one", ExpressionAttributeNames: { "#c": "counts", "#o": "opened" }, ExpressionAttributeValues: { ":one": 1 } })).catch(() => {});
    }
    return reply(200, { success: true });
  } catch (e) {
    console.error("[pushEvent] failed", e);
    return reply(500, { error: "server_error" });
  }
};
