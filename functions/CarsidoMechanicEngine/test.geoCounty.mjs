import test from "node:test";
import assert from "node:assert/strict";
import { guessCounty, placeKey } from "./geoCounty.mjs";

test("placeKey", () => {
  assert.equal(placeKey("St. Louis"), "stlouis");
  assert.equal(placeKey("Saint Louis"), "stlouis");
  assert.equal(placeKey("San Jose city"), "sanjose");
});
test("zip wins", () => {
  const r = guessCounty({ zip: "95014", state: "CA" });
  assert.equal(r.county?.fips, "06085");
  assert.equal(r.source, "zip");
});
test("city/state from the Census table", () => {
  assert.equal(guessCounty({ city: "San Jose", state: "ca" }).county?.fips, "06085");
  assert.equal(guessCounty({ city: "Houston", state: "TX" }).county?.fips, "48201");
  assert.equal(guessCounty({ city: "New Orleans", state: "LA" }).county?.fips, "22071");
  assert.equal(guessCounty({ city: "saint louis", state: "MO" }).county?.fips, "29510");
});
test("unknown → null", () => {
  assert.equal(guessCounty({ city: "Nowhereville", state: "CA" }).county, null);
  assert.equal(guessCounty({ city: "San Jose", state: "" }).county, null);
});
