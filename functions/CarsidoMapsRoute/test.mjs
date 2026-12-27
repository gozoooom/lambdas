// node --test functions/CarsidoMapsRoute/test.mjs   (no deps; excluded from the deploy zip)
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInput, buildRequest, toContract, describeStep, thin, makeLimiter, InputError, decodePolyline, parseDuration, FIELD_MASK, GOOGLE_ROUTES_URL } from "./route.mjs";
import { handle } from "./index.mjs";

const SF = [-122.4194, 37.7749], OAK = [-122.2712, 37.8044];
const GOOGLE_EXAMPLE = "_p~iF~ps|U_ulLnnqC_mqNvxq`@"; // developers.google.com polyline example

test("valid input -> computeRoutes body", () => {
  const i = parseInput({ origin: SF, destination: OAK });
  assert.deepEqual(i.origin, SF);
  assert.equal(i.departNow, true);
  const r = buildRequest(i);
  assert.equal(r.travelMode, "DRIVE");
  assert.equal(r.routingPreference, "TRAFFIC_AWARE");
  assert.equal(r.polylineEncoding, "ENCODED_POLYLINE");
  assert.equal(r.computeAlternativeRoutes, false);
  assert.deepEqual(r.origin, { location: { latLng: { latitude: SF[1], longitude: SF[0] } } });
  assert.deepEqual(r.destination, { location: { latLng: { latitude: OAK[1], longitude: OAK[0] } } });
  assert.equal(buildRequest(parseInput({ origin: SF, destination: OAK, departNow: false })).routingPreference, "TRAFFIC_UNAWARE");
});

test("field mask asks only for contract fields", () => {
  assert.deepEqual(FIELD_MASK.split(","), [
    "routes.distanceMeters", "routes.duration", "routes.polyline.encodedPolyline",
    "routes.legs.steps.distanceMeters", "routes.legs.steps.staticDuration", "routes.legs.steps.navigationInstruction",
  ]);
});

test("rejects bad points", () => {
  for (const b of [null, [], {}, { origin: SF }, { origin: [NaN, 1], destination: OAK }, { origin: ["x", 1], destination: OAK }, { origin: [1, 2, 3], destination: OAK }]) {
    assert.throws(() => parseInput(b), InputError);
  }
});

test("rejects swapped lat/lng and non-US", () => {
  assert.throws(() => parseInput({ origin: [37.7749, -122.4194], destination: OAK }), (e) => e.status === 422 || e.status === 400);
  assert.throws(() => parseInput({ origin: [2.35, 48.85], destination: OAK }), (e) => e.code === "outside_service_area");
});

test("caps distance", () => {
  assert.throws(() => parseInput({ origin: SF, destination: [-118.2437, 34.0522] }), (e) => e.code === "too_far"); // SF-LA ~560 km
  parseInput({ origin: SF, destination: [-121.4944, 38.5816] }); // SF-Sacramento ~120 km
});

test("decodePolyline (Google example) -> [lng,lat]", () => {
  assert.deepEqual(decodePolyline(GOOGLE_EXAMPLE), [[-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252]]);
  assert.deepEqual(decodePolyline(""), []);
  assert.throws(() => decodePolyline("_p~iF~ps|U_"));
});

test("parseDuration", () => {
  assert.equal(parseDuration("165s"), 165);
  assert.equal(parseDuration("12.5s"), 12.5);
  assert.equal(parseDuration(undefined), 0);
});

test("describeStep", () => {
  assert.equal(describeStep({ navigationInstruction: { maneuver: "TURN_LEFT", instructions: "Turn left onto Main St" } }), "Turn left onto Main St");
  assert.equal(describeStep({ navigationInstruction: { maneuver: "TURN_RIGHT" } }), "Turn right");
  assert.equal(describeStep({}, true), "Arrive at your destination");
  assert.equal(describeStep({}), "Continue");
});

const googleResp = () => ({
  routes: [{
    distanceMeters: 1200, duration: "300s",
    polyline: { encodedPolyline: GOOGLE_EXAMPLE },
    legs: [{ steps: [
      { distanceMeters: 1000, staticDuration: "200s", navigationInstruction: { maneuver: "DEPART", instructions: "Head north on Market St" } },
      { distanceMeters: 200, staticDuration: "100s", navigationInstruction: { maneuver: "TURN_RIGHT" } },
    ] }],
  }],
});

test("toContract: shape unchanged", () => {
  const out = toContract(googleResp());
  assert.deepEqual(Object.keys(out).sort(), ["coordinates", "distanceMeters", "durationSeconds", "steps"]);
  assert.deepEqual(out.coordinates, [[-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252]]);
  assert.equal(out.distanceMeters, 1200);
  assert.equal(out.durationSeconds, 300);
  assert.deepEqual(out.steps, [
    { instruction: "Head north on Market St", distanceMeters: 1000, durationSeconds: 200 },
    { instruction: "Turn right", distanceMeters: 200, durationSeconds: 100 },
  ]);
  for (const s of out.steps) assert.deepEqual(Object.keys(s).sort(), ["distanceMeters", "durationSeconds", "instruction"]);
  assert.equal(toContract({}), null);
  assert.equal(toContract({ routes: [] }), null);
  assert.equal(toContract({ routes: [{ polyline: { encodedPolyline: "_p~iF~ps|U" } }] }), null); // 1 point
});

test("thin keeps ends", () => {
  const c = Array.from({ length: 10001 }, (_, i) => [i, 0]);
  const t = thin(c, 100);
  assert.equal(t.length, 100);
  assert.deepEqual(t[0], [0, 0]);
  assert.deepEqual(t[99], [10000, 0]);
});

test("limiter", () => {
  let now = 0;
  const l = makeLimiter({ perMinute: 2, now: () => now });
  assert.ok(l("a")); assert.ok(l("a")); assert.ok(!l("a")); assert.ok(l("b"));
  now = 61_000; assert.ok(l("a"));
});

/* ── handle() with stubbed fetch + key ── */
let n = 0;
const ev = (body) => ({ httpMethod: "POST", body: JSON.stringify(body), requestContext: { authorizer: { claims: { sub: `t${n++}` } } } });
const okBody = { origin: SF, destination: OAK, departNow: true };
const res = (status, json) => ({ ok: status >= 200 && status < 300, status, json: async () => json });

test("handle: sends key + field mask + body to Google, returns contract", async () => {
  const calls = [];
  const r = await handle(ev(okBody), { getKey: async () => "TESTKEY", fetch: async (url, init) => { calls.push({ url, init }); return res(200, googleResp()); } });
  assert.equal(r.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GOOGLE_ROUTES_URL);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["X-Goog-Api-Key"], "TESTKEY");
  assert.equal(calls[0].init.headers["X-Goog-FieldMask"], FIELD_MASK);
  assert.deepEqual(JSON.parse(calls[0].init.body), buildRequest(parseInput(okBody)));
  assert.ok(calls[0].init.signal);
  assert.deepEqual(Object.keys(JSON.parse(r.body)).sort(), ["coordinates", "distanceMeters", "durationSeconds", "steps"]);
});

test("handle: missing key -> 502 route_unavailable, no Google call", async () => {
  let called = false;
  const r = await handle(ev(okBody), { getKey: async () => "", fetch: async () => { called = true; } });
  assert.equal(r.statusCode, 502);
  assert.equal(JSON.parse(r.body).error, "route_unavailable");
  assert.equal(called, false);
});

test("handle: Google errors -> unavailable (429 -> rate_limited)", async () => {
  for (const st of [400, 403, 500, 503]) {
    const r = await handle(ev(okBody), { getKey: async () => "K", fetch: async () => res(st, { error: { status: "X" } }) });
    assert.equal(r.statusCode, 502, `http ${st}`);
    assert.equal(JSON.parse(r.body).error, "route_unavailable");
  }
  const t = await handle(ev(okBody), { getKey: async () => "K", fetch: async () => { throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); } });
  assert.equal(t.statusCode, 502);
  const rl = await handle(ev(okBody), { getKey: async () => "K", fetch: async () => res(429, {}) });
  assert.equal(rl.statusCode, 429);
  assert.equal(JSON.parse(rl.body).error, "rate_limited");
});

test("handle: empty Google result -> 422 no_route; bad input -> 4xx", async () => {
  const r = await handle(ev(okBody), { getKey: async () => "K", fetch: async () => res(200, {}) });
  assert.equal(r.statusCode, 422);
  assert.equal(JSON.parse(r.body).error, "no_route");
  const far = await handle(ev({ origin: SF, destination: [-118.2437, 34.0522] }), { getKey: async () => "K", fetch: async () => { throw new Error("should not call"); } });
  assert.equal(JSON.parse(far.body).error, "too_far");
});
