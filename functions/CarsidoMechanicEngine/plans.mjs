/**
 * Which plan a mechanic is on right now, and what it costs: computed ONLY from
 * the versioned plans config. No price lives in code.
 *
 * Launch offer (user, Dec 20 2026): one FIXED window. Anyone who joined before it
 * ends gets Pro free until the window ends, so joining on day 1 gives the full
 * 2 months and joining later gives less ("UP TO 2 months free"). When it ends
 * nothing is charged automatically: the mechanic falls back to their chosen tier,
 * or the default (Starter), until they pick.
 */

const ms = (iso) => (iso ? Date.parse(iso) : NaN);

export function launchOfferActive(plans, now, joinedAt) {
  const o = plans?.launchOffer;
  if (!o?.enabled) return false;
  const start = ms(o.startsAt), end = ms(o.endsAt);
  if (!(now >= start && now < end)) return false;
  // Someone who joins after the window ends gets nothing; inside it, everyone does.
  const joined = joinedAt ? ms(joinedAt) : now;
  return !(joined >= end);
}

/**
 * @param profile  mechanic profile row ({ plan: { tier, seats, chosenAt }, joinedAt })
 * @param plans    { value, version } from CarsidoMechanicConfig key "plans"
 * @param now      epoch ms
 * @param jobsThisMonth  jobs the mechanic already took this calendar month
 */
export function effectivePlan(profile, plans, now, jobsThisMonth = 0) {
  const cfg = plans.value;
  const tiers = cfg.tiers || {};
  const chosen = profile?.plan?.tier && tiers[profile.plan.tier] ? profile.plan.tier : cfg.defaultTier;
  const offer = launchOfferActive(cfg, now, profile?.joinedAt);
  const tierKey = offer ? cfg.launchOffer.tier : chosen;
  const tier = tiers[tierKey];
  if (!tier) throw new Error(`plans config has no tier "${tierKey}"`);

  const seats = tierKey === "shop" ? Math.max(1, Number(profile?.plan?.seats) || 1) : 1;
  const listPrice = tierKey === "shop"
    ? (tier.perSeatMonthlyUsd ?? null) === null ? null : tier.perSeatMonthlyUsd * seats
    : tier.monthlyUsd ?? null;

  const cap = tier.jobCapPerMonth ?? null;
  const remaining = cap === null ? null : Math.max(0, cap - jobsThisMonth);

  return {
    tier: tierKey,
    label: tier.label,
    chosenTier: chosen,
    launchOffer: offer
      ? { active: true, freeUntil: cfg.launchOffer.endsAt, copy: cfg.launchOffer.copy }
      : { active: false },
    monthlyUsd: offer ? 0 : listPrice,
    listMonthlyUsd: listPrice,
    seats,
    perJobFeeUsd: offer ? 0 : (tier.perJobFeeUsd ?? null),
    jobCapPerMonth: offer ? null : cap,
    jobsThisMonth,
    jobsRemaining: offer ? null : remaining,
    atJobCap: !offer && cap !== null && remaining === 0,
    sample: !!cfg.sample,
    config: { key: "plans", version: plans.version },
  };
}

/**
 * Fee lines a customer bill SHOWS, and who pays each. Tax is always shown and
 * charged unless config explicitly absorbs it (undecided; counsel first).
 */
export function customerFeeLines(subtotalUsd, taxUsd, fees, now) {
  const cfg = fees.value;
  const a = cfg.absorb || {};
  const inWindow = a.enabled && now >= ms(a.startsAt) && now < ms(a.endsAt);
  const round = (n) => Math.round(n * 100) / 100;
  const card = round((subtotalUsd + taxUsd + (cfg.bookingFeeUsd || 0)) * (cfg.cardFeePct || 0) / 100 + (cfg.cardFeeFixedUsd || 0));
  const lines = [
    { kind: "tax", amountUsd: round(taxUsd), absorbedByCarsido: !!(inWindow && a.tax) },
    { kind: "booking_fee", amountUsd: round(cfg.bookingFeeUsd || 0), absorbedByCarsido: !!(inWindow && a.bookingFee) },
    { kind: "card_fee", amountUsd: card, absorbedByCarsido: !!(inWindow && a.cardFee) },
  ];
  // Per-job cap on what Carsido absorbs: anything above it goes back to the customer.
  let budget = inWindow && a.perJobCapUsd != null ? a.perJobCapUsd : Infinity;
  for (const l of lines) {
    if (!l.absorbedByCarsido) continue;
    if (l.amountUsd > budget) { l.absorbedByCarsido = false; continue; }
    budget -= l.amountUsd;
  }
  const customerPays = round(subtotalUsd + lines.filter((l) => !l.absorbedByCarsido).reduce((s, l) => s + l.amountUsd, 0));
  return { lines, customerPaysUsd: customerPays, sample: !!cfg.sample, config: { key: "customerFees", version: fees.version } };
}

/**
 * acknowledge-fees (Dec 26 2026): the mechanic confirmed they read the fee screen of version `version`.
 * Returns {set: {feesAcknowledgedAt, feesVersion}} or {error}. Version: 1-40 chars of [A-Za-z0-9._-].
 */
export function feesAckInput(b, now) {
  const v = typeof b?.version === "string" ? b.version.trim() : "";
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(v)) return { error: "version: a short string (1-40 letters, digits, . _ -)" };
  return { set: { feesAcknowledgedAt: new Date(now).toISOString(), feesVersion: v } };
}
