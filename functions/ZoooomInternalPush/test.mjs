// node --test functions/ZoooomInternalPush/test.mjs   (pure: payload building, no AWS)
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeMessage, snsMessage, apnsPayload, fcmMessage, expoMessage, sizeCheck, apnsAttributes } from "./payload.mjs";
import { zonedToUtc, computeStats } from "./util.mjs";

const TITLE = "🚗 Oil change due — ¡Hola! 你好 “quotes” & <tags>";
const ids = { campaignId: "c_1", pushId: "p_1" };

test("unicode round-trips through the SNS envelope (iOS + Android)", () => {
  const { ok, message } = normalizeMessage({ title: TITLE, body: "Café crème 🍮 \"x\" \\ /n", url: "/dashboard/mygarage", categoryId: "carsido_view_later", actionUrls: { view: "/dashboard/mygarage", later: "/inbox", bogus: "/x" } });
  assert.equal(ok, true);
  const ios = JSON.parse(JSON.parse(snsMessage("ios", message, ids)).APNS);
  assert.equal(ios.aps.alert.title, TITLE);
  assert.equal(ios.aps.category, "carsido_view_later");
  assert.equal(ios.pushId, "p_1"); assert.equal(ios.body.campaignId, "c_1");
  assert.deepEqual(JSON.parse(ios.actions), [{ id: "view", url: "/dashboard/mygarage" }, { id: "later", url: "/inbox" }]);
  const gcm = JSON.parse(JSON.parse(snsMessage("android", message, ids)).GCM).fcmV1Message.message;
  assert.equal(gcm.notification.title, TITLE);
  assert.equal(gcm.data.categoryId, "carsido_view_later");
  assert.ok(Object.values(gcm.data).every((v) => typeof v === "string"));
  assert.equal(gcm.android.notification.channel_id, "default");
  assert.equal(gcm.android.notification.click_action, undefined);
});

test("default category is carsido_basic; unknown category rejected", () => {
  assert.equal(normalizeMessage({ title: "a" }).message.categoryId, "carsido_basic");
  assert.equal(apnsPayload(normalizeMessage({ title: "a" }).message, ids).aps.category, "carsido_basic");
  assert.equal(normalizeMessage({ title: "a", categoryId: "custom" }).ok, false);
});

test("silent push: no alert, content-available, background push type", () => {
  const m = normalizeMessage({ silent: true }).message;
  const p = apnsPayload(m, ids);
  assert.equal(p.aps.alert, undefined); assert.equal(p.aps["content-available"], 1);
  assert.equal(apnsAttributes(m)["AWS.SNS.MOBILE.APNS.PUSH_TYPE"].StringValue, "background");
  assert.equal(fcmMessage(m, ids).notification, undefined);
});

test("payload over 4KB is refused with byte counts", () => {
  const m = normalizeMessage({ title: "x", body: "🚗".repeat(1500) }).message;   // 6000 bytes of emoji
  const s = sizeCheck(m);
  assert.ok(s.bytes.ios > 4096);
  assert.ok(s.errors.some((e) => /iOS payload is \d+ bytes/.test(e)));
});

test("broken surrogate rejected", () => {
  assert.equal(normalizeMessage({ title: "bad \uD83D" }).ok, false);
});

test("image: iOS mutable-content, Android notification.image, Expo richContent", () => {
  const m = normalizeMessage({ title: "a", imageUrl: "https://example.com/a.jpg" }).message;
  assert.equal(apnsPayload(m, ids).aps["mutable-content"], 1);
  assert.equal(fcmMessage(m, ids).notification.image, "https://example.com/a.jpg");
  assert.equal(expoMessage(m, ids, "t").richContent.image, "https://example.com/a.jpg");
});

test("zonedToUtc handles DST zones", () => {
  assert.equal(new Date(zonedToUtc("2026-12-26T09:00", "America/Los_Angeles")).toISOString(), "2026-12-26T17:00:00.000Z");
  assert.equal(new Date(zonedToUtc("2026-07-01T09:00", "America/New_York")).toISOString(), "2026-07-01T13:00:00.000Z");
  assert.equal(zonedToUtc("2026-07-01T09:00", "Not/AZone"), null);
});

test("stats: opens unique vs total, actions, test sends excluded", () => {
  const rows = [
    { pushId: "a", kind: "send", userId: "u1", platform: "ios", status: "sent" },
    { pushId: "b", kind: "send", userId: "u1", platform: "android", status: "sent" },
    { pushId: "c", kind: "send", userId: "u2", platform: "ios", status: "failed" },
    { pushId: "t", kind: "send", userId: "u9", platform: "ios", status: "sent", test: true },
    { pushId: "a", kind: "opened", userId: "u1", platform: "ios", at: "2026-12-25T10:05:00Z" },
    { pushId: "b", kind: "opened", userId: "u1", platform: "android", at: "2026-12-25T11:05:00Z" },
    { pushId: "a", kind: "action#view", action: "view", userId: "u1", platform: "ios" },
    { pushId: "a", kind: "delivery", status: "delivered", platform: "ios" },
    { pushId: "t", kind: "opened", userId: "u9", platform: "ios", test: true },
  ];
  const s = computeStats(rows, { counts: { targetedUsers: 2 } });
  assert.equal(s.total.sent, 2); assert.equal(s.total.failed, 1);
  assert.equal(s.total.opened, 2); assert.equal(s.total.openedUnique, 1);
  assert.equal(s.total.openRate, 1); assert.equal(s.total.actions.view, 1);
  assert.equal(s.ios.delivered, 1); assert.equal(s.testSends, 1);
  assert.equal(s.opensByHour.length, 2);
});
