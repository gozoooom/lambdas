import test from "node:test";
import assert from "node:assert/strict";
import { guessCounty, setGeocoder, countyKey, nearestCounty } from "./geoCounty.mjs";

test("countyKey strips suffixes", () => {
  assert.equal(countyKey("Santa Clara County"), "santaclara");
  assert.equal(countyKey("Orleans Parish"), "orleans");
});
test("zip wins without geocoding", async () => {
  setGeocoder(async () => { throw new Error("should not be called"); });
  const r = await guessCounty({ zip: "95014", state: "CA" });
  assert.equal(r.county?.fips, "06085");
  assert.equal(r.source, "zip");
});
test("city/state by subregion name", async () => {
  setGeocoder(async () => ({ lat: 37.33, lng: -121.89, subRegion: "Santa Clara" }));
  const r = await guessCounty({ city: "San Jose", state: "ca" });
  assert.equal(r.county?.fips, "06085");
});
test("falls back to nearest zip when name unknown", async () => {
  setGeocoder(async () => ({ lat: 37.33, lng: -121.89, subRegion: null }));
  const r = await guessCounty({ city: "San Jose", state: "CA" });
  assert.equal(r.county?.fips, "06085");
  assert.equal(r.source, "nearest");
});
test("no match → null, never throws", async () => {
  setGeocoder(async () => { throw new Error("boom"); });
  const r = await guessCounty({ city: "Nowhere", state: "CA" });
  assert.equal(r.county, null);
  assert.equal(nearestCounty("CA", 0, 0), null);
});
