/**
 * Local-average default pricing (user, Dec 23 2026). Pure, no I/O.
 *
 * DEFAULT HOURLY RATE for a county = BLS median auto-technician wage for the
 * county's metro (or the state's lowest metro wage for rural counties) turned
 * into a customer-facing labor rate by a straight-line model, rounded to $5 and
 * kept between a floor and a ceiling. Rural and micropolitan counties get a
 * configurable discount; a metro can be pinned to a set rate (NYC = $115).
 *
 * Every number that changes a price lives in the `localPricing` config key, so
 * the yearly BLS refresh is a data swap (countyRates.json) and a discount change
 * is a config version, never code. The rebuild scripts that make the CSV
 * (Downloads/Carsido-mechanic-onboarding/pricing/build_rates.py) apply the SAME
 * steps in the SAME order; test.mjs checks every county against the CSV.
 *
 * WHO SEES WHAT: the % above or below the local average is shown to the
 * MECHANIC only, never to customers (user, Dec 23 2026).
 */
import { readFileSync } from "node:fs";

let DATA = null;
export function countyData() {
  if (!DATA) DATA = JSON.parse(readFileSync(new URL("./countyRates.json", import.meta.url), "utf8"));
  return DATA;
}

const roundTo = (x, step) => step * Math.floor(x / step + 0.5); // half-up, like build_rates.py

export function county(fips) {
  const row = countyData().counties[fips];
  if (!row) return null;
  const [state, name, areaType, cbsa, wage] = row;
  return { fips, state, name, areaType, cbsa, wage };
}

export function countiesInState(state) {
  const out = [];
  for (const [fips, row] of Object.entries(countyData().counties)) {
    if (row[0] === state) out.push({ fips, name: row[1], areaType: row[2] });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The default hourly labor rate for one county, with how it was reached. */
export function defaultRate(c, cfg) {
  const step = cfg.roundingDollars, lo = cfg.rateFloor, hi = cfg.rateCeiling;
  const model = Math.max(lo, Math.min(hi, roundTo(cfg.model.intercept + cfg.model.slope * c.wage, step)));
  let rate = model, adjustment = null;
  const ovr = c.cbsa ? cfg.metroOverrides?.[c.cbsa] : null;
  if (ovr) {
    rate = ovr.rate;
    adjustment = { kind: "metro_override", label: ovr.label };
  } else if (cfg.ruralDiscount && (cfg.ruralDiscount.areaTypes || []).includes(c.areaType)) {
    rate = Math.max(lo, roundTo(model * (1 - cfg.ruralDiscount.pct / 100), step));
    adjustment = { kind: "rural_discount", pct: cfg.ruralDiscount.pct };
  }
  return {
    hourlyRate: rate,
    typicalLow: roundTo((rate * cfg.typicalRange.lowPct) / 100, step),
    typicalHigh: roundTo((rate * cfg.typicalRange.highPct) / 100, step),
    adjustment,
  };
}

/** "12% above the local average", for the mechanic's own screen. */
export function compareToLocal(myRate, localRate) {
  if (!(myRate > 0) || !(localRate > 0)) return null;
  const pct = Math.round(((myRate - localRate) / localRate) * 100);
  return { pct, direction: pct > 0 ? "above" : pct < 0 ? "below" : "at" };
}

/**
 * Default price for one service, before parts and tax.
 * Roadside is ONE flat price with travel included (user, Dec 23 2026): no trip fee.
 * Everything else: rate x max(standard time, minimum) + trip fee.
 */
export function servicePrice(serviceKey, service, rate, cfg, { miles = null } = {}) {
  const flat = cfg.roadsideFlatUsd?.[serviceKey];
  if (flat != null) return { kind: "flat", flatUsd: flat, travelIncluded: true, totalBeforePartsUsd: flat };
  if (!(service?.standardHours > 0)) return { kind: "quote", note: "priced separately" };
  const hours = Math.max(service.standardHours, cfg.minimumBillableHours);
  const labor = Math.round(hours * rate * 100) / 100;
  const t = cfg.tripFee;
  const extraMiles = miles != null ? Math.max(0, miles - t.includedMiles) : 0;
  const trip = Math.round((t.baseUsd + extraMiles * t.perMileBeyondUsd) * 100) / 100;
  return { kind: "hourly", billableHours: hours, laborUsd: labor, tripFeeUsd: trip, totalBeforePartsUsd: Math.round((labor + trip) * 100) / 100 };
}
