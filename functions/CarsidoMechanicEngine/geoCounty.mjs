// County for a shop's city/state (or ZIP), so the jobs side doesn't ask again for what onboarding
// already collected. ZIP → county is a table lookup (zipCounty.json). City/state → Amazon Location
// Geocode (geo-places, via this function's role), then its SubRegion name, or the nearest ZIP
// centroid in that state when the name doesn't match our list.
import { lookupZip, zipData, STATE_FIPS } from "./coverage.mjs";
import { countiesInState, county as countyRow } from "./pricing.mjs";

export function countyKey(name) {
  return String(name || "").toLowerCase()
    .replace(/\b(county|parish|borough|census area|municipality|city and borough)\b/g, "")
    .replace(/[^a-z]/g, "");
}

export function matchCountyName(state, name) {
  const k = countyKey(name);
  if (!k) return null;
  return countiesInState(state).find((c) => countyKey(c.name) === k) || null;
}

/** Nearest ZIP centroid inside `state` → its county. */
export function nearestCounty(state, lat, lng, data = zipData()) {
  let best = null, bestD = Infinity;
  for (const [, row] of Object.entries(data)) {
    const [fips, zl, zg] = row;
    if (STATE_FIPS[fips.slice(0, 2)] !== state) continue;
    const d = (zl - lat) ** 2 + ((zg - lng) * Math.cos((lat * Math.PI) / 180)) ** 2;
    if (d < bestD) { bestD = d; best = fips; }
  }
  // ~0.5° is far outside any real city; better to ask than guess.
  return best && bestD < 0.25 ? best : null;
}

let geocodeImpl = null;
async function defaultGeocode(text) {
  const { GeoPlacesClient, GeocodeCommand } = await import("@aws-sdk/client-geo-places");
  const geo = new GeoPlacesClient({ region: process.env.AWS_REGION || "us-west-2" });
  const r = await geo.send(new GeocodeCommand({ QueryText: text, Filter: { IncludeCountries: ["USA"] }, MaxResults: 1 }));
  const it = r.ResultItems?.[0];
  if (!it) return null;
  return { lng: it.Position?.[0], lat: it.Position?.[1], subRegion: it.Address?.SubRegion?.Name || null, region: it.Address?.Region?.Code || null };
}
export function setGeocoder(fn) { geocodeImpl = fn; }

/** → { state, county: {fips, name} | null, source } */
export async function guessCounty({ city, state, zip }) {
  const st = String(state || "").trim().toUpperCase();
  const z = String(zip || "").trim().slice(0, 5);
  const fromZip = lookupZip(z);
  if (fromZip && (!st || fromZip.state === st)) {
    const c = countyRow(fromZip.county);
    if (c) return { state: fromZip.state, county: { fips: c.fips, name: c.name }, source: "zip" };
  }
  const c0 = String(city || "").trim();
  if (!c0 || !/^[A-Z]{2}$/.test(st)) return { state: st || null, county: null, source: null };
  try {
    const g = await (geocodeImpl || defaultGeocode)(`${c0}, ${st}`);
    if (!g) return { state: st, county: null, source: null };
    const byName = matchCountyName(st, g.subRegion);
    if (byName) return { state: st, county: { fips: byName.fips, name: byName.name }, source: "geocode" };
    if (Number.isFinite(g.lat) && Number.isFinite(g.lng)) {
      const f = nearestCounty(st, g.lat, g.lng);
      const c = f && countyRow(f);
      if (c) return { state: st, county: { fips: c.fips, name: c.name }, source: "nearest" };
    }
  } catch (e) {
    console.warn("guess-county geocode failed", e?.name || e);
  }
  return { state: st, county: null, source: null };
}
