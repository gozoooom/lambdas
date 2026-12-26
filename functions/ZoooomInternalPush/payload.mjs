/**
 * Push payload building + validation for ZoooomInternalPush (pure: no SDK, no I/O).
 *
 * One validated `message` (what staff composed) becomes three wire formats:
 *   - APNs JSON for SNS (consumer iOS, platform app APNS/carsido-consumer-ios-dev)
 *   - FCM HTTP v1 JSON for SNS (consumer Android, platform app GCM/zoooomMobile-android,
 *     AuthenticationMethod=Token, so the `fcmV1Message` envelope is used for full control)
 *   - Expo push API messages (mechanic app; Expo holds the APNs/FCM credentials)
 *
 * UNICODE: every string goes through JSON.stringify exactly once per layer (SNS wants the
 * per-platform payload as a JSON *string* inside the outer JSON). Emoji, accents, CJK,
 * quotes and <tags> are plain UTF-8 and round-trip; byte limits are measured in UTF-8
 * bytes (Buffer.byteLength), not JS string length, because an emoji is 4 bytes.
 * Strings with broken surrogate pairs (half an emoji from a bad paste) are rejected,
 * because APNs/FCM would reject or mangle them.
 *
 * ACTION BUTTONS: iOS cannot create button titles at send time. The consumer app registers
 * these categories in advance, so staff pick one of them; only the per-button LINK is free.
 * Android buttons are best-effort only (the OS renders the notification payload and has no
 * buttons), and Android dismissals are not reported.
 */

export const CATEGORIES = {
  carsido_basic: [],
  carsido_view: [{ id: "view", title: "View" }],
  carsido_view_later: [{ id: "view", title: "View" }, { id: "later", title: "Later" }],
  carsido_yes_no: [{ id: "yes", title: "Yes" }, { id: "no", title: "No" }],
};
export const DEFAULT_CATEGORY = "carsido_basic";

export const LIMITS = {
  apnsBytes: 4096,     // APNs alert payload limit (the whole `aps` + custom keys JSON)
  fcmBytes: 4096,      // FCM: notification + data payload limit
  expoBytes: 4096,     // Expo forwards to APNs/FCM, same ceiling
  title: 200, subtitle: 200, body: 2000, url: 1000, imageUrl: 1000, threadId: 64, collapseKey: 64,
  softTitle: 50, softBody: 150,   // what fits on a lock screen; UI warns, server does not block
};

const INTERRUPTION = new Set(["passive", "active", "time-sensitive"]);
const PRIORITY = new Set(["high", "normal"]);

const s = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
const trimOrNull = (v) => { const t = s(v).trim(); return t ? t : null; };

/** Validate + normalise what the composer sent. Returns {ok, message, errors[]}. */
export function normalizeMessage(input = {}) {
  const errors = [];
  const silent = input.silent === true;
  const m = {
    title: trimOrNull(input.title),
    subtitle: trimOrNull(input.subtitle),
    body: trimOrNull(input.body),
    url: trimOrNull(input.url),
    imageUrl: trimOrNull(input.imageUrl),
    sound: input.sound === false ? false : true,
    badge: input.badge === "" || input.badge == null ? null : Number(input.badge),
    interruptionLevel: trimOrNull(input.interruptionLevel),
    threadId: trimOrNull(input.threadId),
    androidPriority: trimOrNull(input.androidPriority) || "high",
    androidChannel: "default",   // the only channel the consumer app creates
    collapseKey: trimOrNull(input.collapseKey),
    ttlSeconds: input.ttlSeconds === "" || input.ttlSeconds == null ? null : Number(input.ttlSeconds),
    categoryId: trimOrNull(input.categoryId) || DEFAULT_CATEGORY,
    actionUrls: {},
    silent,
  };

  for (const k of ["title", "subtitle", "body", "url", "imageUrl", "threadId", "collapseKey"]) {
    const v = m[k];
    if (v == null) continue;
    if (typeof v.isWellFormed === "function" && !v.isWellFormed()) errors.push(`${k}: contains a broken character (half an emoji?). Retype it.`);
    if (v.length > LIMITS[k]) errors.push(`${k}: ${v.length} characters, the limit is ${LIMITS[k]}`);
  }
  if (!silent && !m.title && !m.body) errors.push("title or body is required (or turn on silent / data-only)");
  if (m.url && !(m.url.startsWith("/") || /^https:\/\//i.test(m.url))) errors.push("url: use an app path starting with \"/\" (e.g. /dashboard/mygarage) or an https:// link");
  if (m.imageUrl && !/^https:\/\//i.test(m.imageUrl)) errors.push("imageUrl: must be an https:// link");
  if (m.badge != null && (!Number.isInteger(m.badge) || m.badge < 0 || m.badge > 9999)) errors.push("badge: a whole number 0-9999");
  if (m.interruptionLevel && !INTERRUPTION.has(m.interruptionLevel)) errors.push("interruptionLevel: passive, active or time-sensitive");
  if (!PRIORITY.has(m.androidPriority)) errors.push("androidPriority: high or normal");
  if (m.ttlSeconds != null && (!Number.isInteger(m.ttlSeconds) || m.ttlSeconds < 0 || m.ttlSeconds > 2419200)) errors.push("ttlSeconds: 0 to 2419200 (28 days)");
  if (!CATEGORIES[m.categoryId]) errors.push(`categoryId: one of ${Object.keys(CATEGORIES).join(", ")}`);
  else {
    const raw = input.actionUrls && typeof input.actionUrls === "object" ? input.actionUrls : {};
    for (const b of CATEGORIES[m.categoryId]) {
      const u = trimOrNull(raw[b.id]);
      if (!u) continue;
      if (!(u.startsWith("/") || /^https:\/\//i.test(u))) errors.push(`button "${b.title}" link: app path starting with "/" or https://`);
      else if (u.length > LIMITS.url) errors.push(`button "${b.title}" link: too long`);
      else m.actionUrls[b.id] = u;
    }
  }
  if (silent) { m.sound = false; m.badge = m.badge ?? null; }
  // The message is returned even when invalid, so a draft can be saved half-written;
  // send/schedule/test refuse anything with errors.
  return { ok: errors.length === 0, message: m, errors };
}

/**
 * The custom data every push carries. campaignId + pushId are how the app reports
 * received/opened/action/dismissed back to POST /push_notifications/event.
 */
export function dataFields(m, { campaignId, pushId }) {
  const d = { type: "campaign", campaignId, pushId, categoryId: m.categoryId };
  if (m.url) d.url = m.url;
  const actions = (CATEGORIES[m.categoryId] || []).filter((b) => m.actionUrls[b.id]).map((b) => ({ id: b.id, url: m.actionUrls[b.id] }));
  if (actions.length) d.actions = JSON.stringify(actions);
  if (m.imageUrl) d.imageUrl = m.imageUrl;
  return d;
}

/** APNs payload object (aps + custom keys). */
export function apnsPayload(m, ids) {
  const data = dataFields(m, ids);
  const aps = { category: m.categoryId };
  if (m.silent) {
    aps["content-available"] = 1;
  } else {
    const alert = {};
    if (m.title) alert.title = m.title;
    if (m.subtitle) alert.subtitle = m.subtitle;
    if (m.body) alert.body = m.body;
    aps.alert = alert;
    if (m.sound) aps.sound = "default";
    if (m.threadId) aps["thread-id"] = m.threadId;
    if (m.interruptionLevel) aps["interruption-level"] = m.interruptionLevel;
    // An image needs a Notification Service Extension in the app to download and attach
    // it; mutable-content lets one run. Without the extension iOS shows text only.
    if (m.imageUrl) aps["mutable-content"] = 1;
  }
  if (m.badge != null) aps.badge = m.badge;
  // Custom keys at the top level (what ZoooomSendMobileNotification already sends and the
  // app reads) AND under `body`, which is where expo-notifications looks for `data` on iOS.
  return { aps, ...data, body: data };
}

/** SNS MessageAttributes for APNs headers. */
export function apnsAttributes(m) {
  const a = {
    "AWS.SNS.MOBILE.APNS.PUSH_TYPE": { DataType: "String", StringValue: m.silent ? "background" : "alert" },
    "AWS.SNS.MOBILE.APNS.PRIORITY": { DataType: "String", StringValue: m.silent || m.interruptionLevel === "passive" ? "5" : "10" },
  };
  if (m.collapseKey) a["AWS.SNS.MOBILE.APNS.COLLAPSE_ID"] = { DataType: "String", StringValue: m.collapseKey };
  if (m.ttlSeconds != null) a["AWS.SNS.MOBILE.APNS.TTL"] = { DataType: "String", StringValue: String(m.ttlSeconds) };
  return a;
}

/** FCM HTTP v1 `message` (without token; SNS fills the target from the endpoint). */
export function fcmMessage(m, ids) {
  const data = Object.fromEntries(Object.entries(dataFields(m, ids)).map(([k, v]) => [k, s(v)]));
  const android = { priority: m.androidPriority === "normal" ? "NORMAL" : "HIGH" };
  if (m.ttlSeconds != null) android.ttl = `${m.ttlSeconds}s`;
  if (m.collapseKey) android.collapse_key = m.collapseKey;
  const msg = { data, android };
  if (!m.silent) {
    const notification = {};
    if (m.title) notification.title = m.title;
    if (m.body) notification.body = m.body;
    if (m.imageUrl) notification.image = m.imageUrl;
    msg.notification = notification;
    // No click_action on purpose: an intent action the app does not declare makes the tap
    // do nothing. The tap opens the app; data.url / data.actions drive navigation.
    android.notification = { channel_id: m.androidChannel };
    if (m.sound) android.notification.sound = "default";
    if (m.collapseKey) android.notification.tag = m.collapseKey;
  }
  return msg;
}

/** The SNS Publish `Message` (MessageStructure=json) for a platform. */
export function snsMessage(platform, m, ids) {
  const fallback = m.body || m.title || "";
  if (platform === "ios") {
    const p = JSON.stringify(apnsPayload(m, ids));
    return JSON.stringify({ default: fallback, APNS: p, APNS_SANDBOX: p });
  }
  return JSON.stringify({ default: fallback, GCM: JSON.stringify({ fcmV1Message: { message: fcmMessage(m, ids) } }) });
}

/** One Expo push message (mechanic app). */
export function expoMessage(m, ids, to) {
  const msg = {
    to, data: dataFields(m, ids), categoryId: m.categoryId,
    priority: m.androidPriority === "normal" ? "normal" : "high",
    channelId: "default",
  };
  if (m.silent) msg._contentAvailable = true;
  else {
    if (m.title) msg.title = m.title;
    if (m.subtitle) msg.subtitle = m.subtitle;
    if (m.body) msg.body = m.body;
    if (m.sound) msg.sound = "default";
    if (m.imageUrl) { msg.mutableContent = true; msg.richContent = { image: m.imageUrl }; }
    if (m.interruptionLevel) msg.interruptionLevel = m.interruptionLevel;
  }
  if (m.badge != null) msg.badge = m.badge;
  if (m.ttlSeconds != null) msg.ttl = m.ttlSeconds;
  return msg;
}

const bytes = (o) => Buffer.byteLength(typeof o === "string" ? o : JSON.stringify(o), "utf8");
// Sizes are checked with ids the same length as the real ones (uuid-sized pushId).
const SIZE_IDS = { campaignId: "c_00000000-0000-0000-0000-000000000000", pushId: "p_00000000-0000-0000-0000-000000000000" };

/** Byte sizes per platform + errors when over a provider limit. */
export function sizeCheck(m) {
  const ios = bytes(apnsPayload(m, SIZE_IDS));
  const f = fcmMessage(m, SIZE_IDS);
  const android = bytes({ notification: f.notification || {}, data: f.data });
  const expo = bytes(expoMessage(m, SIZE_IDS, "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]"));
  const errors = [];
  if (ios > LIMITS.apnsBytes) errors.push(`iOS payload is ${ios} bytes; Apple's limit is ${LIMITS.apnsBytes}. Shorten the text or links.`);
  if (android > LIMITS.fcmBytes) errors.push(`Android payload is ${android} bytes; Google's limit is ${LIMITS.fcmBytes}. Shorten the text or links.`);
  if (expo > LIMITS.expoBytes) errors.push(`Mechanic app payload is ${expo} bytes; the limit is ${LIMITS.expoBytes}.`);
  return { bytes: { ios, android, expo }, limits: { ios: LIMITS.apnsBytes, android: LIMITS.fcmBytes, expo: LIMITS.expoBytes }, errors };
}
