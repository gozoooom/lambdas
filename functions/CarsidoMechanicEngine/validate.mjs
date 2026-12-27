/** Config validation: pure, no SDK, so it is unit-tested. */
import { validateCoverage } from "./coverage.mjs";
import { validatePayments } from "./payments.mjs";
// ── validation: a typo in a price must be refused, not published ─────────────
const RANK_KEYS = ["preferred", "earliestArrival", "extraDrive", "serviceHistory", "serviceSkill",
  "rating", "onTimeRate", "replyRate", "fairShare", "proTieBreaker"];
const CLASSES = ["tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery", "repair", "ac"];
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
      if (s.serviceClass !== undefined) need(CLASSES.includes(s.serviceClass), `services.${k}.serviceClass: ${CLASSES.join("|")}`);
      if (s.standardHours !== undefined) need(pos(s.standardHours) && s.standardHours <= 12, `services.${k}.standardHours 0-12`);
      if (s.pricing !== undefined) need(["fixed", "quote"].includes(s.pricing), `services.${k}.pricing: "fixed" | "quote"`);
      if (s.consumer !== undefined) need(typeof s.consumer === "boolean", `services.${k}.consumer true/false`);
      // A fixed price needs a standard time (or a roadside flat price in localPricing).
      if (s.pricing === "fixed") need(s.standardHours !== undefined || s.serviceClass === "roadside_battery", `services.${k}: pricing "fixed" needs standardHours`);
      // Roadside, tow and detailing are never offered in the customer request flow.
      if (s.consumer === true) need(!["tow", "detailing", "roadside_basic", "roadside_tire"].includes(s.serviceClass), `services.${k}: ${s.serviceClass} is never offered to customers in this flow`);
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
  } else if (key === "stateRules") {
    const classRule = (where, r) => {
      if (r === null || r === undefined) return;
      need(typeof r === "object" && !Array.isArray(r), `${where}: null, {} or {allOf, anyOf, plusClass}`);
      for (const f of ["allOf", "anyOf"]) if (r[f] !== undefined) need(Array.isArray(r[f]) && r[f].every((t) => typeof t === "string" && t), `${where}.${f}: credential types`);
      if (r.plusClass !== undefined) need(CLASSES.includes(r.plusClass), `${where}.plusClass: a service class`);
      const unknown = Object.keys(r).filter((f) => !["allOf", "anyOf", "plusClass"].includes(f));
      need(!unknown.length, `${where}: unknown field(s) ${unknown.join(", ")}`);
    };
    const classes = (where, c) => { for (const [k, r] of Object.entries(c || {})) { need(CLASSES.includes(k), `${where}: unknown class "${k}"`); classRule(`${where}.${k}`, r); } };
    need(v.defaultRule && typeof v.defaultRule === "object", "defaultRule required");
    classes("defaultRule.classes", v.defaultRule?.classes);
    classes("allStates", v.allStates);
    need(Array.isArray(v.backgroundCheckRequiredFor) && v.backgroundCheckRequiredFor.every((c) => CLASSES.includes(c)), "backgroundCheckRequiredFor: service classes");
    for (const [st, r] of Object.entries(v.states || {})) {
      need(/^[A-Z]{2}$/.test(st), `states.${st}: two-letter code`);
      need(["A", "B", "C", "D"].includes(r.group), `states.${st}.group: A|B|C|D`);
      need(typeof r.licenseState === "boolean", `states.${st}.licenseState true/false`);
      classes(`states.${st}.classes`, r.classes);
      // A license state must say WHICH credential activates it, or the bonus never fires.
      if (r.licenseState) need(r.classes?.repair && (r.classes.repair.allOf?.length || r.classes.repair.anyOf?.length), `states.${st}: licenseState needs a repair credential rule`);
    }
  } else if (key === "credentials") {
    need(pos(v.maxFileMb) && v.maxFileMb <= 25, "maxFileMb 1-25");
    need(Array.isArray(v.fileTypes) && v.fileTypes.length, "fileTypes required");
    need(v.types && Object.keys(v.types).length, "types required");
    for (const [k, t] of Object.entries(v.types || {})) {
      need(/^[a-z0-9_]{2,40}$/.test(k), `types.${k}: lowercase_snake`);
      need(typeof t.label === "string" && t.label, `types.${k}.label required`);
      if (t.attestation) need(typeof t.text === "string" && t.text.length > 20, `types.${k}.text: the statement they sign`);
      if (t.needsAreas) need(Array.isArray(t.areas) && t.areas.length, `types.${k}.areas required`);
    }
  } else if (key === "identity") {
    need(Array.isArray(v.requiredForClasses) && v.requiredForClasses.every((c) => CLASSES.includes(c)), "requiredForClasses: service classes");
    need(["buyer", "full"].includes(v.kycFlowType), 'kycFlowType: "buyer" (DL + selfie)');
    const ph = v.photo || {};
    need(ph.passSimilarity >= 80 && ph.passSimilarity <= 99, "photo.passSimilarity 80-99");
    need(ph.reviewSimilarity >= 50 && ph.reviewSimilarity < ph.passSimilarity, "photo.reviewSimilarity 50 to < passSimilarity");
    need(pos(ph.maxMb) && ph.maxMb <= 15, "photo.maxMb 1-15");
    need(v.profilePhotoRequiredToTakeJobs === undefined || typeof v.profilePhotoRequiredToTakeJobs === "boolean", "profilePhotoRequiredToTakeJobs: true or false");
  } else if (key === "levels") {
    need(Array.isArray(v.order) && v.order.length >= 2, "order: at least 2 levels");
    for (const id of v.order || []) need(v.defs?.[id]?.label, `defs.${id}.label required`);
    need(!v.rewardsMinLevel || (v.order || []).includes(v.rewardsMinLevel), "rewardsMinLevel must be a level");
    for (const [id, d] of Object.entries(v.defs || {})) {
      const r = d.requires || {};
      if (r.minRating !== undefined) need(r.minRating >= 1 && r.minRating <= 5, `defs.${id}.requires.minRating 1-5`);
      if (r.minOnTimeRate !== undefined) need(r.minOnTimeRate >= 0 && r.minOnTimeRate <= 1, `defs.${id}.requires.minOnTimeRate 0-1`);
    }
  } else if (key === "activation") {
    need(typeof v.enabled === "boolean", "enabled true/false");
    need(money(v.amountUsd) && v.amountUsd > 0 && v.amountUsd <= 500, "amountUsd 1-500");
    need(Number.isInteger(v.spotLimit) && v.spotLimit >= 1 && v.spotLimit <= 10000, "spotLimit 1-10000");
    need(date(v.startsAt) && date(v.signupEndsAt) && Date.parse(v.startsAt) < Date.parse(v.signupEndsAt), "startsAt < signupEndsAt");
    need(Number.isInteger(v.earnWithinDays) && v.earnWithinDays >= 1 && v.earnWithinDays <= 730, "earnWithinDays 1-730");
    need(Number.isInteger(v.forfeitBelowStars) && v.forfeitBelowStars >= 1 && v.forfeitBelowStars <= 5, "forfeitBelowStars 1-5");
    need(typeof v.campaignId === "string" && /^[a-z0-9-]{3,40}$/.test(v.campaignId), "campaignId: lowercase-dashes");
  } else if (key === "localPricing") {
    need(pos(v.model?.intercept) && pos(v.model?.slope), "model.intercept and slope > 0");
    need(pos(v.roundingDollars), "roundingDollars > 0");
    need(pos(v.rateFloor) && pos(v.rateCeiling) && v.rateFloor < v.rateCeiling, "rateFloor < rateCeiling");
    need(v.typicalRange?.lowPct > 0 && v.typicalRange.lowPct < 100 && v.typicalRange.highPct > 100 && v.typicalRange.highPct < 300, "typicalRange lowPct < 100 < highPct");
    if (v.ruralDiscount) need(v.ruralDiscount.pct >= 0 && v.ruralDiscount.pct <= 50 && Array.isArray(v.ruralDiscount.areaTypes), "ruralDiscount.pct 0-50 + areaTypes");
    for (const [c, o] of Object.entries(v.metroOverrides || {})) need(/^\d{5}$/.test(c) && pos(o.rate) && o.rate <= 300, `metroOverrides.${c}: 5-digit CBSA + rate`);
    need(money(v.tripFee?.baseUsd) && money(v.tripFee?.perMileBeyondUsd) && count(v.tripFee?.includedMiles), "tripFee baseUsd, includedMiles, perMileBeyondUsd");
    need(pos(v.minimumBillableHours) && v.minimumBillableHours <= 4, "minimumBillableHours 0-4");
    for (const [k, f] of Object.entries(v.roadsideFlatUsd || {})) need(pos(f) && f < 1000, `roadsideFlatUsd.${k} > 0`);
  } else if (key === "voucher") {
    need(typeof v.enabled === "boolean", "enabled true/false");
    need(typeof v.campaignId === "string" && /^[a-z0-9-]{3,40}$/.test(v.campaignId), "campaignId: lowercase-dashes");
    need(pos(v.amount) && v.amount <= 200, "amount 1-200");
    need(typeof v.minSpend === "number" && v.minSpend >= v.amount && v.minSpend <= 5000, "minSpend >= amount (a voucher never pays the whole bill), <= 5000");
    need(Number.isInteger(v.expiresDays) && v.expiresDays >= 1 && v.expiresDays <= 730, "expiresDays 1-730");
    need(v.fundedBy === "carsido", 'fundedBy: "carsido" (never taken from mechanic earnings)');
  } else if (key === "serviceRequests") {
    for (const k of ["quoteResponseHours", "quoteValidHours"]) need(pos(v[k]) && v[k] <= 336, `${k} 1-336`);
    need(Number.isInteger(v.maxQuoteInvites) && v.maxQuoteInvites >= 1 && v.maxQuoteInvites <= 20, "maxQuoteInvites 1-20");
    need(Number.isInteger(v.maxQuoteLines) && v.maxQuoteLines >= 1 && v.maxQuoteLines <= 50, "maxQuoteLines 1-50");
    need(pos(v.maxQuoteLineUsd) && v.maxQuoteLineUsd <= 100000, "maxQuoteLineUsd 1-100000");
    need(pos(v.quoteMaxWindowDays) && v.quoteMaxWindowDays <= 30, "quoteMaxWindowDays 1-30");
    need(typeof v.quoteMatchService === "string" && /^[a-z0-9_]{2,40}$/.test(v.quoteMatchService), "quoteMatchService: a service key");
    need(typeof v.emails === "boolean", "emails true/false");
  } else if (key === "cancellationPolicy") {
    need(pos(v.freeUntilHours) && v.freeUntilHours <= 168, "freeUntilHours 1-168");
    need(typeof v.lateFeePct === "number" && v.lateFeePct >= 0 && v.lateFeePct <= 100, "lateFeePct 0-100");
    need(money(v.lateFeeMinUsd) && v.lateFeeMinUsd !== null && v.lateFeeMinUsd <= 500, "lateFeeMinUsd 0-500");
    need(Number.isInteger(v.noShowGraceMinutes) && v.noShowGraceMinutes >= 5 && v.noShowGraceMinutes <= 120, "noShowGraceMinutes 5-120");
  } else if (key === "offenderPolicy") {
    const side = (where, o, full) => {
      if (full || o.windowDays !== undefined) need(Number.isInteger(o.windowDays) && o.windowDays >= 7 && o.windowDays <= 730, `${where}windowDays 7-730`);
      if (full || o.blockAt !== undefined) need(Number.isInteger(o.blockAt) && o.blockAt >= 1 && o.blockAt <= 20, `${where}blockAt 1-20`);
      if (full || o.warnAt !== undefined) need(Array.isArray(o.warnAt) && o.warnAt.every((n) => Number.isInteger(n) && n >= 1 && n < (o.blockAt ?? v.blockAt)), `${where}warnAt: whole numbers below blockAt`);
      const unknown = Object.keys(o).filter((k) => !["windowDays", "warnAt", "blockAt", ...(full ? ["customer", "mechanic"] : [])].includes(k));
      need(!unknown.length, `${where}unknown field(s) ${unknown.join(", ")}`);
    };
    side("", v, true);
    for (const s of ["customer", "mechanic"]) if (v[s] !== undefined) { need(v[s] && typeof v[s] === "object", `${s}: an object`); if (v[s] && typeof v[s] === "object") side(`${s}.`, v[s], false); }
  } else if (key === "reminders") {
    need(Array.isArray(v.offsetsMinutes) && v.offsetsMinutes.length <= 5 && v.offsetsMinutes.every((n) => Number.isInteger(n) && n >= 15 && n <= 10080)
      && new Set(v.offsetsMinutes).size === v.offsetsMinutes.length, "offsetsMinutes: up to 5 distinct whole minutes, 15-10080");
    need(typeof v.email === "boolean" && typeof v.push === "boolean", "email, push: true/false");
  } else if (key === "liveLocation") {
    need(Number.isInteger(v.visibleMinutesBefore) && v.visibleMinutesBefore >= 0 && v.visibleMinutesBefore <= 120, "visibleMinutesBefore 0-120");
    need(Number.isInteger(v.positionTtlMinutes) && v.positionTtlMinutes >= 10 && v.positionTtlMinutes <= 720, "positionTtlMinutes 10-720");
  } else if (key === "payments") {
    e.push(...validatePayments(v)); // Round 3 payments (backend A): rules in payments.mjs
  } else if (key === "serviceCoverage") {
    e.push(...validateCoverage(v)); // rules in coverage.mjs (one state region OR metros + one rest)
  } else {
    e.push(`unknown config key "${key}"`);
  }
  return e;
}
