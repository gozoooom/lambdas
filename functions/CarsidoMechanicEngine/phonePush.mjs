/**
 * Phone push to CUSTOMERS in the Carsido consumer app (Dec 26 2026, DEV). The same service
 * updates the website gets by email + web push (webPush.mjs), sent to the customer's phones.
 *
 * DEVICES  MobileNotificationToken_<env> (PK userId, SK token) rows {platform, endpointArn}, written by
 *          mobileRegisterToken. Delivery through SNS platform endpoints (APNs for iOS, FCM v1 for
 *          Android); the same payload shape as ZoooomInternalPush/payload.mjs (custom keys at the top
 *          level AND under `body` on iOS; string-only `data` on Android).
 * TAPS     data.requestId (+ screen/href/url = /dashboard/service/requests/<id>) opens the request in
 *          the app (pushNotifications.ts handleNotificationResponse -> openAppLink); without a request
 *          it opens /dashboard/service/appointments.
 * TRACKING every push carries data.pushId + data.campaignId ("svc_<kind>"), and a "send" row is written to
 *          ZoooomPushEvent_<env> (pk pushId, sk "send", messageId), so the app's received/opened/dismissed
 *          reports (ZoooomPushEvent) and SNS delivery logs (ZoooomInternalPush) count like campaign pushes.
 * OPT-OUT  ZoooomUser.notificationPreferences.servicePush === false (the same map the service emails read
 *          for serviceEmailNotifications). Default ON. Set by POST /ServicePush {action:"set-phone-push"}.
 * STALE    EndpointDisabledException -> delete the SNS endpoint and the token row (as ZoooomSendMobileNotification).
 * PRIVACY  lock-screen text is customerPushText(): never an address, a price or a name.
 * BEST EFFORT  a failed push never fails the action that caused it; sendToCustomer never throws.
 */
import { randomUUID } from "node:crypto";
import { customerPushText } from "./webPush.mjs";

export const CATEGORY = "carsido_basic";

/** The in-app path a service push opens. */
export function servicePath(data = {}) {
  return data.requestId ? `/dashboard/service/requests/${encodeURIComponent(data.requestId)}` : "/dashboard/service/appointments";
}

/** Custom keys every phone push carries (what the consumer app reads on tap and reports back). */
export function serviceData(kind, data, ids) {
  const url = servicePath(data);
  const d = { type: "service", kind, url, href: url, pushId: ids.pushId, campaignId: ids.campaignId, categoryId: CATEGORY,
    screen: data.requestId ? "ServiceRequestDetail" : "ServiceAppointments" };
  if (data.requestId) d.requestId = String(data.requestId);
  return d;
}

/** SNS Publish input (MessageStructure json) for one device. */
export function phoneMessage(platform, text, kind, data, ids) {
  const d = serviceData(kind, data, ids);
  if (platform === "ios") {
    const aps = { alert: { title: text.title, body: text.body }, sound: "default", category: CATEGORY };
    if (data.requestId) aps["thread-id"] = `svc-${String(data.requestId).slice(0, 60)}`;
    const p = JSON.stringify({ aps, ...d, body: d });
    return {
      MessageStructure: "json",
      Message: JSON.stringify({ default: text.body || text.title, APNS: p, APNS_SANDBOX: p }),
      MessageAttributes: {
        "AWS.SNS.MOBILE.APNS.PUSH_TYPE": { DataType: "String", StringValue: "alert" },
        "AWS.SNS.MOBILE.APNS.PRIORITY": { DataType: "String", StringValue: "10" },
      },
    };
  }
  const strData = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
  const message = {
    data: strData,
    notification: { title: text.title, body: text.body },
    android: { priority: "HIGH", notification: { channel_id: "default", sound: "default" } },
  };
  return { MessageStructure: "json", Message: JSON.stringify({ default: text.body || text.title, GCM: JSON.stringify({ fcmV1Message: { message } }) }) };
}

/** Is service phone push on for this ZoooomUser.notificationPreferences map? Default on. */
export const phonePushOn = (prefs) => !(prefs && prefs.servicePush === false);

/**
 * deps: ddb, T {mobileToken, pushEvent, user}, cmd {QueryCommand, DeleteCommand, PutCommand, UpdateCommand},
 *       sns, PublishCommand, DeleteEndpointCommand, prefsFor(userId) -> prefs map | null, newId?()
 */
export function makePhonePush(deps) {
  const { ddb, T, cmd, sns, PublishCommand, DeleteEndpointCommand, prefsFor } = deps;
  const { QueryCommand, DeleteCommand, PutCommand, UpdateCommand } = cmd;
  const newId = deps.newId || (() => `p_${randomUUID()}`);

  async function devicesOf(userId) {
    const r = await ddb.send(new QueryCommand({ TableName: T.mobileToken, KeyConditionExpression: "userId = :u", ExpressionAttributeValues: { ":u": userId } }));
    return (r.Items || []).filter((x) => typeof x.endpointArn === "string" && x.endpointArn.startsWith("arn:aws:sns:"));
  }

  async function sendOne(userId, dev, text, kind, data) {
    const platform = dev.platform === "ios" ? "ios" : "android";
    const ids = { pushId: newId(), campaignId: `svc_${kind}` };
    const row = { pushId: ids.pushId, kind: "send", campaignId: ids.campaignId, userId, platform, app: "consumer", source: "service",
      serviceKind: kind, requestId: data.requestId ? String(data.requestId) : undefined, sentAt: new Date().toISOString() };
    try {
      const r = await sns.send(new PublishCommand({ TargetArn: dev.endpointArn, ...phoneMessage(platform, text, kind, data, ids) }));
      Object.assign(row, { status: "sent", messageId: r.MessageId });
    } catch (e) {
      Object.assign(row, { status: "failed", error: `${e.name}`.slice(0, 100) });
      if (e.name === "EndpointDisabledException") {
        row.tokenRemoved = true;
        await sns.send(new DeleteEndpointCommand({ EndpointArn: dev.endpointArn })).catch(() => {});
        await ddb.send(new DeleteCommand({ TableName: T.mobileToken, Key: { userId, token: dev.token } })).catch(() => {});
      }
    }
    if (T.pushEvent) await ddb.send(new PutCommand({ TableName: T.pushEvent, Item: row })).catch((e) => console.warn(JSON.stringify({ phonePush: kind, eventRow: e.name })));
    return row;
  }

  /** Push a service update to every phone the customer registered. Never throws. */
  async function sendToCustomer(customerUserId, kind, data = {}) {
    try {
      if (!customerUserId) return { sent: 0, reason: "no_customer" };
      const text = customerPushText(kind, data);
      if (!text) return { sent: 0, reason: "no_template" };
      const prefs = prefsFor ? await prefsFor(customerUserId).catch(() => null) : null;
      if (!phonePushOn(prefs)) return { sent: 0, reason: "opted_out" };
      const devices = await devicesOf(customerUserId);
      if (!devices.length) return { sent: 0, reason: "no_devices" };
      const rows = await Promise.all(devices.map((d) => sendOne(customerUserId, d, text, kind, data)));
      const sent = rows.filter((r) => r.status === "sent").length;
      console.log(JSON.stringify({ phonePush: kind, sent, of: devices.length, removed: rows.filter((r) => r.tokenRemoved).length }));
      return { sent, of: devices.length };
    } catch (e) {
      console.warn(JSON.stringify({ phonePush: kind, error: e.name || e.message }));
      return { sent: 0, error: e.name || e.message };
    }
  }

  /** The customer's ZoooomUser row (composite key IdUser + email). */
  async function userRow(userId) {
    const r = await ddb.send(new QueryCommand({ TableName: T.user, KeyConditionExpression: "IdUser = :u", ExpressionAttributeValues: { ":u": userId }, Limit: 1 }));
    return r.Items?.[0] || null;
  }

  async function getPref(userId) {
    const u = await userRow(userId);
    return phonePushOn(u ? (u.notificationPreferences || u.preferences || {}) : null);
  }

  /** notificationPreferences.servicePush = enabled (creates the map when the row has none). */
  async function setPref(userId, enabled) {
    if (typeof enabled !== "boolean") return { http: 400, error: "enabled: true or false" };
    const u = await userRow(userId);
    if (!u?.email) return { http: 404, error: "user_not_found" };
    const Key = { IdUser: u.IdUser, email: u.email };
    const at = new Date().toISOString();
    try {
      await ddb.send(new UpdateCommand({ TableName: T.user, Key, ConditionExpression: "attribute_exists(notificationPreferences)",
        UpdateExpression: "SET notificationPreferences.servicePush = :v, notificationPreferences.servicePushAt = :t",
        ExpressionAttributeValues: { ":v": enabled, ":t": at } }));
    } catch (e) {
      if (e.name !== "ConditionalCheckFailedException" && e.name !== "ValidationException") throw e;
      await ddb.send(new UpdateCommand({ TableName: T.user, Key, ConditionExpression: "attribute_exists(IdUser)",
        UpdateExpression: "SET notificationPreferences = :m", ExpressionAttributeValues: { ":m": { servicePush: enabled, servicePushAt: at } } }));
    }
    return { http: 200, phonePush: enabled };
  }

  return { sendToCustomer, getPref, setPref, devicesOf };
}
