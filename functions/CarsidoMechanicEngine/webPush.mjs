/**
 * Web push to CUSTOMERS on the consumer site (Round 3, Dec 24 2026, DEV). No npm package: VAPID
 * (RFC 8292, ES256 JWT) and message encryption (RFC 8291, aes128gcm per RFC 8188) with node:crypto.
 *
 *   GET  /ServicePush                         -> {vapidPublicKey}
 *   POST /ServicePush {action:"subscribe", subscription:{endpoint, keys:{p256dh, auth}}, userAgent?}
 *   POST /ServicePush {action:"unsubscribe", endpoint}
 *
 * KEYS     VAPID key pair in Secrets Manager `carsido/webpush/vapid-<env>` (JSON {publicKey, privateKey,
 *          subject}; base64url raw P-256 point / scalar). Created by lib/create-service-policy-infra.sh.
 * STORAGE  CarsidoWebPushSubscription_{env}: customerUserId (HASH) + subId (RANGE, sha256 of the endpoint).
 *          At most 10 per customer (oldest dropped). An endpoint the push service answers 404/410 for is deleted.
 * SAFETY   endpoints must be https on a known browser push service (FCM, Mozilla, Apple, Windows): the
 *          sender never POSTs to an arbitrary URL a client registered (no SSRF).
 * PRIVACY  lock-screen title/body never carry an address, a price or a name: service words + time at most.
 *          The payload (encrypted end to end) may carry requestId so the page can open the right card.
 * BEST EFFORT  4 s budget per endpoint; a failed push never fails the action that caused it.
 */
import { createECDH, createHash, createPrivateKey, createCipheriv, createDecipheriv, hkdfSync, randomBytes, sign } from "node:crypto";

const iso = (t) => new Date(t).toISOString();
export const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
const MAX_SUBS = 10;
export const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;

/** A fresh VAPID key pair {publicKey, privateKey} (base64url, raw). */
export function generateVapidKeys() {
  const e = createECDH("prime256v1");
  e.generateKeys();
  const d = e.getPrivateKey();
  return { publicKey: b64u(e.getPublicKey()), privateKey: b64u(Buffer.concat([Buffer.alloc(32 - d.length), d])) };
}

/** Is this a subscription we may send to? {sub} or {error}. */
export function cleanSubscription(s) {
  if (!s || typeof s !== "object") return { error: "subscription required" };
  let u;
  try { u = new URL(String(s.endpoint || "")); } catch { return { error: "subscription.endpoint must be a URL" }; }
  if (u.protocol !== "https:" || !PUSH_HOSTS.test(u.hostname)) return { error: "unsupported_push_service" };
  if (String(s.endpoint).length > 1000) return { error: "endpoint too long" };
  const p256dh = unb64u(s.keys?.p256dh || ""), auth = unb64u(s.keys?.auth || "");
  if (p256dh.length !== 65 || p256dh[0] !== 4) return { error: "keys.p256dh: uncompressed P-256 point" };
  if (auth.length !== 16) return { error: "keys.auth: 16 bytes" };
  return { sub: { endpoint: String(s.endpoint), keys: { p256dh: b64u(p256dh), auth: b64u(auth) } } };
}
export const subIdFor = (endpoint) => createHash("sha256").update(endpoint).digest("hex").slice(0, 32);

/** VAPID Authorization header value for an endpoint. */
export function vapidAuth(endpoint, vapid, nowMs = Date.now(), ttlSec = 12 * 3600) {
  const pub = unb64u(vapid.publicKey);
  const key = createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d: vapid.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) } });
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + ttlSec, sub: vapid.subject || "mailto:noreply@zoooom.app" }));
  const sig = sign("sha256", Buffer.from(`${head}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.publicKey}`;
}

const hkdf = (salt, ikm, info, len) => Buffer.from(hkdfSync("sha256", ikm, salt, info, len));

/** RFC 8291 aes128gcm body for one subscription. `opts` {salt, asPrivate} only for tests. */
export function encryptPayload(sub, plaintext, opts = {}) {
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  const as = createECDH("prime256v1");
  if (opts.asPrivate) as.setPrivateKey(opts.asPrivate); else as.generateKeys();
  const asPublic = as.getPublicKey();
  const ecdhSecret = as.computeSecret(uaPublic);
  const ikm = hkdf(authSecret, ecdhSecret, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32);
  const salt = opts.salt || randomBytes(16);
  const cek = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const data = Buffer.concat([Buffer.from(plaintext), Buffer.from([2])]); // single, last record
  const rs = 4096;
  if (data.length + 16 > rs) throw new Error("payload too large");
  const c = createCipheriv("aes-128-gcm", cek, nonce);
  const ct = Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0); header.writeUInt32BE(rs, 16); header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ct]);
}

/** The receiving side (unit tests + the e2e check of a real delivery). */
export function decryptPayload(body, uaPrivate, authSecret) {
  const salt = body.subarray(0, 16), idlen = body.readUInt8(20), asPublic = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const ua = createECDH("prime256v1"); ua.setPrivateKey(uaPrivate);
  const uaPublic = ua.getPublicKey();
  const ikm = hkdf(authSecret, ua.computeSecret(asPublic), Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32);
  const cek = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = pt.length - 1;
  while (end >= 0 && pt[end] === 0) end--; // strip padding
  if (pt[end] !== 2) throw new Error("bad padding delimiter");
  return pt.subarray(0, end).toString("utf8");
}

/** Lock-screen text per kind. Never an address, a price or a name. `p.text` {title, body} overrides. */
export function customerPushText(kind, p = {}) {
  const t = {
    request_sent: ["Request sent", "We'll let you know as soon as a mechanic responds."],
    quote_ready: ["Your quote is ready", "A mechanic sent you a quote. Tap to review it."],
    booked: ["You're booked", p.when ? `Your mechanic is confirmed for ${p.when}.` : "Your mechanic is confirmed."],
    location_available: ["Track your mechanic", "Live location is on for your appointment."],
    on_the_way: ["Your mechanic is on the way", "Tap to see them on the map."],
    arrived: ["Your mechanic has arrived", "They're at your car now."],
    in_progress: ["Work has started", "Your mechanic started on your car."],
    completed: ["Service complete", "Tap to see the details and rate your mechanic."],
    rebooking: ["Finding you another mechanic", "Your mechanic can't make it. Your time stays the same."],
    no_mechanic: ["No mechanic available", "Tap to pick another time."],
    reschedule_proposed: ["New time suggested", "Your mechanic asked to move your appointment. Tap to answer."],
    reschedule_accepted: ["New time confirmed", "Your appointment has moved."],
    reschedule_declined: ["Time change declined", "Your original time stands. You can still cancel free."],
    change_requested: ["Approval needed", "Your mechanic found more work. Tap to review it."],
    findings: ["Findings ready", "Your mechanic shared what they found."],
    no_show: ["Missed appointment", "Your mechanic couldn't find you at the appointment."],
    cancelled: ["Appointment cancelled", "Tap to see the details."],
    payment_action_required: ["Confirm your payment", "Your bank needs you to confirm a payment."],
    // Round 5 (payments, card holds + retries): no amounts on the lock screen.
    payment_card_problem: ["Update your card", "We couldn't place the card hold for your appointment. Tap to fix it."],
    payment_failed: ["Payment didn't go through", "Tap to update your card or try again."],
    cancelled_no_payment: ["Appointment cancelled", "We couldn't secure your card in time. No charge."],
    status_changed: ["Update on your service", "Tap to see what changed."],
  }[kind];
  const title = p.text?.title || t?.[0];
  if (!title) return null;
  return { title: String(title).slice(0, 80), body: String(p.text?.body || t?.[1] || "").slice(0, 160) };
}

/**
 * deps: ddb, T (T.webPushSub), cmd {PutCommand, QueryCommand, DeleteCommand, UpdateCommand},
 * getSecret(name) -> JSON string, env, fetchImpl
 */
export function makeWebPush(deps) {
  const { ddb, T, cmd, env } = deps;
  const { PutCommand, QueryCommand, DeleteCommand, UpdateCommand } = cmd;
  const fetchImpl = deps.fetchImpl || fetch;
  let vapidCache = null;
  async function vapid() {
    if (vapidCache && Date.now() - vapidCache.at < 300000) return vapidCache.v;
    const v = JSON.parse(await deps.getSecret(`carsido/webpush/vapid-${env}`));
    vapidCache = { at: Date.now(), v };
    return v;
  }

  async function subsOf(customerUserId) {
    const r = await ddb.send(new QueryCommand({ TableName: T.webPushSub, KeyConditionExpression: "customerUserId = :c", ExpressionAttributeValues: { ":c": customerUserId } }));
    return r.Items || [];
  }

  async function subscribe(customerUserId, b, now) {
    const { sub, error } = cleanSubscription(b.subscription);
    if (error) return { http: 400, error };
    const subId = subIdFor(sub.endpoint);
    const existing = await subsOf(customerUserId);
    const others = existing.filter((x) => x.subId !== subId).sort((a, b2) => (a.createdAt < b2.createdAt ? -1 : 1));
    for (const old of others.slice(0, Math.max(0, others.length - (MAX_SUBS - 1)))) {
      await ddb.send(new DeleteCommand({ TableName: T.webPushSub, Key: { customerUserId, subId: old.subId } }));
    }
    await ddb.send(new PutCommand({ TableName: T.webPushSub, Item: { customerUserId, subId, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth,
      userAgent: typeof b.userAgent === "string" ? b.userAgent.slice(0, 200) : null, createdAt: existing.find((x) => x.subId === subId)?.createdAt || iso(now), updatedAt: iso(now) } }));
    return { http: 200, subscribed: true, subscriptions: Math.min(MAX_SUBS, others.length + 1) };
  }

  async function unsubscribe(customerUserId, b) {
    const endpoint = typeof b.endpoint === "string" ? b.endpoint : b.subscription?.endpoint;
    if (!endpoint) return { http: 400, error: "endpoint required" };
    await ddb.send(new DeleteCommand({ TableName: T.webPushSub, Key: { customerUserId, subId: subIdFor(endpoint) } }));
    return { http: 200, subscribed: false };
  }

  /** Send one already-built message to one stored subscription. {status, pruned?} */
  async function sendOne(s, message, v, ttl = 86400) {
    const body = encryptPayload({ keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(message));
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    try {
      const res = await fetchImpl(s.endpoint, { method: "POST", signal: ctl.signal, body,
        headers: { Authorization: vapidAuth(s.endpoint, v), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl), Urgency: "high" } });
      if (res.status === 404 || res.status === 410) {
        await ddb.send(new DeleteCommand({ TableName: T.webPushSub, Key: { customerUserId: s.customerUserId, subId: s.subId } })).catch(() => {});
        return { status: res.status, pruned: true };
      }
      if (res.status < 300) await ddb.send(new UpdateCommand({ TableName: T.webPushSub, Key: { customerUserId: s.customerUserId, subId: s.subId },
        UpdateExpression: "SET lastOkAt = :n", ConditionExpression: "attribute_exists(subId)", ExpressionAttributeValues: { ":n": iso(Date.now()) } })).catch(() => {});
      return { status: res.status };
    } catch (e) { return { status: 0, error: e.name === "AbortError" ? "timeout" : e.message }; }
    finally { clearTimeout(timer); }
  }

  /** Push a kind to every browser the customer subscribed. Never throws. */
  async function sendToCustomer(customerUserId, kind, data = {}) {
    try {
      if (!customerUserId) return { sent: 0, reason: "no_customer" };
      const text = customerPushText(kind, data);
      if (!text) return { sent: 0, reason: "no_template" };
      const subs = await subsOf(customerUserId);
      if (!subs.length) return { sent: 0, reason: "no_subscriptions" };
      const v = await vapid();
      const message = { ...text, tag: data.requestId ? `svc-${data.requestId}` : `svc-${kind}`, url: "/dashboard/service/appointments",
        data: { type: kind, ...(data.requestId ? { requestId: data.requestId } : {}) } };
      const results = await Promise.all(subs.map((s) => sendOne(s, message, v)));
      const sent = results.filter((r) => r.status >= 200 && r.status < 300).length;
      console.log(JSON.stringify({ webPush: kind, sent, of: subs.length, pruned: results.filter((r) => r.pruned).length }));
      return { sent, of: subs.length, results: results.map((r) => r.status) };
    } catch (e) {
      console.warn(JSON.stringify({ webPush: kind, error: e.message }));
      return { sent: 0, error: e.message };
    }
  }

  async function http(method, caller, b, now) {
    if (method === "GET") return { http: 200, vapidPublicKey: (await vapid()).publicKey };
    if (b.action === "subscribe") return subscribe(caller.userId, b, now);
    if (b.action === "unsubscribe") return unsubscribe(caller.userId, b);
    return { http: 400, error: "unknown_action", actions: ["subscribe", "unsubscribe"] };
  }

  return { http, subscribe, unsubscribe, sendToCustomer, vapid };
}
