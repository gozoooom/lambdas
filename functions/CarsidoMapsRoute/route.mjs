// Pure logic for CarsidoMapsRoute: input checks, the CalculateRoutes request, and
// turning the response into the app contract. No AWS calls here (see index.mjs).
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

/** CalculateRoutes input (geo-routes v2). */
export function buildRequest({ origin, destination, departNow }) {
  return {
    Origin: origin,
    Destination: destination,
    TravelMode: "Car",
    LegGeometryFormat: "Simple",
    TravelStepType: "Default", // TurnByTurn refuses TravelStepInstructions; Default gives HERE's own sentences
    LegAdditionalFeatures: ["Summary", "TravelStepInstructions"],
    Languages: ["en-US"],
    InstructionsMeasurementSystem: "Imperial",
    MaxAlternatives: 0,
    ...(departNow ? { DepartNow: true } : {}),
  };
}

/* ── Response → contract ─────────────────────────────────────────────────── */

const roadName = (road) => {
  if (!road) return "";
  const names = Array.isArray(road.RoadName) ? road.RoadName : [];
  const en = names.find((n) => /^en/i.test(n?.Language || "")) || names[0];
  if (en?.Value) return en.Value;
  const nums = Array.isArray(road.RouteNumber) ? road.RouteNumber : [];
  return nums[0]?.Value || "";
};

const dir = (d) => (d === "Left" ? "left" : d === "Right" ? "right" : "");
const intensity = (t) => (t === "Sharp" ? "sharp " : t === "Slight" ? "slight " : "");
const ordinal = (n) => {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

/** A readable sentence from the step type + roads, used when HERE gives no Instruction. */
export function describeStep(step, isLast = false) {
  const t = step?.Type || "";
  const onto = roadName(step?.NextRoad);
  const on = roadName(step?.CurrentRoad);
  const ontoTxt = onto ? ` onto ${onto}` : "";
  const exitNo = Array.isArray(step?.ExitNumber) && step.ExitNumber[0]?.Value ? ` ${step.ExitNumber[0].Value}` : "";
  switch (t) {
    case "Depart": return on || onto ? `Head out on ${on || onto}` : "Start driving";
    case "Arrive": return "Arrive at your destination";
    case "Turn": {
      const d = step.TurnStepDetails || {};
      const side = dir(d.SteeringDirection);
      return side ? `Turn ${intensity(d.TurnIntensity)}${side}${ontoTxt}` : `Continue${ontoTxt}`;
    }
    case "UTurn": return `Make a U-turn${ontoTxt}`;
    case "Keep": {
      const side = dir(step.KeepStepDetails?.SteeringDirection);
      return `Keep ${side || "straight"}${ontoTxt}`;
    }
    case "Ramp": {
      const side = dir(step.RampStepDetails?.SteeringDirection);
      return `Take the ramp${side ? ` on the ${side}` : ""}${ontoTxt}`;
    }
    case "EnterHighway": return `Merge${ontoTxt || " onto the highway"}`;
    case "ExitHighway":
    case "Exit": return `Take exit${exitNo}${ontoTxt}`;
    case "ContinueHighway": return `Continue${onto ? ` on ${onto}` : " on the highway"}`;
    case "RoundaboutEnter": return "Enter the roundabout";
    case "RoundaboutExit": {
      const n = step.RoundaboutExitStepDetails?.RelativeExit;
      return n ? `At the roundabout, take the ${ordinal(n)} exit${ontoTxt}` : `Exit the roundabout${ontoTxt}`;
    }
    case "RoundaboutPass": return "Go straight through the roundabout";
    case "Continue": return `Continue${onto ? ` on ${onto}` : on ? ` on ${on}` : ""}`;
    default: return isLast ? "Arrive at your destination" : `Continue${ontoTxt}`;
  }
}

/** Keep the line within MAX_POINTS (always keeps first + last). */
export function thin(coords, max = MAX_POINTS) {
  if (coords.length <= max) return coords;
  const step = (coords.length - 1) / (max - 1);
  const out = [];
  for (let i = 0; i < max; i++) out.push(coords[Math.round(i * step)]);
  return out;
}

export function toContract(resp) {
  const route = resp?.Routes?.[0];
  if (!route || !Array.isArray(route.Legs) || route.Legs.length === 0) return null;
  const coordinates = [];
  const steps = [];
  let dist = 0, dur = 0;
  for (const leg of route.Legs) {
    const line = leg?.Geometry?.LineString || [];
    for (const p of line) {
      if (!Array.isArray(p) || p.length < 2) continue;
      const q = [round6(p[0]), round6(p[1])];
      const last = coordinates[coordinates.length - 1];
      if (!last || last[0] !== q[0] || last[1] !== q[1]) coordinates.push(q);
    }
    const d = leg.VehicleLegDetails || leg.FerryLegDetails || leg.PedestrianLegDetails || {};
    const ts = Array.isArray(d.TravelSteps) ? d.TravelSteps : [];
    ts.forEach((s, i) => {
      const instruction = (typeof s.Instruction === "string" && s.Instruction.trim()) || describeStep(s, i === ts.length - 1);
      steps.push({ instruction, distanceMeters: Math.round(s.Distance || 0), durationSeconds: Math.round(s.Duration || 0) });
    });
    const ov = d.Summary?.Overview;
    if (ov) { dist += ov.Distance || 0; dur += ov.Duration || 0; }
  }
  if (route.Summary && (route.Summary.Distance || route.Summary.Duration)) {
    dist = route.Summary.Distance || dist;
    dur = route.Summary.Duration || dur;
  }
  if (!dist && !dur) {
    dist = steps.reduce((a, s) => a + s.distanceMeters, 0);
    dur = steps.reduce((a, s) => a + s.durationSeconds, 0);
  }
  if (coordinates.length < 2) return null;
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
