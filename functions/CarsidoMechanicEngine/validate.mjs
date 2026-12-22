/** Config validation: pure, no SDK, so it is unit-tested. */
// ── validation: a typo in a price must be refused, not published ─────────────
const RANK_KEYS = ["preferred", "earliestArrival", "extraDrive", "serviceHistory", "serviceSkill",
  "rating", "onTimeRate", "replyRate", "fairShare", "proTieBreaker"];
const money = (v) => v === null || (typeof v === "number" && v >= 0 && v < 100000);
const count = (v) => v === null || (Number.isInteger(v) && v >= 0 && v < 100000);
const pos = (v) => typeof v === "number" && v > 0 && v < 100000;
const date = (v) => typeof v === "string" && !Number.isNaN(Date.parse(v));

export function validateConfig(key, v) {
  const e = [];
  const need = (ok, msg) => { if (!ok) e.push(msg); };
  if (!v || typeof v !== "object") return ["value must be an object"];
  if (key === "plans") {
    need(v.tiers && typeof v.tiers === "object", "tiers required");
    for (const [k, t] of Object.entries(v.tiers || {})) {
      need(typeof t.label === "string", `tiers.${k}.label required`);
      if (k === "shop") need(money(t.perSeatMonthlyUsd), `tiers.shop.perSeatMonthlyUsd must be >= 0 or null`);
      else need(money(t.monthlyUsd), `tiers.${k}.monthlyUsd must be >= 0 or null`);
      need(count(t.jobCapPerMonth), `tiers.${k}.jobCapPerMonth must be a whole number or null (unlimited)`);
      need(money(t.perJobFeeUsd), `tiers.${k}.perJobFeeUsd must be >= 0 or null`);
    }
    need(v.tiers?.[v.defaultTier], `defaultTier "${v.defaultTier}" is not a tier`);
    if (v.launchOffer?.enabled) {
      need(v.tiers?.[v.launchOffer.tier], `launchOffer.tier "${v.launchOffer.tier}" is not a tier`);
      need(date(v.launchOffer.startsAt) && date(v.launchOffer.endsAt)
        && Date.parse(v.launchOffer.startsAt) < Date.parse(v.launchOffer.endsAt), "launchOffer dates: startsAt < endsAt");
      need(/up to/i.test(v.launchOffer.copy || ""), 'launchOffer.copy must say "up to" (fixed window: later joiners get less)');
    }
  } else if (key === "customerFees") {
    need(money(v.cardFeePct) && v.cardFeePct < 20, "cardFeePct 0-20");
    need(money(v.cardFeeFixedUsd), "cardFeeFixedUsd >= 0");
    need(money(v.bookingFeeUsd), "bookingFeeUsd >= 0");
    const a = v.absorb || {};
    if (a.enabled) {
      need(date(a.startsAt) && date(a.endsAt) && Date.parse(a.startsAt) < Date.parse(a.endsAt), "absorb dates: startsAt < endsAt");
      need(money(a.perJobCapUsd), "absorb.perJobCapUsd >= 0 or null");
      need(money(a.monthlyBudgetUsd), "absorb.monthlyBudgetUsd >= 0 or null");
    }
  } else if (key === "engine") {
    for (const k of ["confirmTimeoutMinutes", "liveMapLeadMinutes", "onTimeMarginMinutes", "noLocationExtraMarginMinutes",
      "locationFreshMinutes", "defaultGapMinutes", "defaultDailyJobLimit", "defaultServiceRadiusMiles", "arrivalBucketMinutes", "maxCandidates"]) {
      need(typeof v[k] === "number" && v[k] >= 0 && v[k] < 10000, `${k} must be a number`);
    }
    for (const k of ["maxOfferRounds", "minWindowMinutes", "maxWindowHours", "maxDaysAhead"]) {
      need(Number.isInteger(v[k]) && v[k] > 0 && v[k] < 1000, `${k} must be a whole number > 0`);
    }
    need(v.driveTime?.provider === "estimate", 'driveTime.provider: only "estimate" exists today');
    need(pos(v.driveTime?.avgSpeedMph) && pos(v.driveTime?.roadFactor), "driveTime.avgSpeedMph and roadFactor > 0");
    need(Array.isArray(v.rankingOrder) && v.rankingOrder.length && v.rankingOrder.every((k) => RANK_KEYS.includes(k)),
      `rankingOrder: only ${RANK_KEYS.join(", ")}`);
  } else if (key === "services") {
    need(Object.keys(v).length > 0, "at least one service");
    for (const [k, s] of Object.entries(v)) {
      need(/^[a-z0-9_]{2,40}$/.test(k), `service key "${k}": lowercase_snake`);
      need(typeof s.capability === "string" && s.capability, `services.${k}.capability required`);
      need(typeof s.requiresVerified === "boolean", `services.${k}.requiresVerified true/false`);
      need(pos(s.typicalMinutes), `services.${k}.typicalMinutes > 0`);
    }
  } else if (key === "ratings") {
    need(Number.isInteger(v.revealAfterDays) && v.revealAfterDays >= 1 && v.revealAfterDays <= 60, "revealAfterDays 1-60");
    need(Number.isInteger(v.neverMatchAtOrBelow) && v.neverMatchAtOrBelow >= 0 && v.neverMatchAtOrBelow <= 4, "neverMatchAtOrBelow 0-4");
    need(Number.isInteger(v.preferredMinStars) && v.preferredMinStars >= 3 && v.preferredMinStars <= 5, "preferredMinStars 3-5");
    for (const side of ["aboutMechanic", "aboutCustomer"]) {
      for (const pol of ["positive", "negative"]) {
        const l = v.tags?.[side]?.[pol];
        need(Array.isArray(l) && l.length <= 12 && l.every((t) => typeof t === "string" && t.length <= 40), `tags.${side}.${pol}: up to 12 short strings`);
      }
    }
  } else {
    e.push(`unknown config key "${key}"`);
  }
  return e;
}
