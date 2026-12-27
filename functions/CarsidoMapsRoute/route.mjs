// Pure logic for CarsidoMapsRoute: input checks, the Google Routes API computeRoutes
// request, polyline decoding, and turning the response into the app contract.
// No network calls here (see index.mjs).
//
// CONTRACT (shared by the consumer app and the mechanic app — keep it stable):
//   in : { origin:[lng,lat], destination:[lng,lat], departNow?: true }
//   out: { distanceMeters, durationSeconds, coordinates:[[lng,lat],...],
//          steps:[{ instruction, distanceMeters, durationSeconds }] }
//   err: { error: "<code>", message } with 400 / 422 / 429 / 502

export const MAX_STRAIGHT_LINE_KM = 500;
export const MAX_POINTS = 4000;

// US + territories the app serves, as boxes (lng/lat). Anything outside is refused:
// it is either a bad value (lat/lng swapped, 0,0) or a place we have no service.
const US_BOXES = [
  { name: "contiguous", minLng: -125.5, maxLng: -66.0, minLat: 24.0, maxLat: 49.6 },
  { name: "alaska", minLng: -180.0, maxLng: -129.0, minLat: 51.0, maxLat: 71.6 },
  { name: "hawaii", minLng: -161.0, maxLng: -154.0, minLat: 18.5, maxLat: 22.5 },
  { name: "puerto-rico", minLng: -68.0, maxLng: -64.5, minLat: 17.5, maxLat: 18.7 },
];

export class InputError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

function point(v, label) {
  if (!Array.isArray(v) || v.length !== 2) throw new InputError("bad_point", `${label} must be [lng, lat]`);
  const lng = typeof v[0] === "string" ? Number(v[0]) : v[0];
  const lat = typeof v[1] === "string" ? Number(v[1]) : v[1];
  if (typeof lng !== "number" || typeof lat !== "number" || !Number.isFinite(lng) || !Number.isFinite(lat)) {
    throw new InputError("bad_point", `${label} must be two finite numbers [lng, lat]`);
  }
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) throw new InputError("bad_point", `${label} is not a valid coordinate`);
  if (!US_BOXES.some((b) => lng >= b.minLng && lng <= b.maxLng && lat >= b.minLat && lat <= b.maxLat)) {
    throw new InputError("outside_service_area", `${label} is outside the United States (check the order: [lng, lat])`, 422);
  }
  return [round6(lng), round6(lat)];
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

export function haversineKm([lng1, lat1], [lng2, lat2]) {
  const r = (d) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Parse + check the body. Throws InputError. */
export function parseInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("bad_body", "Body must be a JSON object");
  const origin = point(body.origin, "origin");
  const destination = point(body.destination, "destination");
  const km = haversineKm(origin, destination);
  if (km > MAX_STRAIGHT_LINE_KM) {
    throw new InputError("too_far", `Origin and destination are more than ${MAX_STRAIGHT_LINE_KM} km apart`, 422);
  }
  if (body.departNow !== undefined && typeof body.departNow !== "boolean") throw new InputError("bad_body", "departNow must be true or false");
  return { origin, destination, departNow: body.departNow !== false, straightLineKm: km };
}

/* ── Google Routes API (routes.googleapis.com/directions/v2:computeRoutes) ── */

export const GOOGLE_ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";

// Only what the contract needs. Asking for less keeps the response small; the field
// mask is required by the API (no mask = error).
export const FIELD_MASK = [
  "routes.distanceMeters",
  "routes.duration",
  "routes.polyline.encodedPolyline",
  "routes.legs.steps.distanceMeters",
  "routes.legs.steps.staticDuration",
  "routes.legs.steps.navigationInstruction",
].join(",");

const latLng = ([lng, lat]) => ({ location: { latLng: { latitude: lat, longitude: lng } } });

/** computeRoutes body. departNow (the default) = traffic-aware ETA for leaving now. */
export function buildRequest({ origin, destination, departNow }) {
  return {
    origin: latLng(origin),
    destination: latLng(destination),
    travelMode: "DRIVE",
    routingPreference: departNow ? "TRAFFIC_AWARE" : "TRAFFIC_UNAWARE",
    polylineQuality: "HIGH_QUALITY",
    polylineEncoding: "ENCODED_POLYLINE",
    computeAlternativeRoutes: false,
    languageCode: "en-US",
    units: "IMPERIAL",
  };
}

/** Google encoded polyline (precision 5) -> [[lng,lat],...]. */
export function decodePolyline(str) {
  const out = [];
  if (typeof str !== "string" || !str) return out;
  let i = 0, lat = 0, lng = 0;
  const next = () => {
    let result = 0, shift = 0, b;
    do {
      if (i >= str.length) throw new Error("truncated polyline");
      b = str.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lng += next();
    out.push([round6(lng / 1e5), round6(lat / 1e5)]);
  }
  return out;
}

/** "123s" / "12.5s" -> seconds. */
export const parseDuration = (d) => {
  const n = typeof d === "string" ? parseFloat(d) : typeof d === "number" ? d : NaN;
  return Number.isFinite(n) ? n : 0;
};

const MANEUVER = {
  TURN_LEFT: "Turn left", TURN_RIGHT: "Turn right",
  TURN_SLIGHT_LEFT: "Turn slight left", TURN_SLIGHT_RIGHT: "Turn slight right",
  TURN_SHARP_LEFT: "Turn sharp left", TURN_SHARP_RIGHT: "Turn sharp right",
  UTURN_LEFT: "Make a U-turn", UTURN_RIGHT: "Make a U-turn",
  STRAIGHT: "Continue straight", DEPART: "Start driving", NAME_CHANGE: "Continue",
  RAMP_LEFT: "Take the ramp on the left", RAMP_RIGHT: "Take the ramp on the right",
  MERGE: "Merge", FORK_LEFT: "Keep left", FORK_RIGHT: "Keep right",
  ROUNDABOUT_LEFT: "At the roundabout, continue", ROUNDABOUT_RIGHT: "At the roundabout, continue",
  FERRY: "Take the ferry", FERRY_TRAIN: "Take the train ferry",
};

/** A readable sentence for a step, used when Google gives no instruction text. */
export function describeStep(step, isLast = false) {
  const ni = step?.navigationInstruction || {};
  const text = typeof ni.instructions === "string" ? ni.instructions.trim() : "";
  if (text) return text;
  return MANEUVER[ni.maneuver] || (isLast ? "Arrive at your destination" : "Continue");
}

/** Keep the line within MAX_POINTS (always keeps first + last). */
export function thin(coords, max = MAX_POINTS) {
  if (coords.length <= max) return coords;
  const step = (coords.length - 1) / (max - 1);
  const out = [];
  for (let i = 0; i < max; i++) out.push(coords[Math.round(i * step)]);
  return out;
}

/** computeRoutes response -> contract, or null when there is no usable route. */
export function toContract(resp) {
  const route = resp?.routes?.[0];
  if (!route) return null;
  let line;
  try { line = decodePolyline(route.polyline?.encodedPolyline); } catch { return null; }
  const coordinates = [];
  for (const q of line) {
    const last = coordinates[coordinates.length - 1];
    if (!last || last[0] !== q[0] || last[1] !== q[1]) coordinates.push(q);
  }
  if (coordinates.length < 2) return null;
  const steps = [];
  const legs = Array.isArray(route.legs) ? route.legs : [];
  legs.forEach((leg, li) => {
    const ss = Array.isArray(leg?.steps) ? leg.steps : [];
    ss.forEach((s, i) => {
      steps.push({
        instruction: describeStep(s, li === legs.length - 1 && i === ss.length - 1),
        distanceMeters: Math.round(s?.distanceMeters || 0),
        durationSeconds: Math.round(parseDuration(s?.staticDuration)),
      });
    });
  });
  let dist = Number(route.distanceMeters) || 0;
  let dur = parseDuration(route.duration);
  if (!dist) dist = steps.reduce((a, s) => a + s.distanceMeters, 0);
  if (!dur) dur = steps.reduce((a, s) => a + s.durationSeconds, 0);
  return { distanceMeters: Math.round(dist), durationSeconds: Math.round(dur), coordinates: thin(coordinates), steps };
}

/* ── Per-caller rate limit (per warm container; reserved concurrency caps the rest) ── */

export function makeLimiter({ perMinute = 20, now = () => Date.now() } = {}) {
  const hits = new Map();
  return (key) => {
    const t = now();
    const arr = (hits.get(key) || []).filter((x) => t - x < 60_000);
    if (arr.length >= perMinute) { hits.set(key, arr); return false; }
    arr.push(t);
    hits.set(key, arr);
    if (hits.size > 5000) hits.delete(hits.keys().next().value);
    return true;
  };
}
