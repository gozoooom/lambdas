/**
 * Seed values for CarsidoMechanicConfig_{env}.
 *
 * NOTHING IN HERE IS READ AT REQUEST TIME AS A PRICE. These are only the values
 * `lib/mechanic-config.sh seed` writes as version 1 when a config key does not
 * exist yet. After that, the table is the only source: staff change a price by
 * writing a new version, never by deploying code. Every quote and every bill
 * records the {configKey, version} it was computed from, so a price change never
 * rewrites what someone was already charged.
 *
 * Prices, the Starter job cap and the per-job fee are NOT DECIDED (Dec 20 2026).
 * The numbers below are SAMPLES so dev can be exercised end to end; `sample:true`
 * makes every API response say so, and the app shows "price not final".
 */
export const DEFAULT_CONFIG = {
  plans: {
    sample: true,
    currency: "USD",
    tiers: {
      starter: {
        label: "Starter",
        monthlyUsd: 0,
        jobCapPerMonth: 10,        // SAMPLE: jobs a non-subscriber can take per calendar month
        perJobFeeUsd: 5,           // SAMPLE: flat fee per job, never a percentage
        features: ["Job requests", "Calendar", "Invoices"],
      },
      pro: {
        label: "Pro",
        monthlyUsd: 49,            // SAMPLE
        jobCapPerMonth: null,      // null = unlimited
        perJobFeeUsd: 0,
        features: ["Unlimited jobs", "No per-job fee", "Full AI job card", "Calendar sync"],
      },
      shop: {
        label: "Shop",
        perSeatMonthlyUsd: 39,     // SAMPLE
        jobCapPerMonth: null,
        perJobFeeUsd: 0,
        features: ["Everything in Pro", "Team calendar", "Dispatch", "Reports"],
      },
    },
    defaultTier: "starter",
    // ONE fixed launch window (user, Dec 20): join on day 1 = the full 2 months of
    // Pro free; join later = less. Copy must say "UP TO 2 months free".
    // No auto-charge when it ends: the mechanic picks Starter or Pro.
    launchOffer: {
      enabled: true,
      tier: "pro",
      startsAt: "2027-01-05T00:00:00Z", // SAMPLE dates
      endsAt: "2027-03-05T00:00:00Z",
      copy: "Up to 2 months of Pro free",
    },
    // Pro gets a TIE-BREAKER only, after capability, on-time and preferred-mechanic rules.
    proMatchTieBreaker: true,
  },

  customerFees: {
    sample: true,
    // Bills always SHOW these lines; `absorbedByCarsido` decides who pays.
    cardFeePct: 2.9,
    cardFeeFixedUsd: 0.3,
    bookingFeeUsd: 3,
    absorb: {
      enabled: true,
      startsAt: "2027-01-05T00:00:00Z",
      endsAt: "2027-03-05T00:00:00Z",
      cardFee: true,
      bookingFee: true,
      tax: false, // Not decided. Some states restrict "we pay the tax"; CPA/counsel first.
      perJobCapUsd: 25,     // fraud guard: absorbed fees invite fake jobs
      monthlyBudgetUsd: 2000,
    },
  },

  engine: {
    confirmTimeoutMinutes: 30,     // confirm mode: then the request moves to the next mechanic
    maxOfferRounds: 5,             // mechanics tried per request before it is marked no_match
    minWindowMinutes: 30,          // shortest arrival window a customer may pick
    maxWindowHours: 8,             // longest arrival window
    maxDaysAhead: 30,              // how far ahead a booking may be
    liveMapLeadMinutes: 10,        // customer sees the live map from N min before the appointment
    onTimeMarginMinutes: 10,       // must reach the window with this much to spare
    noLocationExtraMarginMinutes: 20, // mechanic declined location: match from home base, bigger margin
    locationFreshMinutes: 10,      // an older ping is ignored (location is only shared while the app is open)
    defaultGapMinutes: 15,
    defaultDailyJobLimit: 6,
    defaultServiceRadiusMiles: 20,
    // Drive time. "estimate" = straight line x roadFactor at avgSpeedMph. Traffic-aware
    // routing plugs in here once a maps key exists (GOOGLE_MAPS_API_KEY is unset everywhere).
    driveTime: { provider: "estimate", avgSpeedMph: 25, roadFactor: 1.35, minMinutes: 5 },
    arrivalBucketMinutes: 15,      // arrivals inside one bucket count as a tie, so later rules decide
    maxCandidates: 5,
    neverMatchAtOrBelowRating: 2,  // a rating of 2 or less from either side = never matched again
    // A new mechanic with no history ranks as if they had these, so they are not buried.
    newMechanicDefaults: { rating: 4.5, onTimeRate: 0.9, replyRate: 0.9 },
    // Fixed, explainable ranking at launch: compared in this order.
    rankingOrder: [
      "preferred",
      "earliestArrival",
      "extraDrive",
      "serviceHistory",
      "serviceSkill",
      "rating",
      "onTimeRate",
      "replyRate",
      "fairShare",
      "proTieBreaker",
    ],
  },

  // Two-way quick ratings (user, Dec 20 2026). Blind until both rate or the window ends.
  ratings: {
    revealAfterDays: 7,
    neverMatchAtOrBelow: 2,     // either side gives this or less = that pair is never matched again
    preferredMinStars: 5,       // customer gives the mechanic AND the work at least this = preferred mechanic
    tags: {
      aboutMechanic: {
        positive: ["On time", "Explained clearly", "Fair price", "Clean work", "Friendly"],
        negative: ["Late", "Unclear about cost", "Left a mess", "Problem not fixed", "Rude"],
      },
      aboutCustomer: {
        positive: ["Car was ready", "Easy to find", "Clear about the problem", "Friendly"],
        negative: ["No-show", "Car not accessible", "Changed the job on site", "Rude", "Unsafe spot"],
      },
    },
  },

  // Each catalog service names the capability it needs. Safety-critical work needs a
  // VERIFIED capability; claimed is enough for detailing, basic maintenance and tires.
  services: {
    oil_change:        { label: "Oil change",              capability: "basic_maintenance", requiresVerified: false, typicalMinutes: 45 },
    battery:           { label: "Battery replacement",     capability: "basic_maintenance", requiresVerified: false, typicalMinutes: 40 },
    tires:             { label: "Tire service",            capability: "tires",             requiresVerified: false, typicalMinutes: 60 },
    detailing:         { label: "Detailing",               capability: "detailing",         requiresVerified: false, typicalMinutes: 120 },
    brakes:            { label: "Brakes",                  capability: "brakes",            requiresVerified: true,  typicalMinutes: 90 },
    diagnostics:       { label: "Diagnostics",             capability: "diagnostics",       requiresVerified: true,  typicalMinutes: 60 },
    electrical:        { label: "Electrical",              capability: "electrical",        requiresVerified: true,  typicalMinutes: 90 },
    ev_high_voltage:   { label: "EV high-voltage",         capability: "ev_high_voltage",   requiresVerified: true,  typicalMinutes: 120, vehicleTypes: ["ev"] },
    pre_purchase_inspection: { label: "Pre-purchase inspection", capability: "inspection", requiresVerified: true, typicalMinutes: 75 },
  },
};

export const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG);
