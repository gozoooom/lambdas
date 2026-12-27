/**
 * Customer service requests (Dec 24 2026, HYBRID pricing). Pure rules, no I/O, unit-tested.
 * Contract: REQUESTS-CONTRACT.md (consumer web + mechanic app build against it).
 *
 *   instant  every selected service is pricing:"fixed" in config, the county price exists,
 *            and the customer used expert mode -> county-average price, booked through the
 *            existing book/dispatch (dispatch.mjs).
 *   quote    anything else (guided/symptom, diagnostics, "other") -> matched mechanics are
 *            asked to quote; the customer accepts one quote -> booked through the same
 *            TransactWrite (no double-booking).
 *
 * The server always prices from config; a client amount is never read. Money is in
 * dollars rounded to cents.
 */
import { createHash } from "node:crypto";
import { defaultRate, servicePrice } from "./pricing.mjs";

export const OTHER = "other";
const cents = (x) => Math.round(x * 100) / 100;
const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : undefined);
const strList = (v, maxItems, maxLen) => (Array.isArray(v) ? v.map((x) => str(x, maxLen)).filter(Boolean).slice(0, maxItems) : []);

/** Deterministic request id: a retried submit with the same key lands on the same row. */
export const requestIdFor = (customerUserId, idempotencyKey) =>
  `srq_${createHash("sha256").update(`${customerUserId}|${idempotencyKey}`).digest("hex").slice(0, 32)}`;

/** Deterministic service-record id: a repeated completion can never write a second record. */
export const serviceRecordIdFor = (jobId) => {
  const h = createHash("sha256").update(`carsido-service-record|${jobId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** Service keys a customer may pick (config `services.<key>.consumer`), plus "other". */
export function consumerServices(services) {
  return Object.entries(services || {}).filter(([, s]) => s.consumer === true).map(([k]) => k);
}

/**
 * instant | quote, and why. Instant only if EVERY selected service is fixed, a county price
 * exists, and the customer used expert mode (guided = describe a symptom = quote).
 */
export function pricingMode({ serviceTypes, mode = "expert", countyKnown }, services) {
  const keys = serviceTypes || [];
  if (mode !== "expert") return { mode: "quote", reason: "guided" };
  if (!keys.length) return { mode: "quote", reason: "no_catalog_service" };
  for (const k of keys) {
    if (k === OTHER || !services[k]) return { mode: "quote", reason: "other" };
    if (services[k].pricing !== "fixed") return { mode: "quote", reason: `quote_service:${k}` };
  }
  if (!countyKnown) return { mode: "quote", reason: "no_county_price" };
  return { mode: "instant" };
}

/**
 * The county-average price for fixed services. One trip fee for the visit (roadside flat
 * prices include travel). Lines before the voucher; the voucher line is added by applyVoucher.
 */
export function priceInstant(serviceTypes, services, county, lp) {
  const rate = defaultRate(county, lp).hourlyRate;
  const lines = [];
  let trip = 0;
  for (const k of serviceTypes) {
    const p = servicePrice(k, services[k], rate, lp);
    if (p.kind === "flat") lines.push({ label: `${services[k].label} (travel included)`, kind: "labor", amount: cents(p.flatUsd), serviceType: k });
    else if (p.kind === "hourly") { lines.push({ label: services[k].label, kind: "labor", amount: cents(p.laborUsd), serviceType: k }); trip = Math.max(trip, p.tripFeeUsd); }
    else return null; // no standard time: cannot be fixed-priced
  }
  if (trip > 0) lines.push({ label: "Trip fee", kind: "trip", amount: cents(trip) });
  const subtotal = cents(lines.reduce((s, l) => s + l.amount, 0));
  return { lines, subtotal, hourlyRate: rate };
}

// ── voucher ($25, Carsido-funded) ───────────────────────────────────────────
/** Customer-facing status of a voucher row (or none). Expiry is derived, never stored. */
export function voucherStatus(row, now) {
  if (!row) return "none";
  if (row.status === "redeemed") return "redeemed";
  if (row.status === "reserved") return "reserved";
  return Date.parse(row.expiresAt) <= now ? "expired" : "available";
}

/** A new claim row. One per customer ever (the store writes it under attribute_not_exists). */
export function newVoucher(customerUserId, cfg, configVersion, source, now) {
  return {
    customerUserId, entry: "voucher", status: "available", campaignId: cfg.campaignId,
    amount: cfg.amount, minSpend: cfg.minSpend, fundedBy: cfg.fundedBy, configVersion,
    source: str(source, 40) || null,
    claimedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + cfg.expiresDays * 86400000).toISOString(),
  };
}

/**
 * Does the voucher apply to a booking of `subtotal` for request `requestId`?
 * {applies, amount, reason?}. Min spend is BEFORE the voucher. A voucher already reserved
 * for THIS request applies again (re-dispatch after a mechanic cancels).
 */
export function voucherDecision(row, cfg, subtotal, now, requestId = null) {
  if (!cfg?.enabled) return { applies: false, amount: 0, reason: "disabled" };
  const st = voucherStatus(row, now);
  if (st === "none") return { applies: false, amount: 0, reason: "not_claimed" };
  if (st === "redeemed") return { applies: false, amount: 0, reason: "already_used" };
  if (st === "expired") return { applies: false, amount: 0, reason: "expired" };
  if (st === "reserved" && row.reservedFor !== requestId) return { applies: false, amount: 0, reason: "reserved_elsewhere" };
  const min = row.minSpend ?? cfg.minSpend;
  if (!(subtotal >= min)) return { applies: false, amount: 0, reason: "min_spend", minSpend: min };
  return { applies: true, amount: Math.min(row.amount ?? cfg.amount, subtotal) };
}

/** Lines + totals with the voucher line when it applies. */
export function withVoucher(lines, subtotal, decision) {
  const out = [...lines];
  if (decision?.applies) out.push({ label: "Carsido $" + decision.amount + " voucher", kind: "voucher", amount: -decision.amount });
  return { lines: out, subtotal, total: cents(Math.max(0, subtotal - (decision?.applies ? decision.amount : 0))) };
}

// ── draft validation ────────────────────────────────────────────────────────
const HHMM_ISO = (v) => typeof v === "string" && Number.isFinite(Date.parse(v));

/**
 * Validate a submitted draft. Returns { draft, errors }. Prices are never read from it.
 * `engine` = engine config (window rules for instant), `sr` = serviceRequests config.
 */
export function validateDraft(input, services, engine, sr, now) {
  const d = input || {}, errors = [];
  const allowed = new Set([...consumerServices(services), OTHER]);
  const serviceTypes = [...new Set(strList(d.serviceTypes, 10, 40))];
  const bad = serviceTypes.filter((k) => !allowed.has(k));
  if (bad.length) errors.push(`serviceTypes: not offered here: ${bad.join(", ")}`);
  const mode = d.mode === "guided" ? "guided" : d.mode === "expert" ? "expert" : null;
  if (!mode) errors.push('mode: "guided" | "expert"');
  const symptom = str(d.symptom, 1000);
  if (!serviceTypes.length && !symptom) errors.push("serviceTypes or symptom required");
  const v = d.vehicle || {};
  const year = Number(v.year);
  const vehicle = {
    garageVehicleId: str(v.garageVehicleId, 40), vin: str(v.vin, 17)?.toUpperCase(),
    year: Number.isInteger(year) ? year : undefined, make: str(v.make, 40), model: str(v.model, 60),
    mileage: Number.isFinite(Number(v.mileage)) && Number(v.mileage) >= 0 ? Math.round(Number(v.mileage)) : undefined,
    vehicleType: str(v.vehicleType, 20)?.toLowerCase(),
  };
  if (!(vehicle.year >= 1950 && vehicle.year <= new Date(now).getUTCFullYear() + 2) || !vehicle.make || !vehicle.model) errors.push("vehicle: {year, make, model} required");
  const zip = str(d.zip, 5);
  if (!/^\d{5}$/.test(zip || "")) errors.push("zip: 5 digits");
  const address = str(d.address, 200);
  if (!address || address.length < 5) errors.push("address required");
  const ws = Date.parse(d.windowStart), we = Date.parse(d.windowEnd);
  if (!(HHMM_ISO(d.windowStart) && HHMM_ISO(d.windowEnd) && ws < we)) errors.push("windowStart < windowEnd (ISO times)");
  else {
    if (we <= now) errors.push("window is in the past");
    if (ws > now + (engine.maxDaysAhead ?? 30) * 86400000) errors.push(`at most ${engine.maxDaysAhead ?? 30} days ahead`);
    if ((we - ws) / 60000 < (engine.minWindowMinutes ?? 30)) errors.push(`window at least ${engine.minWindowMinutes ?? 30} minutes`);
    if (we - ws > (sr.quoteMaxWindowDays ?? 7) * 86400000) errors.push(`window at most ${sr.quoteMaxWindowDays ?? 7} days`);
  }
  const parts = ["mechanic", "oem", "customer"].includes(d.parts) ? d.parts : "mechanic";
  const consentVersion = str(d.consentVersion, 40);
  if (!consentVersion) errors.push("consentVersion required");
  const codes = Array.isArray(d.codes) ? strList(d.codes, 10, 10) : strList(typeof d.codes === "string" ? d.codes.split(/[\s,]+/) : [], 10, 10);
  const draft = {
    vehicle, mode, serviceTypes, symptom, onset: str(d.onset, 120), when: strList(d.when, 10, 60),
    notes: str(d.notes, 1000), codes: codes.map((c) => c.toUpperCase()), parts,
    safetyFlags: strList(d.safetyFlags, 10, 60), zip, address, addressNotes: str(d.addressNotes, 300),
    city: str(d.city, 60),
    windowStart: Number.isFinite(ws) ? new Date(ws).toISOString() : undefined,
    windowEnd: Number.isFinite(we) ? new Date(we).toISOString() : undefined,
    slotLabel: str(d.slotLabel, 60), source: str(d.source, 40), dealId: str(d.dealId, 60),
    consentVersion, useVoucher: d.useVoucher === true,
  };
  return { draft, errors };
}

/** Instant bookings also follow the engine's arrival-window rules (max hours). */
export function instantWindowErrors(draft, engine) {
  const len = (Date.parse(draft.windowEnd) - Date.parse(draft.windowStart)) / 60000;
  return len > (engine.maxWindowHours ?? 8) * 60 ? [`window at most ${engine.maxWindowHours ?? 8} hours for an instant booking`] : [];
}

// ── quotes ──────────────────────────────────────────────────────────────────
const LINE_KINDS_MECHANIC = ["labor", "parts", "trip", "fee"];

/** Validate a mechanic's quote or change lines. The total is computed here, never sent. */
export function validateLines(lines, sr) {
  const errors = [];
  if (!Array.isArray(lines) || !lines.length) return { errors: ["lines: at least one line"] };
  if (lines.length > sr.maxQuoteLines) errors.push(`lines: at most ${sr.maxQuoteLines}`);
  const clean = lines.slice(0, sr.maxQuoteLines).map((l, i) => {
    const label = str(l?.label, 80);
    const kind = LINE_KINDS_MECHANIC.includes(l?.kind) ? l.kind : null;
    const amount = typeof l?.amount === "number" ? cents(l.amount) : NaN;
    if (!label) errors.push(`lines[${i}].label required`);
    if (!kind) errors.push(`lines[${i}].kind: ${LINE_KINDS_MECHANIC.join("|")}`);
    if (!(amount >= 0 && amount <= sr.maxQuoteLineUsd)) errors.push(`lines[${i}].amount 0-${sr.maxQuoteLineUsd}`);
    return { label, kind, amount };
  });
  const total = cents(clean.reduce((s, l) => s + (Number.isFinite(l.amount) ? l.amount : 0), 0));
  return { lines: clean, total, errors };
}

/**
 * The next version of one mechanic's quote. Re-quote = version + 1 and replaces the live
 * one; the customer must accept the CURRENT version (a stale accept is refused).
 */
export function nextQuote(prev, { lines, total, diagnosticOnly, slotStart, slotEnd, note }, sr, now) {
  return {
    version: (prev?.version || 0) + 1, status: "sent", lines, total, subtotal: total,
    diagnosticOnly: diagnosticOnly === true, slotStart, slotEnd, note: str(note, 500) || null,
    sentAt: new Date(now).toISOString(), expiresAt: new Date(now + sr.quoteValidHours * 3600000).toISOString(),
  };
}

/** Can the customer accept this quote version now? null = yes, else an error code. */
export function acceptError(quote, version, now) {
  if (!quote || quote.status !== "sent") return "quote_not_found";
  if (quote.version !== version) return "quote_changed";
  if (Date.parse(quote.expiresAt) <= now) return "quote_expired";
  return null;
}

/** Quote slot must sit inside the customer's window. */
export function slotError(slotStart, slotEnd, draft, now) {
  const s = Date.parse(slotStart), e = Date.parse(slotEnd);
  if (!(s < e)) return "slotStart < slotEnd (ISO times)";
  if (s <= now) return "slot_in_past";
  if (s < Date.parse(draft.windowStart) || e > Date.parse(draft.windowEnd)) return "slot_outside_window";
  return null;
}

/** Live quotes (status sent, not expired), oldest first. */
export const liveQuotes = (row, now) => Object.entries(row.quotes || {})
  .map(([mechanicUserId, q]) => ({ mechanicUserId, ...q }))
  .filter((q) => q.status === "sent" && Date.parse(q.expiresAt) > now)
  .sort((a, b) => (a.sentAt < b.sentAt ? -1 : 1));

/** Vehicle as a mechanic may see it: no VIN, no garage id. */
export function publicVehicle(v) {
  if (!v) return null;
  return { year: v.year ?? null, make: v.make || null, model: v.model || null, mileage: v.mileage ?? null };
}

/**
 * ADDRESS PRIVACY BEFORE ACCEPTANCE (Dec 26 2026). Every offer / quote-request view a mechanic
 * sees before they are booked carries only this: the location rounded to 2 decimals (~1 km,
 * flagged approximate). Enough for "6 mi" and a rough map pin, never the house. Only the booked
 * job, seen by its own mechanic, carries the exact address and location.
 */
export function approxLocation(loc) {
  if (!loc || typeof loc.lat !== "number" || typeof loc.lng !== "number" || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return null;
  const r = (x) => Math.round(x * 100) / 100;
  return { lat: r(loc.lat), lng: r(loc.lng), approximate: true };
}

/**
 * An OFFER as the offered mechanic sees it, before they accept (Dec 26 2026: address privacy for
 * every request kind). No street address, no addressLabel, no customer id: ZIP + city when known
 * and the location rounded to ~1 km (approxLocation). The booked job (dispatch.mjs bookFor) carries the rest.
 */
export function offerView(o) {
  const base = { requestId: o.requestId, serviceType: o.request.serviceType, vehicleType: o.request.vehicleType,
    location: approxLocation(o.request.location), windowStart: o.request.windowStart, windowEnd: o.request.windowEnd,
    arrivalAt: o.offerArrivalAt, notes: o.request.notes, offerExpiresAt: o.offerExpiresAt };
  if (o.kind !== "service") return { ...base, zip: o.request.zip || null, city: o.request.city || null };
  return { ...base, serviceTypes: o.request.serviceTypes, zip: o.draft?.zip, city: o.draft?.city || null, vehicle: publicVehicle(o.draft?.vehicle),
    pricing: o.pricing ? { lines: o.pricing.lines.filter((l) => l.kind !== "voucher"), subtotal: o.pricing.subtotal } : null };
}

// ── status ──────────────────────────────────────────────────────────────────
/**
 * The customer-facing status (contract), from the request row + its job.
 * Instant rows keep the engine's own statuses (new/offered/needs_choice/no_match/booked)
 * because dispatch.mjs drives them; quote rows store contract statuses directly.
 */
export function customerStatus(row, job) {
  if (row.status === "cancelled") return "cancelled";
  if (row.status === "booked" || row.jobId) {
    if (job?.status === "cancelled") return row.status === "booked" ? "matching" : "cancelled";
    if (job?.pendingChange?.status === "pending") return "change_requested";
    if (row.rescheduleRequest?.status === "pending") return "reschedule_requested";
    if (job?.status === "completed") return "completed";
    if (job?.status === "in_progress") return "in_progress";
    return "booked";
  }
  const map = { new: "submitted", offered: "matching", needs_choice: "matching", waiting_for_preferred: "matching", no_match: "no_mechanic" };
  return map[row.status] || row.status;
}

/** Quote-request statuses where a mechanic may still quote / ask / decline. */
export const QUOTE_OPEN = new Set(["awaiting_quote", "quote_ready", "needs_clarification"]);

/** How a request looks to one invited mechanic (quoteRequests[].status + myQuote.status). */
export function mechanicQuoteStatus(row, mechanicUserId, invite) {
  const q = row.quotes?.[mechanicUserId];
  let myQuoteStatus = q?.status || null;
  if (q && row.jobId) myQuoteStatus = row.mechanicUserId === mechanicUserId ? "accepted" : "not_chosen";
  else if (q && !QUOTE_OPEN.has(row.status) && q.status === "sent") myQuoteStatus = "not_chosen";
  let status;
  if (invite?.status === "declined") status = "declined";
  else if (row.jobId) status = row.mechanicUserId === mechanicUserId ? "booked" : "closed";
  else if (QUOTE_OPEN.has(row.status)) status = q ? "quoted" : "open";
  else status = row.status === "expired" ? "expired" : "closed";
  return { status, myQuoteStatus };
}

/** First name shown to the other side: ID-verified first name, else the contact name. */
export function firstNameOf(nameObjOrString) {
  if (!nameObjOrString) return null;
  const raw = typeof nameObjOrString === "string" ? nameObjOrString.split(/\s+/)[0] : nameObjOrString.first;
  if (!raw) return null;
  const s = String(raw).trim().slice(0, 30);
  return s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : null;
}
