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
  // serviceClass = the STATE-LAW gate (stateRules); capability = the SKILL gate. A job
  // needs both. standardHours = Carsido's standard time for the default price
  // (localPricing); roadside services are flat-priced there instead.
  services: {
    oil_change:        { label: "Oil change",              capability: "basic_maintenance", requiresVerified: false, typicalMinutes: 45, serviceClass: "repair", standardHours: 0.5 },
    battery:           { label: "12V battery replacement", capability: "basic_maintenance", requiresVerified: false, typicalMinutes: 40, serviceClass: "roadside_battery" },
    tires:             { label: "Flat tire change (spare)", capability: "tires",            requiresVerified: false, typicalMinutes: 45, serviceClass: "roadside_tire" },
    jump_start:        { label: "Jump start",              capability: "roadside",          requiresVerified: false, typicalMinutes: 20, serviceClass: "roadside_basic" },
    fuel_delivery:     { label: "Fuel delivery",           capability: "roadside",          requiresVerified: false, typicalMinutes: 20, serviceClass: "roadside_basic" },
    tow:               { label: "Tow",                     capability: "tow",               requiresVerified: false, typicalMinutes: 60, serviceClass: "tow" },
    detailing:         { label: "Detailing",               capability: "detailing",         requiresVerified: false, typicalMinutes: 120, serviceClass: "detailing" },
    brakes:            { label: "Brakes",                  capability: "brakes",            requiresVerified: true,  typicalMinutes: 90, serviceClass: "repair", standardHours: 1.5 },
    diagnostics:       { label: "Check engine light diagnosis", capability: "diagnostics",  requiresVerified: true,  typicalMinutes: 60, serviceClass: "repair", standardHours: 1.0 },
    electrical:        { label: "Electrical",              capability: "electrical",        requiresVerified: true,  typicalMinutes: 90, serviceClass: "repair", standardHours: 1.5 },
    ac_recharge:       { label: "A/C recharge",            capability: "ac",                requiresVerified: true,  typicalMinutes: 60, serviceClass: "ac", standardHours: 1.0 },
    ev_high_voltage:   { label: "EV high-voltage",         capability: "ev_high_voltage",   requiresVerified: true,  typicalMinutes: 120, vehicleTypes: ["ev"], serviceClass: "repair" },
    pre_purchase_inspection: { label: "Pre-purchase inspection", capability: "inspection", requiresVerified: true, typicalMinutes: 75, serviceClass: "repair", standardHours: 1.0 },
  },

  // ── STATE RULES (user, Dec 23 2026: "follow the state regulation") ─────────
  // Source: Downloads/Carsido-mechanic-onboarding/Mobile_Mechanic_State_Licensing_Rules.md
  // sections 1-7. Where the research says "verify", the rule is the CAUTIOUS one
  // (needs the state registration) until counsel confirms. See class-rule syntax in
  // onboarding.mjs. licenseState = activation counts at the verified license (else at
  // the first paid job). Every class needs a clear background check.
  stateRules: {
    reviewedAt: "2026-12-23",
    pendingCounsel: ["CA platform ARD for Carsido (AB 1263)", "FL roadside tire/battery", "CT repair", "NV roadside tire/battery",
      "HI battery", "MI tire change", "tow license states", "background-check disqualifiers"],
    backgroundCheckRequiredFor: ["tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery", "repair", "ac"],
    // Group D (no statewide repair license, 40 states + DC): Carsido's own baseline.
    defaultRule: {
      group: "D", licenseState: false,
      classes: {
        tow: {}, detailing: {}, roadside_basic: {}, roadside_tire: {}, roadside_battery: {},
        repair: { anyOf: ["ase", "trade_diploma", "oem_cert"] },
      },
    },
    // Applies in every state unless the state overrides the class.
    allStates: { ac: { allOf: ["epa609"], plusClass: "repair" } },
    states: {
      // Group A: the state certifies the individual mechanic.
      MI: { group: "A", licenseState: true, notes: "Mechanic certification per category + facility registration (Act 300 of 1974).",
        classes: { repair: { allOf: ["state_mechanic_cert", "state_facility_registration"] },
          roadside_tire: { allOf: ["state_facility_registration"] }, roadside_battery: { allOf: ["state_facility_registration"] } } },
      HI: { group: "A", licenseState: true, notes: "Motor vehicle mechanic certificate (HRS 437B). Tire change exempt; battery pending verification.",
        classes: { repair: { allOf: ["state_mechanic_cert"] }, roadside_battery: { allOf: ["state_mechanic_cert"] } } },
      // Group B: the state registers the repair business (covers mobile).
      CA: { group: "B", licenseState: true, notes: "BAR ARD registration; one per vehicle for mobile; ads must show BAR name, ARD # and phone. Tire/12V battery are minor services (B&P 9880.1(e)).",
        classes: { repair: { allOf: ["state_repair_registration"] } } },
      NY: { group: "B", licenseState: true, notes: "DMV repair shop registration. Minor-service exemption only if the business does solely minor work (VTL 398-b).",
        classes: { repair: { allOf: ["state_repair_registration"] } } },
      FL: { group: "B", licenseState: true, notes: "FDACS registration, or a signed solo-mechanic statement, plus county business license. Roadside tire/battery pending verification.",
        classes: { repair: { allOf: ["county_business_license"], anyOf: ["state_repair_registration", "fl_solo_statement"] },
          roadside_tire: { allOf: ["county_business_license"], anyOf: ["state_repair_registration", "fl_solo_statement"] },
          roadside_battery: { allOf: ["county_business_license"], anyOf: ["state_repair_registration", "fl_solo_statement"] } } },
      CT: { group: "B", licenseState: false, notes: "Roadside, tow and detailing only until counsel confirms (user, Dec 23 2026).",
        classes: { repair: null, ac: null } },
      NV: { group: "B", licenseState: true, notes: "Garage registration. Roadside tire/battery pending verification.",
        classes: { repair: { allOf: ["state_repair_registration"] },
          roadside_tire: { allOf: ["state_repair_registration"] }, roadside_battery: { allOf: ["state_repair_registration"] } } },
      // Group C: body/collision license only; mechanical work uses Carsido's baseline.
      NJ: { group: "C", licenseState: false }, MA: { group: "C", licenseState: false }, RI: { group: "C", licenseState: false },
      // Tow: a license only where the state requires one (counsel fills this list).
      TX: { group: "D", licenseState: false, notes: "TDLR tow truck permit + operator license.", classes: { tow: { allOf: ["tow_license"] } } },
    },
  },

  // What each credential type asks for, and how staff check it.
  credentials: {
    maxFileMb: 10,
    fileTypes: ["image/jpeg", "image/png", "image/heic", "application/pdf"],
    expiryReminderDays: [30, 7],
    types: {
      state_repair_registration: { label: "State repair business registration", needsNumber: true, needsExpiry: true, needsFile: true,
        byState: {
          CA: { label: "BAR Automotive Repair Dealer (ARD) registration", badge: "BAR registered", lookupUrl: "https://search.dca.ca.gov/" },
          NY: { label: "NY DMV repair shop registration", badge: "NY DMV registered", lookupUrl: "https://dmv.ny.gov/business/repair-shop-search" },
          FL: { label: "FDACS motor vehicle repair registration", badge: "FL registered", lookupUrl: "https://csapp.fdacs.gov/cspublicapp/businesssearch/businesssearch.aspx" },
          CT: { label: "CT DMV repairer license", badge: "CT licensed" },
          NV: { label: "NV DMV garage registration", badge: "NV registered" },
        } },
      state_mechanic_cert: { label: "State mechanic certification", needsNumber: true, needsExpiry: true, needsFile: true,
        byState: { MI: { label: "Michigan mechanic certification", badge: "MI certified" }, HI: { label: "Hawaii motor vehicle mechanic certificate", badge: "HI certified" } } },
      state_facility_registration: { label: "Michigan repair facility registration", needsNumber: true, needsExpiry: true, needsFile: true },
      county_business_license: { label: "County business license or local business tax receipt", needsNumber: true, needsExpiry: true, needsFile: true },
      fl_solo_statement: { label: "Signed statement: I work alone, with no employees", attestation: true,
        text: "I perform motor vehicle repair by myself, with no employees, and I will register with FDACS before hiring anyone." },
      ase: { label: "ASE certification", needsNumber: true, needsExpiry: true, needsFile: true, needsAreas: true,
        areas: ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "G1", "L1", "L2", "L3", "L4", "xEV"] },
      trade_diploma: { label: "Automotive trade school diploma or certificate", needsFile: true, needsSchool: true },
      oem_cert: { label: "Manufacturer (OEM) training certificate", needsFile: true, needsSchool: true },
      epa609: { label: "EPA Section 609 certification (A/C)", needsNumber: true, needsFile: true },
      tow_license: { label: "Tow operator license or permit", needsNumber: true, needsExpiry: true, needsFile: true },
    },
    // When staff verify an ASE credential, these capabilities become verified too.
    aseAreaCapabilities: { G1: ["basic_maintenance"], A5: ["brakes"], A6: ["electrical"], A7: ["ac"], A8: ["diagnostics"], L1: ["diagnostics"], L3: ["ev_high_voltage"], xEV: ["ev_high_voltage"] },
  },

  // ── IDENTITY (user, Dec 23 2026) ─────────────────────────────────────────
  // Every mechanic goes through Carsido's KYC (ZoooomKycRun: license read + barcode
  // cross-check + liveness + face match + sanctions screen). Skipping is allowed, but
  // then no job class opens, the activation bonus never reserves, and no reward pays.
  // The verified name is checked against the name on every credential; the profile
  // photo is checked against the face from the ID check, so nobody can pose as someone else.
  identity: {
    requiredForClasses: ["tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery", "repair", "ac"],
    kycFlowType: "buyer",
    photo: { passSimilarity: 90, reviewSimilarity: 80, maxMb: 8, blockSunglasses: true, fileTypes: ["image/jpeg", "image/png", "image/heic"] },
  },

  // ── LEVELS (badges + tiers) — PROPOSED Dec 23 2026, pending the user's OK ──
  // Earned, never bought. Recomputed on every credential/background/rating/job change.
  levels: {
    sample: true,
    order: ["new", "verified", "trusted", "top_pro"],
    defs: {
      new:      { label: "New", requires: {} },
      verified: { label: "Verified", requires: { identityVerified: true, backgroundCheckClear: true, verifiedCredential: true } },
      trusted:  { label: "Trusted", requires: { identityVerified: true, backgroundCheckClear: true, verifiedCredential: true, minCompletedJobs: 10, minRatings: 5,
        minRating: 4.6, minOnTimeRate: 0.9, minDaysOnPlatform: 60, noOpenComplaints: true } },
      top_pro:  { label: "Top Pro", requires: { identityVerified: true, backgroundCheckClear: true, verifiedCredential: true, minCompletedJobs: 50, minRatings: 20,
        minRating: 4.8, minOnTimeRate: 0.95, minDaysOnPlatform: 180, noOpenComplaints: true, noComplaintsWithinDays: 180 } },
    },
    benefits: {
      new: ["Tow, detailing and roadside jobs your state allows"],
      verified: ["Repair jobs your state allows", "Shown to customers with your badges", "Referral, purchase and financing rewards"],
      trusted: ["Trusted badge", "Ahead of New and Verified mechanics when everything else is equal"],
      top_pro: ["Top Pro badge", "First look at jobs near you", "State license or registration renewal fee reimbursed once a year"],
    },
    rewardsMinLevel: "verified",
  },

  // ── $20 ACTIVATION BONUS (user, Dec 23 2026) ─────────────────────────────
  // Nationwide. The first 50 mechanics who sign up, or sign-ups through Jan 31 2027,
  // whichever comes first. Reserved at sign-up; a forfeited spot goes back to the
  // pool while sign-ups are open. Issued by hand as a Tremendous gift card from the
  // #mechanic-rewards Slack alert.
  activation: {
    enabled: true,
    campaignId: "mobile-2027",
    amountUsd: 20,
    spotLimit: 50,
    startsAt: "2026-12-23T00:00:00-08:00",
    signupEndsAt: "2027-01-31T23:59:59.999-08:00",
    earnWithinDays: 183,
    forfeitBelowStars: 3,
    forfeitComplaintKinds: ["safety", "fraud"],
    requireBackgroundCheck: true,
  },

  // ── LOCAL-AVERAGE PRICING (user, Dec 23 2026) ────────────────────────────
  // Data: countyRates.json (BLS OEWS May 2025). Same steps as build_rates.py.
  localPricing: {
    dataYear: "BLS OEWS May 2025",
    model: { intercept: 36.53, slope: 2.299 },
    roundingDollars: 5,
    rateFloor: 55,
    rateCeiling: 150,
    typicalRange: { lowPct: 85, highPct: 120 },
    ruralDiscount: { pct: 10, areaTypes: ["Rural", "Micropolitan"] },
    metroOverrides: { "35620": { rate: 115, label: "New York City metro" } },
    tripFee: { baseUsd: 25, includedMiles: 15, perMileBeyondUsd: 1.5 },
    minimumBillableHours: 0.5,
    roadsideFlatUsd: { jump_start: 65, fuel_delivery: 65, tires: 75, battery: 85 },
    specialtyPremiumPerHourUsd: { ev_or_hybrid: 20, european: 20, diesel: 20 },
    ownDataSwitch: { minCompletedJobsPerCountyService: 20, blend: "weight = n/(n+min)" },
  },
};

export const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG);
