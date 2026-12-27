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
import { PAYMENTS_DEFAULT } from "./payments.mjs";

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
  // CUSTOMER SERVICE REQUESTS (Dec 24 2026, hybrid pricing): pricing "fixed" = a set
  // county-average price, booked right away; "quote" = matched mechanics send a quote.
  // consumer false = never offered in the customer request flow (roadside/tow/detailing).
  services: {
    oil_change:        { label: "Oil change",              capability: "basic_maintenance", requiresVerified: false, typicalMinutes: 45, serviceClass: "repair", standardHours: 0.5, pricing: "fixed", consumer: true },
    battery:           { label: "12V battery replacement", capability: "basic_maintenance", requiresVerified: false, typicalMinutes: 40, serviceClass: "roadside_battery", pricing: "fixed", consumer: true },
    tires:             { label: "Flat tire change (spare)", capability: "tires",            requiresVerified: false, typicalMinutes: 45, serviceClass: "roadside_tire", pricing: "quote", consumer: false },
    jump_start:        { label: "Jump start",              capability: "roadside",          requiresVerified: false, typicalMinutes: 20, serviceClass: "roadside_basic", pricing: "quote", consumer: false },
    fuel_delivery:     { label: "Fuel delivery",           capability: "roadside",          requiresVerified: false, typicalMinutes: 20, serviceClass: "roadside_basic", pricing: "quote", consumer: false },
    tow:               { label: "Tow",                     capability: "tow",               requiresVerified: false, typicalMinutes: 60, serviceClass: "tow", pricing: "quote", consumer: false },
    detailing:         { label: "Detailing",               capability: "detailing",         requiresVerified: false, typicalMinutes: 120, serviceClass: "detailing", pricing: "quote", consumer: false },
    brakes:            { label: "Brakes",                  capability: "brakes",            requiresVerified: true,  typicalMinutes: 90, serviceClass: "repair", standardHours: 1.5, pricing: "fixed", consumer: true },
    diagnostics:       { label: "Check engine light diagnosis", capability: "diagnostics",  requiresVerified: true,  typicalMinutes: 60, serviceClass: "repair", standardHours: 1.0, pricing: "quote", consumer: true },
    electrical:        { label: "Electrical",              capability: "electrical",        requiresVerified: true,  typicalMinutes: 90, serviceClass: "repair", standardHours: 1.5, pricing: "quote", consumer: true },
    ac_recharge:       { label: "A/C recharge",            capability: "ac",                requiresVerified: true,  typicalMinutes: 60, serviceClass: "ac", standardHours: 1.0, pricing: "fixed", consumer: true },
    ev_high_voltage:   { label: "EV high-voltage",         capability: "ev_high_voltage",   requiresVerified: true,  typicalMinutes: 120, vehicleTypes: ["ev"], serviceClass: "repair", pricing: "quote", consumer: true },
    pre_purchase_inspection: { label: "Pre-purchase inspection", capability: "inspection", requiresVerified: true, typicalMinutes: 75, serviceClass: "repair", standardHours: 1.0, pricing: "fixed", consumer: true },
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
    // Dec 27 2026 (owner): "We will need a profile photo going forward, so the customers know
    // what the mechanic looks like." true = an APPROVED profile photo is needed to switch on
    // taking jobs, accept an offer or send a quote (409 profile_photo_required). A config row
    // without this key counts as true; set false per environment to turn the gate off.
    profilePhotoRequiredToTakeJobs: true,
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

  // ── $25 SERVICE VOUCHER (user, Dec 24 2026) ──────────────────────────────
  // Carsido-funded: the mechanic is paid in full, it is never taken from their earnings.
  // One per customer ever, any catalog service, minimum spend before the voucher,
  // expires N days after the claim. Reserved at booking, released on cancel, redeemed on
  // completion. OFF by default: dev turns it on with a config version until the terms
  // are confirmed (staging/prod keep enabled:false).
  voucher: {
    enabled: false,
    campaignId: "service-25-2027",
    amount: 25,
    minSpend: 50,
    expiresDays: 180,
    fundedBy: "carsido",
  },

  // ── CUSTOMER SERVICE REQUESTS (Dec 24 2026) ──────────────────────────────
  // Hybrid: instant (fixed price, existing book/dispatch) or quote (fan-out to matched
  // mechanics). Timers and limits here, never in code.
  serviceRequests: {
    quoteResponseHours: 24,     // mechanics have this long to quote (capped at the window start)
    quoteValidHours: 48,        // a sent quote can be accepted for this long
    maxQuoteInvites: 5,         // matched mechanics asked to quote
    maxQuoteLines: 20,
    maxQuoteLineUsd: 20000,
    quoteMaxWindowDays: 7,      // a quote request may offer a window up to this long
    quoteMatchService: "diagnostics", // what a symptom / "other" request is matched on
    emails: true,               // quote_ready / booked / completed emails to the customer
  },

  // ── ROUND 3, backend B (user decisions 6-12, Dec 24 2026) ────────────────
  // Cancellation: free until freeUntilHours before the start. Inside it a customer cancel or
  // no-show costs max(lateFeeMinUsd, lateFeePct% of the estimate subtotal), charged on the
  // mechanic's account (backend A); a customer late reschedule is an offense with no fee; a
  // mechanic late cancel / no-show is a mechanic offense and the customer is re-dispatched.
  // noShowGraceMinutes: how long the mechanic waits at the car before "no-show" (and how long
  // after the start a mechanic who never left counts as a no-show).
  cancellationPolicy: { freeUntilHours: 24, lateFeePct: 50, lateFeeMinUsd: 25, noShowGraceMinutes: 15 },
  // Offenders: rolling window; warn at the listed counts; block (customer) / pause (mechanic)
  // at blockAt until staff lift it with a note. `customer` / `mechanic` override per side.
  offenderPolicy: { windowDays: 90, warnAt: [1, 2], blockAt: 3, customer: {}, mechanic: {} },
  // Reminders before the start (minutes), email + push to both sides.
  reminders: { offsetsMinutes: [1440, 120], email: true, push: true },
  // Live location: the customer sees the mechanic from visibleMinutesBefore the start until
  // arrival; positions expire after positionTtlMinutes and are never kept after the job.
  liveLocation: { visibleMinutesBefore: 20, positionTtlMinutes: 120 },
  // Round 3 payments (backend A): Stripe Connect direct charges. Seeded OFF; dev enables it (payments.mjs).
  payments: PAYMENTS_DEFAULT,

  // ── SERVICE COVERAGE (user, Dec 23 2026) ─────────────────────────────────
  // Where the CONSUMER mobile-mechanic service is shown. The mechanic app is live
  // everywhere; customers only see booking where coverage is on. ALL OFF by default:
  // staff switch the master and each region on in the internal tool (versioned).
  // A state is ONE `state` region, or split into `metro` regions (Census CBSA
  // counties, from countyRates.json) plus exactly one `rest` region. Rules: validate.mjs;
  // decision: coverage.mjs. Regenerate the metro county lists from the CBSA codes if
  // countyRates.json is refreshed (CBSA delineations change every few years).
  serviceCoverage: {
    consumerEnabled: false,
    regions: [
      { id: "al", state: "AL", type: "state", name: "Alabama", enabled: false },
      { id: "ak", state: "AK", type: "state", name: "Alaska", enabled: false },
      { id: "az-phoenix", state: "AZ", type: "metro", name: "Phoenix", cbsas: ["38060"], counties: ["04013", "04021"], enabled: false },
      { id: "az-rest", state: "AZ", type: "rest", name: "Rest of Arizona", enabled: false },
      { id: "ar", state: "AR", type: "state", name: "Arkansas", enabled: false },
      { id: "ca-bay-area", state: "CA", type: "metro", name: "Bay Area", cbsas: ["41860", "41940", "42220", "46700", "34900"], counties: ["06001", "06013", "06041", "06055", "06069", "06075", "06081", "06085", "06095", "06097"], enabled: false },
      { id: "ca-la-oc", state: "CA", type: "metro", name: "Los Angeles / Orange County", cbsas: ["31080"], counties: ["06037", "06059"], enabled: false },
      { id: "ca-san-diego", state: "CA", type: "metro", name: "San Diego", cbsas: ["41740"], counties: ["06073"], enabled: false },
      { id: "ca-sacramento", state: "CA", type: "metro", name: "Sacramento", cbsas: ["40900"], counties: ["06017", "06061", "06067", "06113"], enabled: false },
      { id: "ca-inland-empire", state: "CA", type: "metro", name: "Inland Empire", cbsas: ["40140"], counties: ["06065", "06071"], enabled: false },
      { id: "ca-rest", state: "CA", type: "rest", name: "Rest of California", enabled: false },
      { id: "co", state: "CO", type: "state", name: "Colorado", enabled: false },
      { id: "ct", state: "CT", type: "state", name: "Connecticut", enabled: false },
      { id: "de", state: "DE", type: "state", name: "Delaware", enabled: false },
      { id: "dc", state: "DC", type: "state", name: "District of Columbia", enabled: false },
      { id: "fl-miami", state: "FL", type: "metro", name: "Miami", cbsas: ["33100"], counties: ["12011", "12086", "12099"], enabled: false },
      { id: "fl-tampa", state: "FL", type: "metro", name: "Tampa", cbsas: ["45300"], counties: ["12053", "12057", "12101", "12103"], enabled: false },
      { id: "fl-orlando", state: "FL", type: "metro", name: "Orlando", cbsas: ["36740"], counties: ["12069", "12095", "12097", "12117"], enabled: false },
      { id: "fl-jacksonville", state: "FL", type: "metro", name: "Jacksonville", cbsas: ["27260"], counties: ["12003", "12019", "12031", "12089", "12109"], enabled: false },
      { id: "fl-rest", state: "FL", type: "rest", name: "Rest of Florida", enabled: false },
      { id: "ga-atlanta", state: "GA", type: "metro", name: "Atlanta", cbsas: ["12060"], counties: ["13013", "13015", "13035", "13045", "13057", "13063", "13067", "13077", "13085", "13089", "13097", "13113", "13117", "13121", "13135", "13143", "13149", "13151", "13159", "13187", "13199", "13211", "13217", "13223", "13227", "13231", "13247", "13255", "13297"], enabled: false },
      { id: "ga-rest", state: "GA", type: "rest", name: "Rest of Georgia", enabled: false },
      { id: "hi", state: "HI", type: "state", name: "Hawaii", enabled: false },
      { id: "id", state: "ID", type: "state", name: "Idaho", enabled: false },
      { id: "il-chicago", state: "IL", type: "metro", name: "Chicago", cbsas: ["16980"], counties: ["17031", "17037", "17043", "17063", "17089", "17093", "17097", "17111", "17197"], enabled: false },
      { id: "il-rest", state: "IL", type: "rest", name: "Rest of Illinois", enabled: false },
      { id: "in", state: "IN", type: "state", name: "Indiana", enabled: false },
      { id: "ia", state: "IA", type: "state", name: "Iowa", enabled: false },
      { id: "ks", state: "KS", type: "state", name: "Kansas", enabled: false },
      { id: "ky", state: "KY", type: "state", name: "Kentucky", enabled: false },
      { id: "la", state: "LA", type: "state", name: "Louisiana", enabled: false },
      { id: "me", state: "ME", type: "state", name: "Maine", enabled: false },
      { id: "md", state: "MD", type: "state", name: "Maryland", enabled: false },
      { id: "ma", state: "MA", type: "state", name: "Massachusetts", enabled: false },
      { id: "mi", state: "MI", type: "state", name: "Michigan", enabled: false },
      { id: "mn", state: "MN", type: "state", name: "Minnesota", enabled: false },
      { id: "ms", state: "MS", type: "state", name: "Mississippi", enabled: false },
      { id: "mo", state: "MO", type: "state", name: "Missouri", enabled: false },
      { id: "mt", state: "MT", type: "state", name: "Montana", enabled: false },
      { id: "ne", state: "NE", type: "state", name: "Nebraska", enabled: false },
      { id: "nv", state: "NV", type: "state", name: "Nevada", enabled: false },
      { id: "nh", state: "NH", type: "state", name: "New Hampshire", enabled: false },
      { id: "nj", state: "NJ", type: "state", name: "New Jersey", enabled: false },
      { id: "nm", state: "NM", type: "state", name: "New Mexico", enabled: false },
      { id: "ny-nyc", state: "NY", type: "metro", name: "New York City area", cbsas: ["35620"], counties: ["36005", "36047", "36059", "36061", "36079", "36081", "36085", "36087", "36103", "36119"], enabled: false },
      { id: "ny-rest", state: "NY", type: "rest", name: "Rest of New York", enabled: false },
      { id: "nc", state: "NC", type: "state", name: "North Carolina", enabled: false },
      { id: "nd", state: "ND", type: "state", name: "North Dakota", enabled: false },
      { id: "oh", state: "OH", type: "state", name: "Ohio", enabled: false },
      { id: "ok", state: "OK", type: "state", name: "Oklahoma", enabled: false },
      { id: "or", state: "OR", type: "state", name: "Oregon", enabled: false },
      { id: "pa-philadelphia", state: "PA", type: "metro", name: "Philadelphia", cbsas: ["37980"], counties: ["42017", "42029", "42045", "42091", "42101"], enabled: false },
      { id: "pa-pittsburgh", state: "PA", type: "metro", name: "Pittsburgh", cbsas: ["38300"], counties: ["42003", "42005", "42007", "42019", "42051", "42073", "42125", "42129"], enabled: false },
      { id: "pa-rest", state: "PA", type: "rest", name: "Rest of Pennsylvania", enabled: false },
      { id: "ri", state: "RI", type: "state", name: "Rhode Island", enabled: false },
      { id: "sc", state: "SC", type: "state", name: "South Carolina", enabled: false },
      { id: "sd", state: "SD", type: "state", name: "South Dakota", enabled: false },
      { id: "tn", state: "TN", type: "state", name: "Tennessee", enabled: false },
      { id: "tx-houston", state: "TX", type: "metro", name: "Houston", cbsas: ["26420"], counties: ["48015", "48039", "48071", "48157", "48167", "48201", "48291", "48339", "48407", "48473"], enabled: false },
      { id: "tx-dfw", state: "TX", type: "metro", name: "Dallas–Fort Worth", cbsas: ["19100"], counties: ["48085", "48113", "48121", "48139", "48231", "48251", "48257", "48367", "48397", "48439", "48497"], enabled: false },
      { id: "tx-austin", state: "TX", type: "metro", name: "Austin", cbsas: ["12420"], counties: ["48021", "48055", "48209", "48453", "48491"], enabled: false },
      { id: "tx-san-antonio", state: "TX", type: "metro", name: "San Antonio", cbsas: ["41700"], counties: ["48013", "48019", "48029", "48091", "48187", "48259", "48325", "48493"], enabled: false },
      { id: "tx-rest", state: "TX", type: "rest", name: "Rest of Texas", enabled: false },
      { id: "ut", state: "UT", type: "state", name: "Utah", enabled: false },
      { id: "vt", state: "VT", type: "state", name: "Vermont", enabled: false },
      { id: "va", state: "VA", type: "state", name: "Virginia", enabled: false },
      { id: "wa-seattle", state: "WA", type: "metro", name: "Seattle", cbsas: ["42660"], counties: ["53033", "53053", "53061"], enabled: false },
      { id: "wa-rest", state: "WA", type: "rest", name: "Rest of Washington", enabled: false },
      { id: "wv", state: "WV", type: "state", name: "West Virginia", enabled: false },
      { id: "wi", state: "WI", type: "state", name: "Wisconsin", enabled: false },
      { id: "wy", state: "WY", type: "state", name: "Wyoming", enabled: false },
    ],
  },
};

export const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG);
