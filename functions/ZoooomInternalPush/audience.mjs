/**
 * Audience resolution for ZoooomInternalPush.
 *
 * Every filter is AND-ed. "Matching users" = people who pass every filter; "reachable
 * devices" = the push registrations those people have on the chosen platform(s). Only
 * reachable devices can receive anything.
 *
 * ── WHERE EACH FILTER READS FROM (dev table names; env suffix comes from config) ──
 *  CONSUMER app (Carsido consumer, native APNs/FCM through SNS)
 *    people ............ ZoooomUser_<env>            IdUser (= Cognito sub), email, firstName, lastName, phone, createdAt
 *    devices ........... MobileNotificationToken_<env> userId (= IdUser), token, platform 'ios'|'android', endpointArn, createdAt
 *    userIds ........... ZoooomUser.IdUser (multi-select from the user search)
 *    signup date ....... ZoooomUser.createdAt (ISO string; 5 of 29 dev rows have none and never match a date filter)
 *    has a car ......... ZoooomVehicle_<env> row with this userId, archived != true and no ownerDetachedAt
 *    US state .......... ZoooomVehicle.state of one of those garage cars (registration state). The user
 *                        record has NO address/state field, so this is "has a car registered in <state>";
 *                        users with no car never match a state filter.
 *    active listing .... ZoooomVehicleListing_<env> row with this userId, listingStatus in (listed, pending_sale),
 *                        archived != true
 *    identity verified . KycSession_<env> pk "zoooom#<userId>": sk "KYC#STATUS" with verified=true (what
 *                        kycUserStatus reads) OR any "vfy#…" row with status VERIFIED
 *    push enabled ...... has >= 1 token row on the chosen platform(s)
 *  MECHANIC app (Expo push)
 *    people + devices .. CarsidoMechanicProfile_<env> mechanicUserId, contactName, contactEmail, devices{<ExpoToken>:{platform,name,at}}
 *    signup date ....... CarsidoMechanicProfile.joinedAt
 *    US state .......... CarsidoMechanicProfile.serviceState (where they work)
 *    identity verified . CarsidoMechanicProfile.kyc.status == VERIFIED
 *    has a car / active listing: not applicable to mechanics; ignored (reported in `ignoredFilters`).
 *
 * Tables are small today (dev: 29 users, 16 vehicles, 70 listings, 257 KYC rows), so each is
 * scanned to completion with a projection; the scan loop is bounded by SCAN_CAP and a hit
 * sets `truncated` so a partial audience can never pass for the whole one.
 */
import { ScanCommand } from "@aws-sdk/lib-dynamodb";

const SCAN_CAP = Number(process.env.SCAN_CAP || "50000");
const lc = (v) => String(v ?? "").toLowerCase().trim();
const proper = (x) => String(x || "").toLowerCase().replace(/\b\w/g, (l) => l.toUpperCase());

async function scanAll(ddb, params) {
  const out = []; let key, n = 0, truncated = false;
  do {
    const r = await ddb.send(new ScanCommand({ ...params, ExclusiveStartKey: key }));
    out.push(...(r.Items || [])); n += r.ScannedCount || 0; key = r.LastEvaluatedKey;
    if (n >= SCAN_CAP && key) { truncated = true; break; }
  } while (key);
  return { items: out, truncated };
}

export function normalizeFilters(f = {}) {
  const app = f.app === "mechanic" ? "mechanic" : "consumer";
  const platform = ["ios", "android"].includes(f.platform) ? f.platform : "both";
  const arr = (v) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
  return {
    app, platform,
    userIds: arr(f.userIds).slice(0, 2000),
    states: arr(f.states).map((x) => x.toUpperCase()).filter((x) => /^[A-Z]{2}$/.test(x)),
    signupFrom: f.signupFrom || null,
    signupTo: f.signupTo || null,
    hasCar: f.hasCar === true ? true : f.hasCar === false ? false : null,
    hasActiveListing: f.hasActiveListing === true ? true : f.hasActiveListing === false ? false : null,
    kycVerified: f.kycVerified === true ? true : f.kycVerified === false ? false : null,
    pushEnabled: f.pushEnabled === false ? false : true,   // default: only people who can receive
  };
}

const inDate = (iso, from, to) => {
  if (!from && !to) return true;
  if (!iso) return false;
  const t = Date.parse(iso); if (Number.isNaN(t)) return false;
  if (from && t < Date.parse(from)) return false;
  // a date-only "to" means the whole day
  if (to) { const end = /^\d{4}-\d{2}-\d{2}$/.test(to) ? Date.parse(to) + 86400000 : Date.parse(to); if (t >= end) return false; }
  return true;
};
const tri = (want, has) => want == null || want === has;

/** Consumer people + devices. Returns {people:[{userId,label,email,name,devices:[...]}], ...}. */
async function consumerAudience(ddb, T, f) {
  const needCars = f.hasCar != null || f.states.length > 0;
  const [users, tokens, cars, listings, kyc] = await Promise.all([
    scanAll(ddb, { TableName: T.user, ProjectionExpression: "IdUser, email, firstName, lastName, phone, createdAt" }),
    scanAll(ddb, { TableName: T.token, ProjectionExpression: "userId, #t, platform, endpointArn, createdAt", ExpressionAttributeNames: { "#t": "token" } }),
    needCars ? scanAll(ddb, { TableName: T.vehicle, ProjectionExpression: "userId, #s, archived, ownerDetachedAt", ExpressionAttributeNames: { "#s": "state" } }) : { items: [] },
    f.hasActiveListing != null ? scanAll(ddb, { TableName: T.listing, ProjectionExpression: "userId, listingStatus, archived" }) : { items: [] },
    f.kycVerified != null ? scanAll(ddb, { TableName: T.kyc, ProjectionExpression: "pk, sk, verified, #st", ExpressionAttributeNames: { "#st": "status" } }) : { items: [] },
  ]);

  const devicesBy = new Map();
  for (const t of tokens.items) {
    if (!t.userId || !t.endpointArn) continue;
    if (!devicesBy.has(t.userId)) devicesBy.set(t.userId, []);
    devicesBy.get(t.userId).push({ platform: t.platform === "ios" ? "ios" : "android", endpointArn: t.endpointArn, token: t.token, createdAt: t.createdAt || null });
  }
  const carStates = new Map();
  for (const c of cars.items) {
    if (!c.userId || c.archived === true || c.ownerDetachedAt) continue;
    if (!carStates.has(c.userId)) carStates.set(c.userId, new Set());
    const st = String(c.state || "").toUpperCase();
    if (/^[A-Z]{2}$/.test(st)) carStates.get(c.userId).add(st);
  }
  const listers = new Set(listings.items.filter((l) => l.userId && l.archived !== true && ["listed", "pending_sale"].includes(l.listingStatus)).map((l) => l.userId));
  const verified = new Set();
  for (const r of kyc.items) {
    const pk = String(r.pk || ""); if (!pk.startsWith("zoooom#")) continue;
    if ((r.sk === "KYC#STATUS" && r.verified === true) || (String(r.sk || "").startsWith("vfy#") && r.status === "VERIFIED")) verified.add(pk.slice(7));
  }

  const only = f.userIds.length ? new Set(f.userIds) : null;
  const people = [];
  for (const u of users.items) {
    const id = u.IdUser; if (!id) continue;
    if (only && !only.has(id)) continue;
    if (!inDate(u.createdAt, f.signupFrom, f.signupTo)) continue;
    if (!tri(f.hasCar, carStates.has(id))) continue;
    if (f.states.length && !f.states.some((s) => carStates.get(id)?.has(s))) continue;
    if (!tri(f.hasActiveListing, listers.has(id))) continue;
    if (!tri(f.kycVerified, verified.has(id))) continue;
    const name = `${proper(u.firstName)} ${proper(u.lastName)}`.trim() || null;
    people.push({ userId: id, email: u.email || null, name, phone: u.phone || null, createdAt: u.createdAt || null, label: name ? `${name} <${u.email || ""}>` : u.email || id, devices: devicesBy.get(id) || [] });
  }
  return { people, truncated: !!(users.truncated || tokens.truncated || cars.truncated || listings.truncated || kyc.truncated), ignoredFilters: [] };
}

async function mechanicAudience(ddb, T, f) {
  const r = await scanAll(ddb, { TableName: T.mechProfile, ProjectionExpression: "mechanicUserId, contactName, contactEmail, joinedAt, serviceState, kyc, devices" });
  const only = f.userIds.length ? new Set(f.userIds) : null;
  const people = [];
  for (const p of r.items) {
    const id = p.mechanicUserId; if (!id) continue;
    if (only && !only.has(id)) continue;
    if (!inDate(p.joinedAt, f.signupFrom, f.signupTo)) continue;
    if (f.states.length && !f.states.includes(String(p.serviceState || "").toUpperCase())) continue;
    if (!tri(f.kycVerified, p.kyc?.status === "VERIFIED")) continue;
    const kn = p.kyc?.name; const kycName = kn ? `${proper(kn.first)} ${proper(kn.last)}`.trim() : "";
    const name = p.contactName || kycName || null;
    const devices = Object.entries(p.devices || {}).map(([token, d]) => ({ platform: lc(d?.platform) === "ios" ? "ios" : "android", token, expo: true, createdAt: d?.at || null }));
    people.push({ userId: id, email: p.contactEmail || null, name, createdAt: p.joinedAt || null, label: name ? `${name} <${p.contactEmail || ""}>` : p.contactEmail || id, devices });
  }
  const ignoredFilters = [f.hasCar != null && "hasCar", f.hasActiveListing != null && "hasActiveListing"].filter(Boolean);
  return { people, truncated: r.truncated, ignoredFilters };
}

/**
 * Resolve an audience. Returns the people (each with their reachable devices on the chosen
 * platform) plus counts. `pushEnabled` (default true) drops people with no reachable device.
 */
export async function resolveAudience(ddb, T, rawFilters) {
  const f = normalizeFilters(rawFilters);
  const base = f.app === "mechanic" ? await mechanicAudience(ddb, T, f) : await consumerAudience(ddb, T, f);
  const want = (d) => f.platform === "both" || d.platform === f.platform;
  let people = base.people.map((p) => ({ ...p, devices: p.devices.filter(want) }));
  if (f.pushEnabled) people = people.filter((p) => p.devices.length > 0);
  const devices = people.flatMap((p) => p.devices);
  return {
    filters: f,
    people,
    counts: {
      users: people.length,
      devices: devices.length,
      ios: devices.filter((d) => d.platform === "ios").length,
      android: devices.filter((d) => d.platform === "android").length,
      usersWithoutDevice: base.people.filter((p) => !p.devices.some(want)).length,
    },
    truncated: base.truncated,
    ignoredFilters: base.ignoredFilters,
  };
}

/** Staff user search (name / email / phone, order-independent tokens; same approach as ZoooomInternalCustomerSearch). */
export async function searchPeople(ddb, T, { app, q, limit = 25 }) {
  const tokens = lc(q).split(/\s+/).filter(Boolean);
  if (!tokens.length || lc(q).length < 2) return [];
  const all = await resolveAudience(ddb, T, { app, pushEnabled: false });
  return all.people
    .filter((p) => { const h = `${lc(p.name)} ${lc(p.email)} ${lc(p.phone)} ${lc(p.userId)}`; return tokens.every((t) => h.includes(t)); })
    .slice(0, Math.min(100, limit))
    .map((p) => ({ userId: p.userId, name: p.name, email: p.email, createdAt: p.createdAt, devices: p.devices.length, ios: p.devices.filter((d) => d.platform === "ios").length, android: p.devices.filter((d) => d.platform === "android").length }));
}
