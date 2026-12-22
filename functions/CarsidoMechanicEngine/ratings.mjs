/**
 * Two-way quick ratings: pure rules, unit-tested (user, Dec 20 2026).
 *
 *   Customer rates TWO rows: the mechanic, and the work. The mechanic rates ONE: the customer.
 *   BLIND: neither side sees the other's rating until both have rated, or
 *   ratings.revealAfterDays have passed since the job was completed. A rating
 *   submitted blind cannot be changed after seeing the other side's.
 *   On reveal:
 *     - either side <= ratings.neverMatchAtOrBelow  -> that pair is never matched again
 *     - customer gives mechanic AND work >= ratings.preferredMinStars -> preferred mechanic
 *     - the customer's mechanic stars feed the mechanic's average rating
 * Effects apply only on reveal, so a rating cannot be used to retaliate against a
 * rating you have already seen.
 */

const star = (v) => Number.isInteger(v) && v >= 1 && v <= 5;

export function validateRating(side, input, cfg) {
  const errors = [];
  const r = input || {};
  const tagSide = side === "customer" ? cfg.tags.aboutMechanic : cfg.tags.aboutCustomer;
  const allowed = new Set([...(tagSide.positive || []), ...(tagSide.negative || [])]);
  const out = {};
  if (side === "customer") {
    if (!star(r.mechanicStars)) errors.push("mechanicStars 1-5");
    if (!star(r.workStars)) errors.push("workStars 1-5");
    out.mechanicStars = r.mechanicStars; out.workStars = r.workStars;
  } else {
    if (!star(r.customerStars)) errors.push("customerStars 1-5");
    out.customerStars = r.customerStars;
  }
  const tags = Array.isArray(r.tags) ? [...new Set(r.tags.map(String))] : [];
  const bad = tags.filter((t) => !allowed.has(t));
  if (bad.length) errors.push(`unknown tags: ${bad.join(", ")}`);
  if (tags.length > 6) errors.push("at most 6 tags");
  out.tags = tags;
  if (r.comment !== undefined && typeof r.comment !== "string") errors.push("comment must be text");
  out.comment = typeof r.comment === "string" ? r.comment.slice(0, 500).trim() || null : null;
  return { rating: out, errors };
}

export function shouldReveal(row, now) {
  if (row.revealed) return false;
  if (row.byCustomer && row.byMechanic) return true;
  return now >= Date.parse(row.revealAt);
}

/** What a revealed rating changes. Pure: the caller writes it. */
export function revealEffects(row, cfg) {
  const low = cfg.neverMatchAtOrBelow;
  const c = row.byCustomer, m = row.byMechanic;
  const neverMatch = !!((c && (c.mechanicStars <= low || c.workStars <= low)) || (m && m.customerStars <= low));
  const preferred = !neverMatch && !!(c && c.mechanicStars >= cfg.preferredMinStars && c.workStars >= cfg.preferredMinStars);
  return { neverMatch, preferred, mechanicStars: c ? c.mechanicStars : null };
}

/**
 * Engine stats from the raw counters on a profile. Counters are top-level numbers
 * (ADD is atomic and needs no parent map). Below `minSamples` a rate is left
 * undefined so the engine uses its new-mechanic defaults instead of judging a
 * mechanic on one late arrival.
 */
export function deriveStats(p, minSamples = 3) {
  const n = (k) => Number(p?.[k] || 0);
  const byService = {};
  for (const [k, v] of Object.entries(p || {})) if (k.startsWith("statSvc_")) byService[k.slice(8)] = Number(v);
  return {
    rating: n("statRatingCount") >= minSamples ? Math.round((n("statRatingSum") / n("statRatingCount")) * 100) / 100 : undefined,
    ratingCount: n("statRatingCount"),
    onTimeRate: n("statArrivals") >= minSamples ? n("statOnTime") / n("statArrivals") : undefined,
    replyRate: n("statOffers") >= minSamples ? n("statReplies") / n("statOffers") : undefined,
    completed: n("statCompleted"),
    byService,
  };
}

/** Did the mechanic arrive inside the customer's window? */
export function arrivedOnTime(job, arrivedAtMs) {
  return arrivedAtMs <= Date.parse(job.windowEnd);
}

/** What one side may see of the rating row. Blind until revealed. */
export function ratingView(row, side) {
  if (!row) return { status: "not_rated" };
  const mine = side === "mechanic" ? row.byMechanic : row.byCustomer;
  const theirs = side === "mechanic" ? row.byCustomer : row.byMechanic;
  return {
    status: row.revealed ? "revealed" : mine ? "waiting_for_other_side" : "rate_now",
    mine: mine || null,
    theirs: row.revealed ? theirs || null : null,
    revealAt: row.revealAt,
  };
}
