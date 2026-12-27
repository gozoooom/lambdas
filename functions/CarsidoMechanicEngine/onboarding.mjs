/**
 * Mobile-mechanic onboarding rules (user, Dec 23 2026). Pure, no I/O.
 *
 *   eligibility()   which SERVICE CLASSES a mechanic may take, from their service
 *                   state's rule + their VERIFIED credentials + background check.
 *                   The matcher refuses any job whose class is not on the list.
 *   computeLevel()  New -> Verified -> Trusted -> Top Pro, from config thresholds.
 *   badges()        what a customer sees: ASE (per area) or "Not ASE certified yet",
 *                   state license, trade school, EPA 609, background checked.
 *   activationStep() what the $20 activation bonus should do next.
 *
 * State rules are a CONFIG key (stateRules), never code: they change (California
 * changed Oct 2025) and counsel still owes answers for FL, CT and NV.
 *
 * A CLASS RULE is one of:
 *   absent / null      not allowed in this state (e.g. CT repair until counsel confirms)
 *   {}                 allowed, no credential needed
 *   {allOf:[...]}      every listed credential type must be VERIFIED
 *   {anyOf:[...]}      at least one must be VERIFIED
 *   both               both conditions
 *   {plusClass:"repair"}  also needs that class (A/C = EPA 609 + repair)
 */

export const SERVICE_CLASSES = ["tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery", "repair", "ac"];

const DAY = 86400000;

export function stateRule(stateRules, state) {
  const s = stateRules.states?.[state] || {};
  const base = stateRules.defaultRule || {};
  const classes = { ...(base.classes || {}), ...(s.classes || {}) };
  for (const [k, v] of Object.entries(stateRules.allStates || {})) if (!(k in (s.classes || {}))) classes[k] = v;
  return {
    state,
    group: s.group || base.group || "D",
    licenseState: s.licenseState ?? base.licenseState ?? false,
    classes,
    notes: s.notes || null,
  };
}

// A credential counts only when VERIFIED, unexpired, and not in someone else's name
// (nameMatch false = the holder name differs from the mechanic's verified ID).
const verifiedTypes = (credentials, now) => new Set(credentials
  .filter((c) => c.status === "verified" && c.nameMatch !== false && !(c.expiresAt && Date.parse(c.expiresAt) < now))
  .map((c) => c.type));

function classMet(rule, have) {
  if (rule == null) return { ok: false, missing: [], notAllowed: true };
  const missing = [];
  if (rule.allOf) for (const t of rule.allOf) if (!have.has(t)) missing.push(t);
  if (rule.anyOf && rule.anyOf.length && !rule.anyOf.some((t) => have.has(t))) missing.push({ anyOf: rule.anyOf });
  return { ok: missing.length === 0, missing };
}

/**
 * @returns {{eligibleClasses: string[], blocked: object, needsBackgroundCheck: boolean}}
 * `blocked[class]` says why a class is closed: not_allowed_in_state | background_check | missing credentials.
 */
export function eligibility({ stateRules, state, credentials = [], backgroundCheck, now, identityVerified = false, identityRequiredFor = SERVICE_CLASSES }) {
  if (!state) return { eligibleClasses: [], blocked: { all: "no_service_state" }, needsBackgroundCheck: true };
  const rule = stateRule(stateRules, state);
  const have = verifiedTypes(credentials, now);
  const bgRequired = new Set(stateRules.backgroundCheckRequiredFor || SERVICE_CLASSES);
  const bgClear = backgroundCheck?.status === "clear";
  const eligible = [], blocked = {};
  for (const cls of SERVICE_CLASSES) {
    const r = rule.classes[cls];
    const m = classMet(r, have);
    if (m.notAllowed) { blocked[cls] = { reason: "not_allowed_in_state" }; continue; }
    if (r?.plusClass) {
      const p = classMet(rule.classes[r.plusClass], have);
      if (!p.ok) { m.missing.push(...p.missing); m.ok = false; }
    }
    if (!m.ok) { blocked[cls] = { reason: "missing_credentials", missing: m.missing }; continue; }
    if (identityRequiredFor.includes(cls) && !identityVerified) { blocked[cls] = { reason: "identity_check" }; continue; }
    if (bgRequired.has(cls) && !bgClear) { blocked[cls] = { reason: "background_check" }; continue; }
    eligible.push(cls);
  }
  return { eligibleClasses: eligible, blocked, needsBackgroundCheck: !bgClear, needsIdentity: !identityVerified, group: rule.group, licenseState: rule.licenseState };
}

/** The credential(s) that make a license state's mechanic "activated" (the repair rule). */
export function licenseRequirementMet({ stateRules, state, credentials, now }) {
  const rule = stateRule(stateRules, state);
  if (!rule.licenseState) return false;
  const r = rule.classes.repair;
  if (!r || (!r.allOf?.length && !r.anyOf?.length)) return false;
  return classMet(r, verifiedTypes(credentials, now)).ok;
}

// ── badges ─────────────────────────────────────────────────────────────────
export function badges({ credentials = [], backgroundCheck, credentialTypes = {}, now }) {
  const ok = credentials.filter((c) => c.status === "verified" && !(c.expiresAt && Date.parse(c.expiresAt) < now));
  const out = [];
  const ase = ok.filter((c) => c.type === "ase");
  if (ase.length) {
    const areas = [...new Set(ase.flatMap((c) => c.aseAreas || []))].sort();
    out.push({ id: "ase", label: "ASE Certified", areas, logo: "ase" });
  } else {
    out.push({ id: "not_ase_yet", label: "Not ASE certified yet" });
  }
  for (const t of ["state_repair_registration", "state_mechanic_cert"]) {
    const c = ok.find((x) => x.type === t);
    if (c) out.push({ id: t, label: credentialTypes[t]?.byState?.[c.state]?.badge || "State licensed", state: c.state });
  }
  if (ok.some((c) => c.type === "trade_diploma")) out.push({ id: "trade_school", label: "Trade school trained" });
  if (ok.some((c) => c.type === "oem_cert")) out.push({ id: "oem", label: "Manufacturer trained" });
  if (ok.some((c) => c.type === "epa609")) out.push({ id: "epa609", label: "EPA 609 (A/C)" });
  if (backgroundCheck?.status === "clear") out.push({ id: "background_checked", label: "Background checked" });
  return out;
}

// ── levels ─────────────────────────────────────────────────────────────────
/**
 * The highest level whose every requirement holds. Levels are cumulative: you
 * cannot be Trusted without being Verified. Recomputed on every credential,
 * background-check, rating and job change, so a lapse drops the level at once
 * (the config's graceDays is shown as a warning, not a delay, for safety items).
 */
export function computeLevel({ levels, profile, credentials = [], now }) {
  const stats = profile || {};
  const completed = stats.statCompleted || 0;
  const ratingCount = stats.statRatingCount || 0;
  const rating = ratingCount ? stats.statRatingSum / ratingCount : null;
  const onTime = (stats.statArrivals || 0) >= 3 ? (stats.statOnTime || 0) / stats.statArrivals : null;
  const days = profile?.joinedAt ? (now - Date.parse(profile.joinedAt)) / DAY : 0;
  const complaints = (profile?.complaints || []).filter((c) => !c.cleared);
  const anyVerified = credentials.some((c) => c.status === "verified" && !(c.expiresAt && Date.parse(c.expiresAt) < now));
  const bgClear = profile?.backgroundCheck?.status === "clear";
  const idOk = profile?.kyc?.status === "VERIFIED";

  const check = (req) => {
    const miss = [];
    if (req.identityVerified && !idOk) miss.push("identity_check");
    if (req.backgroundCheckClear && !bgClear) miss.push("background_check");
    if (req.verifiedCredential && !anyVerified) miss.push("verified_credential");
    if (req.minCompletedJobs && completed < req.minCompletedJobs) miss.push(`jobs:${completed}/${req.minCompletedJobs}`);
    if (req.minRatings && ratingCount < req.minRatings) miss.push(`ratings:${ratingCount}/${req.minRatings}`);
    if (req.minRating && !(rating != null && rating >= req.minRating)) miss.push(`rating:${rating?.toFixed(2) ?? "none"}/${req.minRating}`);
    if (req.minOnTimeRate && !(onTime != null && onTime >= req.minOnTimeRate)) miss.push(`on_time:${onTime?.toFixed(2) ?? "none"}/${req.minOnTimeRate}`);
    if (req.minDaysOnPlatform && days < req.minDaysOnPlatform) miss.push(`days:${Math.floor(days)}/${req.minDaysOnPlatform}`);
    if (req.noOpenComplaints && complaints.length) miss.push("open_complaint");
    if (req.noComplaintsWithinDays && (profile?.complaints || []).some((c) => now - Date.parse(c.at) < req.noComplaintsWithinDays * DAY)) {
      miss.push(`complaint_within_${req.noComplaintsWithinDays}d`);
    }
    return miss;
  };

  let level = levels.order[0], next = null;
  for (const id of levels.order.slice(1)) {
    const miss = check(levels.defs[id].requires || {});
    if (miss.length) { next = { level: id, missing: miss }; break; }
    level = id;
  }
  return { level, label: levels.defs[level].label, next, stats: { completed, rating, ratingCount, onTimeRate: onTime } };
}

export const levelAtLeast = (levels, have, need) => levels.order.indexOf(have) >= levels.order.indexOf(need);

// ── $20 activation bonus ───────────────────────────────────────────────────
/**
 * What should happen to a mechanic's activation bonus right now.
 *   reserve   signed up inside the window and a spot is free (the caller does the
 *             atomic counter check; this only says the window is open)
 *   earn      license state: required credential VERIFIED + background clear
 *             other states: first paid job completed + background clear
 *   forfeit   not earned within earnWithinDays of reserving, or a rating below
 *             forfeitBelowStars, or a safety/fraud complaint (only while reserved)
 *   none
 */
export function activationStep({ activation: a, cfg, profile, licenseMet, licenseState, now, lowRating = false }) {
  if (!cfg?.enabled) return { step: "none" };
  const status = a?.status || null;
  // No identity check = never activated (user, Dec 23 2026). The spot is reserved only
  // once the ID is verified, so a mechanic who skips KYC never holds one of the 50.
  if (!status && profile?.kyc?.status !== "VERIFIED") return { step: "none", waiting: "identity_check" };
  if (!status) {
    const t = Date.parse(profile?.joinedAt || new Date(now).toISOString());
    const open = t >= Date.parse(cfg.startsAt) && t <= Date.parse(cfg.signupEndsAt) && now <= Date.parse(cfg.signupEndsAt);
    return open ? { step: "reserve" } : { step: "none", reason: "outside_signup_window" };
  }
  if (status !== "reserved") return { step: "none" };
  const complaint = (profile?.complaints || []).some((c) => !c.cleared && (cfg.forfeitComplaintKinds || []).includes(c.kind));
  if (complaint) return { step: "forfeit", reason: "safety_or_fraud_complaint" };
  if (lowRating) return { step: "forfeit", reason: `rating_below_${cfg.forfeitBelowStars}` };
  if (now > Date.parse(a.reservedAt) + cfg.earnWithinDays * DAY) return { step: "forfeit", reason: "not_activated_in_time" };
  if (cfg.requireBackgroundCheck && profile?.backgroundCheck?.status !== "clear") return { step: "none", waiting: "background_check" };
  if (licenseState) return licenseMet ? { step: "earn", trigger: "license_verified" } : { step: "none", waiting: "license_verified" };
  return (profile?.statCompleted || 0) >= 1 ? { step: "earn", trigger: "first_paid_job" } : { step: "none", waiting: "first_paid_job" };
}

// ── identity: name on a credential vs the verified ID; profile photo vs the ID face ──
const norm = (s) => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z\s'-]/g, " ").replace(/['-]/g, "").split(/\s+/).filter((t) => t && !["jr", "sr", "ii", "iii", "iv", "mr", "mrs", "ms"].includes(t));

/**
 * Does the name printed on a credential belong to the person on the verified ID?
 * Last name must appear; first name must appear or match by initial ("J. Smith").
 * null = cannot tell (no verified ID yet, or no name on the credential).
 */
export function nameMatches(idName, holderName) {
  const first = norm(idName?.first), last = norm(idName?.last), h = norm(holderName);
  if (!last.length || !h.length) return null;
  const lastOk = last.every((t) => h.includes(t)) || h.includes(last.join(""));
  if (!lastOk) return false;
  if (!first.length) return true;
  const f = first[0];
  return h.some((t) => t === f || (t.length === 1 && t === f[0]) || (f.length > 3 && t.startsWith(f.slice(0, 3)) && t.length > 3));
}

/** Is an approved profile photo needed to take jobs? Absent key = yes (default ON, Dec 27 2026). */
export const profilePhotoRequired = (identityCfg) => identityCfg?.profilePhotoRequiredToTakeJobs !== false;

/** True when the photo rule is on and this profile has no APPROVED photo (review/rejected do not count). */
export const profilePhotoMissing = (profile, identityCfg) =>
  profilePhotoRequired(identityCfg) && profile?.profilePhoto?.status !== "approved";

/** Profile photo vs the face from the verified ID check. */
export function photoDecision({ faces, similarity, moderationLabels = [], sunglasses = false }, cfg) {
  if (moderationLabels.length) return { status: "rejected", reason: "not_allowed_content" };
  if (faces !== 1) return { status: "rejected", reason: faces ? "more_than_one_face" : "no_face" };
  if (cfg.blockSunglasses && sunglasses) return { status: "rejected", reason: "sunglasses" };
  if (similarity == null) return { status: "review", reason: "no_reference_face" };
  if (similarity >= cfg.passSimilarity) return { status: "approved" };
  if (similarity >= cfg.reviewSimilarity) return { status: "review", reason: "close_match" };
  return { status: "rejected", reason: "does_not_match_id" };
}
