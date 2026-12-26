// node --test functions/CarsidoMapsRoute/test.mjs   (no deps; excluded from the deploy zip)
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInput, buildRequest, toContract, describeStep, thin, makeLimiter, InputError } from "./route.mjs";

const SF = [-122.4194, 37.7749], OAK = [-122.2712, 37.8044];

test("valid input", () => {
  const i = parseInput({ origin: SF, destination: OAK });
  assert.deepEqual(i.origin, SF);
  assert.equal(i.departNow, true);
  const r = buildRequest(i);
  assert.equal(r.TravelMode, "Car");
  assert.equal(r.LegGeometryFormat, "Simple");
  assert.equal(r.DepartNow, true);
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

test("describeStep", () => {
  assert.equal(describeStep({ Type: "Turn", TurnStepDetails: { SteeringDirection: "Left", TurnIntensity: "Typical" }, NextRoad: { RoadName: [{ Value: "Main St", Language: "en" }] } }), "Turn left onto Main St");
  assert.equal(describeStep({ Type: "Arrive" }), "Arrive at your destination");
  assert.equal(describeStep({ Type: "RoundaboutExit", RoundaboutExitStepDetails: { RelativeExit: 2 } }), "At the roundabout, take the 2nd exit");
  assert.equal(describeStep({ Type: "Depart", CurrentRoad: { RouteNumber: [{ Value: "US-101" }] } }), "Head out on US-101");
});

test("toContract", () => {
  const out = toContract({ Routes: [{ Summary: { Distance: 1200, Duration: 300 }, Legs: [{ Geometry: { LineString: [SF, SF, OAK] }, VehicleLegDetails: { TravelSteps: [{ Type: "Depart", Distance: 1000, Duration: 200 }, { Type: "Arrive", Distance: 0, Duration: 0, Instruction: "Arrive" }] } }] }] });
  assert.deepEqual(out.coordinates, [SF, OAK]);
  assert.equal(out.distanceMeters, 1200);
  assert.equal(out.steps[1].instruction, "Arrive");
  assert.equal(out.steps[0].instruction, "Start driving");
  assert.equal(toContract({ Routes: [] }), null);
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
