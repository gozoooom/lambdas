// County for a shop's city/state (or ZIP), so the jobs side doesn't ask again for what onboarding
// already collected. Our own tables only, no maps vendor:
//   ZIP        → zipCounty.json
//   city/state → placeCounty.json, built from the Census Bureau's 2020 place-by-county list
//                (national_place_by_county2020.txt). A city in several counties maps to the one
//                with the most ZIP codes; the mechanic still confirms it.
import { readFileSync } from "node:fs";
import { lookupZip } from "./coverage.mjs";
import { county as countyRow } from "./pricing.mjs";

let PLACES = null;
function placeData() {
  if (!PLACES) PLACES = JSON.parse(readFileSync(new URL("./placeCounty.json", import.meta.url), "utf8"));
  return PLACES;
}

/** Same normalizing the table was built with: "St. Louis city" → "stlouis". */
export function placeKey(name) {
  let n = String(name || "").replace(/\s*\(.*?\)/g, "");
  n = n.replace(/\s+(city and borough|city|town|village|borough|CDP|municipality|plantation|township)$/i, "").trim();
  n = n.toLowerCase().replace(/^saint /, "st ").replace(/^st\. /, "st ").replace(/^sainte /, "ste ")
    .replace(/ saint /g, " st ").replace(/ st\. /g, " st ");
  return n.replace(/[^a-z]/g, "");
}

/** → { state, county: {fips, name} | null, source: "zip" | "place" | null } */
export function guessCounty({ city, state, zip }, places = placeData()) {
  const st = String(state || "").trim().toUpperCase();
  const fromZip = lookupZip(String(zip || "").trim().slice(0, 5));
  if (fromZip && (!st || fromZip.state === st)) {
    const c = countyRow(fromZip.county);
    if (c) return { state: fromZip.state, county: { fips: c.fips, name: c.name }, source: "zip" };
  }
  const key = placeKey(city);
  if (!key || !/^[A-Z]{2}$/.test(st)) return { state: st || null, county: null, source: null };
  const fips = places[`${st}|${key}`];
  const c = fips ? countyRow(fips) : null;
  return c ? { state: st, county: { fips: c.fips, name: c.name }, source: "place" } : { state: st, county: null, source: null };
}
