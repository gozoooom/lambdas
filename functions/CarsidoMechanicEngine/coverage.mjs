/**
 * Service coverage (user, Dec 23 2026): where the CONSUMER mobile-mechanic service is
 * shown. Pure rules + the ZIP lookup; no SDK, so test.mjs covers it.
 *
 *   covered(zip) = consumerEnabled && region(zip).enabled
 *   region(zip)  = the metro region holding the ZIP's county
 *                  else the state's `rest` region, else the state's `state` region.
 *
 * Config: the versioned `serviceCoverage` key (defaults.mjs, all OFF). A state is EITHER
 * one `state` region OR split into `metro` regions plus exactly one `rest` region.
 *
 * ZIP data: zipCounty.json = Census 2020 ZCTA -> primary county (largest land area part,
 * from the ZCTA-to-county relationship file) + 2023 gazetteer internal point,
 * `{ "94107": ["06075", 37.76, -122.4] }`. Public data only. Rebuild: lib/build_zip_county.py.
 * A ZCTA is not exactly a USPS ZIP (PO-box-only ZIPs have no ZCTA): those answer unknown_zip.
 */
import { readFileSync } from "node:fs";

/** State FIPS -> USPS. 50 states + DC are coverage states; territories resolve but are never in an area. */
export const STATE_FIPS = {
  "01": "AL", "02": "AK", "04": "AZ", "05": "AR", "06": "CA", "08": "CO", "09": "CT", "10": "DE", "11": "DC", "12": "FL",
  "13": "GA", "15": "HI", "16": "ID", "17": "IL", "18": "IN", "19": "IA", "20": "KS", "21": "KY", "22": "LA", "23": "ME",
  "24": "MD", "25": "MA", "26": "MI", "27": "MN", "28": "MS", "29": "MO", "30": "MT", "31": "NE", "32": "NV", "33": "NH",
  "34": "NJ", "35": "NM", "36": "NY", "37": "NC", "38": "ND", "39": "OH", "40": "OK", "41": "OR", "42": "PA", "44": "RI",
  "45": "SC", "46": "SD", "47": "TN", "48": "TX", "49": "UT", "50": "VT", "51": "VA", "53": "WA", "54": "WV", "55": "WI",
  "56": "WY", "60": "AS", "66": "GU", "69": "MP", "72": "PR", "78": "VI",
};
const TERRITORIES = new Set(["AS", "GU", "MP", "PR", "VI"]);
export const US_STATES = new Set(Object.values(STATE_FIPS).filter((s) => !TERRITORIES.has(s)));
const TYPES = ["state", "metro", "rest"];
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FIPS = /^\d{5}$/;
export const ZIP = /^\d{5}$/;

let ZIPS = null;
export function zipData() {
  if (!ZIPS) ZIPS = JSON.parse(readFileSync(new URL("./zipCounty.json", import.meta.url), "utf8"));
  return ZIPS;
}

/** {zip, county, state, lat, lng} or null. `data` is injectable for tests. */
export function lookupZip(zip, data = zipData()) {
  if (!ZIP.test(String(zip || ""))) return null;
  const row = data[zip];
  if (!row) return null;
  const [county, lat, lng] = row;
  return { zip, county, state: STATE_FIPS[county.slice(0, 2)] || null, lat, lng };
}

/** Validation errors for a serviceCoverage value ([] = valid). */
export function validateCoverage(v) {
  const e = [];
  const need = (ok, msg) => { if (!ok) e.push(msg); };
  if (!v || typeof v !== "object" || Array.isArray(v)) return ["value must be an object"];
  need(typeof v.consumerEnabled === "boolean", "consumerEnabled true/false");
  if (v.updatedNote !== undefined && v.updatedNote !== null) need(typeof v.updatedNote === "string" && v.updatedNote.length <= 300, "updatedNote: up to 300 characters");
  if (!Array.isArray(v.regions)) return [...e, "regions must be a list"];
  need(v.regions.length <= 500, "regions: at most 500");
  const ids = new Set();
  const byState = {};
  const countyOwner = {};
  v.regions.forEach((r, i) => {
    const at = r && typeof r.id === "string" ? `regions.${r.id}` : `regions[${i}]`;
    if (!r || typeof r !== "object" || Array.isArray(r)) { e.push(`${at}: must be an object`); return; }
    need(typeof r.id === "string" && ID.test(r.id), `${at}.id: lowercase slug (a-z, 0-9, dashes)`);
    if (typeof r.id === "string") { need(!ids.has(r.id), `${at}.id: duplicate`); ids.add(r.id); }
    const stateOk = typeof r.state === "string" && US_STATES.has(r.state);
    need(stateOk, `${at}.state: a USPS state code (50 states + DC), got "${r.state}"`);
    need(TYPES.includes(r.type), `${at}.type: state | metro | rest`);
    need(typeof r.name === "string" && r.name.trim().length > 0 && r.name.length <= 80, `${at}.name: 1-80 characters`);
    need(typeof r.enabled === "boolean", `${at}.enabled true/false`);
    if (stateOk && TYPES.includes(r.type)) (byState[r.state] ||= { state: 0, metro: 0, rest: 0 })[r.type] += 1;
    if (r.type === "metro") {
      need(Array.isArray(r.counties) && r.counties.length > 0, `${at}.counties: at least one county FIPS`);
      for (const c of Array.isArray(r.counties) ? r.counties : []) {
        if (!FIPS.test(String(c))) { e.push(`${at}.counties: "${c}" is not a 5-digit county FIPS`); continue; }
        if (stateOk && STATE_FIPS[c.slice(0, 2)] !== r.state) e.push(`${at}.counties: ${c} is not in ${r.state}`);
        if (countyOwner[c] && countyOwner[c] !== r.id) e.push(`county ${c} is in two metros: ${countyOwner[c]} and ${r.id}`);
        else countyOwner[c] = r.id;
      }
      if (r.cbsas !== undefined) need(Array.isArray(r.cbsas) && r.cbsas.every((b) => FIPS.test(String(b))), `${at}.cbsas: 5-digit CBSA codes`);
    } else {
      need(r.counties === undefined || (Array.isArray(r.counties) && r.counties.length === 0), `${at}.counties: only metro regions list counties`);
    }
  });
  for (const [st, n] of Object.entries(byState)) {
    if (n.state && (n.metro || n.rest)) e.push(`${st}: a whole-state region and metro/rest regions at once; pick one`);
    if (n.state > 1) e.push(`${st}: more than one whole-state region`);
    if (n.metro && n.rest !== 1) e.push(`${st}: split into metros needs exactly one rest region (has ${n.rest})`);
    if (!n.metro && n.rest) e.push(`${st}: a rest region without any metro region`);
  }
  return e;
}

/** The region a looked-up ZIP falls in, or null. */
export function regionFor(cfg, loc) {
  if (!loc?.state) return null;
  const regions = (cfg?.regions || []).filter((r) => r.state === loc.state);
  return regions.find((r) => r.type === "metro" && (r.counties || []).includes(loc.county))
    || regions.find((r) => r.type === "rest")
    || regions.find((r) => r.type === "state")
    || null;
}

/**
 * The public answer for one ZIP (also what staff see in their ZIP test).
 * Order: a ZIP we do not know says so even before launch (so a typo can be fixed),
 * then the master switch, then the region.
 */
export function checkZip(cfg, zip, data) {
  const loc = lookupZip(zip, data);
  if (!loc) return { zip, available: false, reason: "unknown_zip" };
  if (!cfg?.consumerEnabled) return { zip, available: false, reason: "not_launched" };
  const r = regionFor(cfg, loc);
  if (!r) return { zip, state: loc.state, available: false, reason: "not_in_area" };
  if (!r.enabled) return { zip, state: loc.state, available: false, reason: "not_in_area", regionId: r.id, regionName: r.name };
  return { zip, state: loc.state, available: true, regionId: r.id, regionName: r.name };
}

/** GET /ServiceCoverage without a ZIP: is the consumer service live anywhere? Never the region list. */
export const launched = (cfg) => !!cfg?.consumerEnabled && (cfg.regions || []).some((r) => r.enabled);

/**
 * The value to store: only the known fields, and enabledAt/enabledBy stamped by the
 * server when a region flips on (kept while it stays on, dropped when it goes off).
 */
export function stampCoverage(next, prev, by, nowIso) {
  const before = new Map((prev?.regions || []).map((r) => [r.id, r]));
  const regions = next.regions.map((r) => {
    const out = { id: r.id, state: r.state, type: r.type, name: r.name.trim(), enabled: r.enabled };
    if (r.type === "metro") { if (r.cbsas) out.cbsas = [...r.cbsas]; out.counties = [...new Set(r.counties)]; }
    if (r.enabled) {
      const was = before.get(r.id);
      if (was?.enabled && was.enabledAt) { out.enabledAt = was.enabledAt; out.enabledBy = was.enabledBy || null; }
      else { out.enabledAt = nowIso; out.enabledBy = by; }
    }
    return out;
  });
  const out = { consumerEnabled: next.consumerEnabled, regions };
  if (typeof next.updatedNote === "string" && next.updatedNote.trim()) out.updatedNote = next.updatedNote.trim();
  return out;
}

/** One line for the history list: the state after the save, then what changed. */
export function summarize(cur, prev) {
  const on = (v) => (v?.regions || []).filter((r) => r.enabled);
  const names = (rs) => rs.map((r) => r.name).join(", ");
  const parts = [`consumer ${cur?.consumerEnabled ? "ON" : "OFF"}`, `${on(cur).length} region(s) on`];
  if (!prev) return parts.concat("first version").join(" · ");
  if (!!prev.consumerEnabled !== !!cur?.consumerEnabled) parts.push(`master switched ${cur?.consumerEnabled ? "ON" : "OFF"}`);
  const prevOn = new Set(on(prev).map((r) => r.id));
  const curOn = new Set(on(cur).map((r) => r.id));
  const turnedOn = on(cur).filter((r) => !prevOn.has(r.id));
  const turnedOff = on(prev).filter((r) => !curOn.has(r.id));
  if (turnedOn.length) parts.push(`on: ${names(turnedOn)}`);
  if (turnedOff.length) parts.push(`off: ${names(turnedOff)}`);
  const sig = (v) => JSON.stringify((v?.regions || []).map((r) => [r.id, r.state, r.type, r.name, r.counties || []]));
  if (sig(prev) !== sig(cur)) parts.push("regions edited");
  return parts.join(" · ");
}

/** Waitlist rows -> {regionId: count} under the CURRENT regions (so a re-split recounts). */
export function waitlistCounts(cfg, rows, data) {
  const out = {};
  for (const row of rows) {
    const r = regionFor(cfg, lookupZip(row.zip, data));
    const k = r ? r.id : "none";
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/** Staff picker data: {fips: [state, countyName, cbsa]} for the given states. */
export function countiesFor(states, countyRows) {
  const want = new Set(states);
  const out = {};
  for (const [fips, row] of Object.entries(countyRows)) if (want.has(row[0])) out[fips] = [row[0], row[1], row[3] || null];
  return out;
}

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
/** {zip, email, consentVersion} cleaned, or {error}. */
export function waitlistInput(b) {
  const zip = typeof b?.zip === "string" ? b.zip.trim() : "";
  const email = typeof b?.email === "string" ? b.email.trim().toLowerCase() : "";
  if (!ZIP.test(zip)) return { error: "zip must be 5 digits" };
  if (!EMAIL.test(email) || email.length > 254) return { error: "a valid email is required" };
  const consentVersion = typeof b?.consentVersion === "string" && /^[a-z0-9._-]{1,40}$/i.test(b.consentVersion) ? b.consentVersion : "notify-v1";
  return { zip, email, consentVersion };
}
