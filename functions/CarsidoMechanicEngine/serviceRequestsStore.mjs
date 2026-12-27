/**
 * Customer service requests: the I/O half (rules in serviceRequests.mjs). Dec 24 2026, DEV.
 *
 * STORAGE
 *   CarsidoMechanicRequest_{env}     the request row (kind "service"), same table the engine
 *                                    books from, so instant AND quote requests book through
 *                                    dispatch.mjs bookFor() (one TransactWrite, no double-booking).
 *                                    Quote deadlines ride OpenOfferIndex with openOffer = "q"
 *                                    (the existing sweep only reads "1").
 *   CarsidoMechanicQuoteInvite_{env} mechanicUserId + requestId: which mechanics were asked to
 *                                    quote (their GET /MechanicJobs quoteRequests).
 *   CarsidoServiceVoucher_{env}      customerUserId + entry. entry "voucher" = the one claim per
 *                                    customer ever (state); "evt#..." = append-only ledger rows,
 *                                    written in the same transaction as each state change.
 *   ZoooomServiceRecord_{env}        ONE record per completed job (deterministic serviceId),
 *                                    linked on the customer's ZoooomVehicle_{env} row.
 *
 * PRIVACY. The exact address lives in `privateAddress` (never in `request`, which offers
 * show) and reaches only the booked job. A mechanic sees ZIP + city before booking.
 *
 * ROUND 3 (backend B, Dec 24 2026): `extras()` (serviceExtras.mjs) brings the cancellation policy +
 * reschedule proposals (policy.mjs), offender standing (offenders.mjs), reminders (reminders.mjs),
 * live location (liveLocation.mjs), customer web push (webPush.mjs) and diagnostic findings (findings.mjs).
 */
import { randomUUID, createHash } from "node:crypto";
import {
  OTHER, requestIdFor, serviceRecordIdFor, consumerServices, pricingMode, priceInstant, voucherStatus, newVoucher,
  voucherDecision, withVoucher, validateDraft, instantWindowErrors, validateLines, nextQuote, acceptError, slotError,
  liveQuotes, customerStatus, QUOTE_OPEN, mechanicQuoteStatus, firstNameOf, publicVehicle, approxLocation,
} from "./serviceRequests.mjs";
import { deriveStats } from "./ratings.mjs";
import { formatLocalTime } from "./push.mjs";
import { cancelDecision, proposalView, appointmentStart } from "./policy.mjs";
import { needsDiagnosis, cleanCredit, withDiagnosticCredit } from "./findings.mjs";

const iso = (t) => new Date(t).toISOString();
const str = (v, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : undefined);
const ev = (kind, now, extra = {}) => ({ kind, at: iso(now), ...extra });
export const quoteIdFor = (requestId, mechanicUserId) => `q_${createHash("sha256").update(`${requestId}|${mechanicUserId}`).digest("hex").slice(0, 16)}`;
const err = (http, error, extra = {}) => ({ http, error, ...extra });
const VOUCHER = "voucher";

export function makeServiceRequests({ ddb, T, cmd, loadAll, getProfile, dispatcher, runMatch, push, email, photoUrl, coverage, county, extras = () => null }) {
  const cpush = (id, kind, data) => extras()?.notifyCustomer(id, kind, data).catch(() => null);
  const { GetCommand, PutCommand, QueryCommand, UpdateCommand, TransactWriteCommand, BatchGetCommand } = cmd;
  const outbox = [];
  const pushLater = (mechanicUserId, kind, payload) => outbox.push({ mechanicUserId, kind, payload });

  async function flush() {
    if (!outbox.length) return;
    const items = outbox.splice(0);
    const { services } = await loadAll(["services"]);
    await Promise.allSettled(items.map((it) => push(it.mechanicUserId, it.kind,
      { ...it.payload, label: (it.payload.serviceTypes || [it.payload.serviceType]).map((k) => services.value[k]?.label || "Service").join(" + ") })));
  }

  const getRow = async (requestId) => requestId ? (await ddb.send(new GetCommand({ TableName: T.request, Key: { requestId } }))).Item || null : null;
  const getJob = async (jobId) => jobId ? (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId } }))).Item || null : null;
  const getVoucher = async (customerUserId) => (await ddb.send(new GetCommand({ TableName: T.voucher, Key: { customerUserId, entry: VOUCHER } }))).Item || null;
  const mine = (row, customerUserId) => row && row.kind === "service" && row.customerUserId === customerUserId;

  /** Update a request row. `cond` may use #s (status). Appends timeline events + an op key. */
  async function update(requestId, set, { remove = [], cond, values = {}, names: extraNames = {}, timeline = [], opKey } = {}) {
    const names = { ...extraNames }, vals = { ...values }, parts = [];
    for (const [k, v] of Object.entries(set)) { names[`#${k}`] = k; vals[`:${k}`] = v; parts.push(`#${k} = :${k}`); }
    if (timeline.length) { names["#tl"] = "timeline"; vals[":tl"] = timeline; vals[":empty"] = []; parts.push("#tl = list_append(if_not_exists(#tl, :empty), :tl)"); }
    let c = cond;
    if (opKey) {
      names["#op"] = "opKeys"; vals[":op"] = [opKey]; vals[":opk"] = opKey; vals[":empty"] = [];
      parts.push("#op = list_append(if_not_exists(#op, :empty), :op)");
      c = c ? `(${c}) AND NOT contains(#op, :opk)` : "NOT contains(#op, :opk)";
    }
    if (c && c.includes("#s")) names["#s"] = "status";
    const rem = remove.filter((k) => !(k in set)).map((k) => { names[`#${k}`] = k; return `#${k}`; });
    await ddb.send(new UpdateCommand({
      TableName: T.request, Key: { requestId },
      UpdateExpression: `SET ${parts.join(", ")}${rem.length ? ` REMOVE ${rem.join(", ")}` : ""}`,
      ConditionExpression: c, ExpressionAttributeNames: names, ExpressionAttributeValues: Object.keys(vals).length ? vals : undefined,
    }));
  }
  const seen = (row, opKey) => !!opKey && (row.opKeys || []).includes(opKey);
  const ccf = (e) => e.name === "ConditionalCheckFailedException";

  async function mechanicCard(mechanicUserId) {
    const p = await getProfile(mechanicUserId);
    if (!p) return null;
    const name = p.kyc?.status === "VERIFIED" ? p.kyc.name : null;
    const st = deriveStats(p);
    let photo = null;
    if (p.profilePhoto?.status === "approved" && photoUrl) photo = await photoUrl(p.profilePhoto.key).catch(() => null);
    return { firstName: firstNameOf(name) || firstNameOf(p.contactName) || "Your mechanic", rating: st.rating ?? null, photoUrl: photo };
  }

  // ── views ─────────────────────────────────────────────────────────────────
  const TL_KINDS = new Set(["created", "matching", "awaiting_quote", "quote_sent", "quote_declined", "question", "answer", "booked",
    "no_match", "no_mechanic", "cancelled", "expired", "declined", "reschedule_requested", "rescheduled", "change_requested",
    "change_approved", "change_declined", "en_route", "arrived", "in_progress", "completed", "record_added", "voucher_reserved",
    "voucher_released", "voucher_redeemed", "mechanic_cancelled_rebooking", "reschedule_proposed", "reschedule_accepted",
    "reschedule_declined", "no_show", "customer_no_show", "late_fee", "late_fee_waived", "findings_recorded"]);
  function timelineView(row, job) {
    const out = [];
    const push1 = (e) => {
      const kind = e.kind === "offered" ? "matching" : e.kind;
      if (!TL_KINDS.has(kind)) return;
      if (kind === "matching" && out.some((x) => x.kind === "matching")) return;
      const v = { kind, at: e.at };
      for (const f of ["version", "text", "by", "reason", "amount", "serviceRecordId", "from", "to"]) if (e[f] !== undefined && e[f] !== null) v[f] = e[f];
      out.push(v);
    };
    for (const e of row.timeline || []) push1(e);
    for (const e of job?.timeline || []) if (["en_route", "arrived", "in_progress", "completed", "customer_no_show"].includes(e.kind)) push1(e);
    return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  }

  async function labelsOf(keys) {
    const { services } = await loadAll(["services"]);
    return (keys || []).map((k) => (k === OTHER ? "Something else" : services.value[k]?.label || k));
  }

  async function quoteView(row, q, now) {
    return {
      quoteId: quoteIdFor(row.requestId, q.mechanicUserId), version: q.version, lines: q.lines, subtotal: q.total, total: q.total,
      diagnosticOnly: !!q.diagnosticOnly, slotStart: q.slotStart, slotEnd: q.slotEnd, note: q.note || null, expiresAt: q.expiresAt,
      diagnosticFeeCredit: q.diagnosticFeeCredit || 0,
      mechanic: await mechanicCard(q.mechanicUserId),
    };
  }

  async function summary(row, job) {
    const now = Date.now();
    const live = QUOTE_OPEN.has(row.status) ? liveQuotes(row, now) : [];
    return {
      requestId: row.requestId, createdAt: row.createdAt, updatedAt: row.updatedAt, status: customerStatus(row, job), mode: row.mode,
      services: await labelsOf(row.draft.serviceTypes), serviceTypes: row.draft.serviceTypes,
      vehicle: publicVehicle(row.draft.vehicle), windowStart: row.draft.windowStart, windowEnd: row.draft.windowEnd, slotLabel: row.draft.slotLabel || null,
      appointment: job && job.status !== "cancelled" ? { start: job.startAt, end: job.endAt } : null,
      total: row.pricing?.total ?? null,
      // Round 3: symptom requests are titled "<symptom> · <car>", tagged "Needs diagnosis", safety icon if flags,
      // status line "<quoteCount> quotes · expires in N h".
      symptom: row.draft.symptom || null, needsDiagnosis: needsDiagnosis(row), safetyFlags: row.draft.safetyFlags || [],
      quoteCount: live.length, expiresAt: QUOTE_OPEN.has(row.status) ? row.offerExpiresAt || null : null,
    };
  }

  /** What cancelling would cost right now (the UI shows it before the customer confirms). */
  async function cancellationView(row, job, now) {
    if (!job || !["booked", "en_route", "arrived"].includes(job.status)) return null;
    const { cancellationPolicy } = await loadAll(["cancellationPolicy"]);
    const cp = cancellationPolicy.value;
    const d = cancelDecision(row, job, now, cp);
    return { freeUntil: iso(appointmentStart(row, job) - cp.freeUntilHours * 3600000), lateFeeIfCancelledNow: d.fee, waived: d.waived,
      freeUntilHours: cp.freeUntilHours };
  }

  async function detail(row, now) {
    const job = await getJob(row.jobId);
    const status = customerStatus(row, job);
    const live = liveQuotes(row, now);
    const quotes = QUOTE_OPEN.has(row.status) ? await Promise.all(live.map((q) => quoteView(row, q, now))) : [];
    const accepted = row.acceptedQuote && row.quotes?.[row.acceptedQuote.mechanicUserId]
      ? await quoteView(row, { mechanicUserId: row.acceptedQuote.mechanicUserId, ...row.quotes[row.acceptedQuote.mechanicUserId] }, now) : null;
    const vrow = row.voucher ? row.voucher : null;
    return {
      ...(await summary(row, job)), status,
      vehicle: { ...publicVehicle(row.draft.vehicle), garageVehicleId: row.draft.vehicle.garageVehicleId || null, vin: row.draft.vehicle.vin || null },
      intake: { mode: row.draft.mode, services: row.draft.serviceTypes, symptom: row.draft.symptom || null, onset: row.draft.onset || null,
        when: row.draft.when || [], notes: row.draft.notes || null, codes: row.draft.codes || [], parts: row.draft.parts,
        safetyFlags: row.draft.safetyFlags || [], zip: row.draft.zip, address: row.privateAddress?.address || null,
        addressNotes: row.privateAddress?.addressNotes || null },
      pricing: row.pricing || null,
      quote: accepted || quotes[0] || null,
      quotes,
      questions: (row.questions || []).map((q) => ({ questionId: q.questionId, at: q.at, from: q.from, firstName: q.firstName || null, text: q.text })),
      mechanic: job && job.status !== "cancelled" ? await mechanicCard(job.mechanicUserId) : null,
      appointment: job && job.status !== "cancelled" ? { start: job.startAt, end: job.endAt } : null,
      pendingChange: job?.pendingChange ? { version: job.pendingChange.version, status: job.pendingChange.status, lines: job.pendingChange.lines,
        total: job.pendingChange.total, note: job.pendingChange.note || null } : null,
      record: row.record || null,
      voucher: vrow ? { status: vrow.status, amount: vrow.amount ?? null, reason: vrow.reason || null } : null,
      rescheduleProposal: proposalView(job?.rescheduleProposal),
      cancellation: await cancellationView(row, job, now),
      lateFee: row.lateFee ? { amount: row.lateFee.amount, currency: "USD", reason: row.lateFee.reason, status: row.lateFee.status, at: row.lateFee.at } : null,
      findings: extras() ? await extras().findings.view(row) : null,
      timeline: timelineView(row, job),
      noPaymentTaken: true,
    };
  }

  // ── pricing ───────────────────────────────────────────────────────────────
  async function quoteOrPrice(serviceTypes, zip, mode, customerUserId, useVoucher, now) {
    const cfg = await loadAll(["services", "localPricing", "voucher"]);
    const loc = coverage.lookupZip(zip);
    const c = loc ? county(loc.county) : null;
    const pm = pricingMode({ serviceTypes, mode, countyKnown: !!c }, cfg.services.value);
    const configVersion = { services: cfg.services.version, localPricing: cfg.localPricing.version, voucher: cfg.voucher.version };
    if (pm.mode === "quote") return { mode: "quote", reason: pm.reason, configVersion, loc };
    const p = priceInstant(serviceTypes, cfg.services.value, c, cfg.localPricing.value);
    if (!p) return { mode: "quote", reason: "no_standard_time", configVersion, loc };
    let decision = { applies: false, amount: 0, reason: customerUserId ? "not_requested" : "sign_in" };
    if (customerUserId && useVoucher !== false) decision = voucherDecision(await getVoucher(customerUserId), cfg.voucher.value, p.subtotal, now);
    const priced = withVoucher(p.lines, p.subtotal, decision);
    return {
      mode: "instant", lines: priced.lines, subtotal: priced.subtotal, total: priced.total, currency: "USD", estimate: true,
      configVersion, voucher: { applies: decision.applies, amount: decision.amount, ...(decision.reason ? { reason: decision.reason } : {}) },
      countyFips: loc.county, hourlyRate: p.hourlyRate, loc, baseLines: p.lines,
    };
  }

  async function pricePreview(caller, b, now) {
    const services = (await loadAll(["services"])).services.value;
    const allowed = new Set([...consumerServices(services), OTHER]);
    const serviceTypes = [...new Set((Array.isArray(b.serviceTypes) ? b.serviceTypes : []).map((x) => str(x, 40)).filter(Boolean))];
    if (serviceTypes.some((k) => !allowed.has(k))) return err(400, "unknown_service", { allowed: [...allowed] });
    const zip = str(b.zip, 5);
    if (!/^\d{5}$/.test(zip || "")) return err(400, "zip must be 5 digits");
    const r = await quoteOrPrice(serviceTypes, zip, b.mode || "expert", caller?.userId || null, b.useVoucher, now);
    const cov = await coverage.check(zip);
    const { loc, baseLines, hourlyRate, countyFips, ...out } = r;
    return { http: 200, ...out, coverage: { available: !!cov.available, reason: cov.reason || null } };
  }

  // ── submit ────────────────────────────────────────────────────────────────
  async function submit(caller, b, now) {
    const key = str(b.idempotencyKey, 80);
    if (!key || key.length < 8) return err(400, "idempotencyKey required (8-80 chars)");
    const requestId = requestIdFor(caller.userId, key);
    const existing = await getRow(requestId);
    if (existing) {
      if (!mine(existing, caller.userId)) return err(409, "idempotency_key_reused");
      const job = await getJob(existing.jobId);
      return { http: 200, requestId, status: customerStatus(existing, job), mode: existing.mode, pricing: existing.pricing || null, idempotent: true };
    }
    if (extras()) {
      const st = await extras().offenders.standing("customer", caller.userId, now);
      if (st.status === "blocked") return err(403, "customer_blocked", { standing: st });
    }
    const cfg = await loadAll(["services", "engine", "serviceRequests", "voucher"]);
    const { draft, errors } = validateDraft(b.draft, cfg.services.value, cfg.engine.value, cfg.serviceRequests.value, now);
    if (errors.length) return err(400, "invalid_draft", { details: errors });
    const cov = await coverage.check(draft.zip);
    if (!cov.available) return err(409, "no_coverage", { reason: cov.reason });

    const pr = await quoteOrPrice(draft.serviceTypes, draft.zip, draft.mode, caller.userId, draft.useVoucher, now);
    const loc = pr.loc;
    if (!loc) return err(409, "no_coverage", { reason: "unknown_zip" });
    if (!draft.city) draft.city = county(loc.county)?.name || null;
    if (pr.mode === "instant") {
      const we = instantWindowErrors(draft, cfg.engine.value);
      if (we.length) return err(400, "invalid_draft", { details: we });
    }
    const { address, addressNotes, ...publicDraft } = draft;
    const catalog = draft.serviceTypes.filter((k) => k !== OTHER && cfg.services.value[k]);
    const matchOn = pr.mode === "instant" ? catalog : (catalog.length ? catalog : [cfg.serviceRequests.value.quoteMatchService]);
    const request = {
      serviceType: matchOn[0], serviceTypes: matchOn, vehicleType: draft.vehicle.vehicleType,
      location: { lat: loc.lat, lng: loc.lng }, // the ZIP centre: the exact address is never geocoded or shown before booking
      windowStart: draft.windowStart, windowEnd: draft.windowEnd, notes: draft.notes, ifPreferredUnavailable: "someone_now",
    };
    const base = {
      kind: "service", mode: pr.mode, modeReason: pr.reason || null, draft: publicDraft, privateAddress: { address, addressNotes: addressNotes || null },
      customerEmail: caller.email || null, customerFirstName: firstNameOf(caller.firstName) || null,
      useVoucher: draft.useVoucher, idempotencyKey: key, regionId: cov.regionId || null,
    };

    if (pr.mode === "instant") {
      base.pricing = { mode: "instant", lines: pr.lines, subtotal: pr.subtotal, total: pr.total, currency: "USD", estimate: true,
        configVersion: pr.configVersion, countyFips: pr.countyFips, hourlyRate: pr.hourlyRate, baseLines: pr.baseLines };
      try {
        const d = dispatcher();
        const r = await d.book(caller.userId, request, now, { requestId, ...base });
        await d.flush();
        const row = await getRow(requestId);
        const job = await getJob(row?.jobId);
        if (!job) await cpush(caller.userId, "request_sent", { requestId });
        return { http: 201, requestId, status: customerStatus(row || { status: r.status }, job), mode: "instant", pricing: row?.pricing || base.pricing };
      } catch (e) {
        if (ccf(e)) return submit(caller, b, now); // a parallel retry created it first
        throw e;
      }
    }

    // QUOTE: ask the matched, eligible mechanics (state-law class + KYC + capability gates and
    // the on-time check all run in the matcher) for a quote.
    const sr = cfg.serviceRequests.value;
    const m = await runMatch(request, now);
    const invites = (m.matches || []).slice(0, sr.maxQuoteInvites).map((x) => x.mechanicUserId);
    const deadline = Math.min(now + sr.quoteResponseHours * 3600000, Date.parse(draft.windowEnd));
    const row = {
      requestId, customerUserId: caller.userId, request, tried: [], createdAt: iso(now), updatedAt: iso(now), ...base,
      status: invites.length ? "awaiting_quote" : "no_mechanic", quoteInvites: invites, quotes: {},
      ...(invites.length ? { openOffer: "q", offerExpiresAt: iso(deadline) } : {}),
      timeline: [ev("created", now), invites.length ? ev("awaiting_quote", now) : ev("no_mechanic", now, { reason: m.error || "no_eligible_mechanic" })],
    };
    try {
      await ddb.send(new PutCommand({ TableName: T.request, Item: row, ConditionExpression: "attribute_not_exists(requestId)" }));
    } catch (e) { if (ccf(e)) return submit(caller, b, now); throw e; }
    for (const id of invites) {
      await ddb.send(new PutCommand({ TableName: T.quoteInvite, Item: { mechanicUserId: id, requestId, status: "invited", createdAt: iso(now), expiresAt: iso(deadline) } }));
      pushLater(id, "quote_request", { requestId, serviceTypes: matchOn });
    }
    await flush();
    if (invites.length) await cpush(caller.userId, "request_sent", { requestId });
    return { http: 201, requestId, status: row.status, mode: "quote" };
  }

  // ── voucher ───────────────────────────────────────────────────────────────
  async function voucherView(customerUserId, now) {
    const { voucher } = await loadAll(["voucher"]);
    const v = voucher.value, row = await getVoucher(customerUserId);
    return { enabled: !!v.enabled, status: voucherStatus(row, now), amount: row?.amount ?? v.amount, minSpend: row?.minSpend ?? v.minSpend,
      claimedAt: row?.claimedAt, expiresAt: row?.expiresAt, fundedBy: v.fundedBy, configVersion: voucher.version };
  }
  async function claimVoucher(caller, b, now) {
    const { voucher } = await loadAll(["voucher"]);
    if (!voucher.value.enabled) return err(409, "voucher_disabled");
    const row = newVoucher(caller.userId, voucher.value, voucher.version, b.source, now);
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: [
        { Put: { TableName: T.voucher, Item: row, ConditionExpression: "attribute_not_exists(customerUserId)" } },
        { Put: { TableName: T.voucher, Item: { customerUserId: caller.userId, entry: `evt#${iso(now)}#claimed`, kind: "claimed", at: iso(now),
          amount: row.amount, source: row.source, configVersion: voucher.version } } },
      ] }));
    } catch (e) { if (e.name !== "TransactionCanceledException") throw e; } // already claimed: one per customer ever
    return { http: 200, ...(await voucherView(caller.userId, now)) };
  }

  /** Ledger transaction items for one voucher state change. */
  function voucherItems(customerUserId, { set, cond, values }, evt, now) {
    const names = { "#s": "status" };
    return [
      { Update: { TableName: T.voucher, Key: { customerUserId, entry: VOUCHER }, UpdateExpression: set, ConditionExpression: cond,
        ExpressionAttributeNames: names, ExpressionAttributeValues: values } },
      { Put: { TableName: T.voucher, Item: { customerUserId, entry: `evt#${iso(now)}#${evt.kind}#${evt.requestId || ""}`, at: iso(now), ...evt },
        ConditionExpression: "attribute_not_exists(entry)" } },
    ];
  }

  // ── hooks called from dispatch.mjs ────────────────────────────────────────
  const hooks = {
    /** Reserve the voucher in the SAME transaction as the booking, if it applies. */
    async bookExtras(row, now, { withoutItems } = {}) {
      if (row.kind !== "service") return null;
      const requestSet = { ...(row.bookSet || {}) };
      const pricing = requestSet.pricing || row.pricing;
      if (!row.useVoucher || !pricing) return { items: [], requestSet };
      const { voucher } = await loadAll(["voucher"]);
      const vrow = await getVoucher(row.customerUserId);
      const base = (pricing.lines || []).filter((l) => l.kind !== "voucher");
      const d = withoutItems ? { applies: false, amount: 0, reason: "changed_at_booking" } : voucherDecision(vrow, voucher.value, pricing.subtotal, now, row.requestId);
      requestSet.pricing = { ...pricing, ...withVoucher(base, pricing.subtotal, d) };
      requestSet.voucher = d.applies ? { status: "reserved", amount: d.amount } : { status: "not_applied", reason: d.reason, amount: 0 };
      if (!d.applies) return { items: [], requestSet };
      return {
        requestSet,
        items: voucherItems(row.customerUserId, {
          set: "SET #s = :r, reservedFor = :rid, reservedAt = :now",
          cond: "(#s = :a AND expiresAt > :now) OR (#s = :r AND reservedFor = :rid)",
          values: { ":r": "reserved", ":a": "available", ":rid": row.requestId, ":now": iso(now) },
        }, { kind: "reserved", requestId: row.requestId, amount: d.amount }, now),
      };
    },
    async onBooked(row, job, now) {
      if (row.kind !== "service") return;
      if (extras()) await extras().reminders.arm(row.requestId, job.startAt, now).catch((e) => console.warn("reminders.arm", e.message));
      if (row.voucher?.status === "reserved") await update(row.requestId, { updatedAt: iso(now) }, { timeline: [ev("voucher_reserved", now, { amount: row.voucher.amount })] }).catch(() => {});
      const { serviceRequests } = await loadAll(["serviceRequests"]);
      if (!serviceRequests.value.emails) return;
      const p = await getProfile(job.mechanicUserId);
      await email("booked", row.customerEmail, row.customerUserId, {
        firstName: row.customerFirstName, service: (await labelsOf(row.draft.serviceTypes)).join(" + "), vehicle: row.draft.vehicle,
        when: formatLocalTime(job.startAt, p?.timeZone || "America/Los_Angeles"), mechanicFirstName: (await mechanicCard(job.mechanicUserId))?.firstName,
      });
    },
    /** no_match / cancelled: give a reserved voucher back. */
    async onRequestEnded(row, status, now) {
      if (row.kind !== "service") return;
      if (extras()) await extras().reminders.disarm(row.requestId).catch(() => {});
      const fresh = await getRow(row.requestId);
      if (fresh?.voucher?.status !== "reserved") return;
      await releaseVoucher(fresh, status, now);
    },
    async onServiceJobCompleted(job, now) {
      if (job.kind !== "service") return;
      await completeService(job, now);
    },
    // Round 3 (backend B)
    bookGate: async (profile) => (extras() ? extras().takeJobsGateNow(profile) : null),
    async customerPush(customerUserId, kind, payload) {
      const map = { job_booked: "booked", mechanic_on_the_way: "on_the_way", mechanic_arrived: "arrived", job_completed_rate: "completed",
        no_match: "no_mechanic", mechanic_cancelled_rebooking: "rebooking" };
      if (!map[kind] || !extras()) return null;
      return cpush(customerUserId, map[kind], { requestId: payload?.requestId });
    },
    onMechanicCancel: (job, hoursBefore, reason, now) => (extras() ? extras().policy.onMechanicCancel(job, hoursBefore, reason, now) : null),
  };

  async function releaseVoucher(row, why, now) {
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: voucherItems(row.customerUserId, {
        set: "SET #s = :a REMOVE reservedFor, reservedAt", cond: "#s = :r AND reservedFor = :rid",
        values: { ":a": "available", ":r": "reserved", ":rid": row.requestId },
      }, { kind: "released", requestId: row.requestId, reason: why }, now) }));
    } catch (e) { if (e.name !== "TransactionCanceledException") throw e; }
    await update(row.requestId, { voucher: { status: "released", amount: 0, reason: why }, updatedAt: iso(now) },
      { timeline: [ev("voucher_released", now, { reason: why })] });
  }

  // ── completion: voucher redeemed + ONE service record ─────────────────────
  async function completeService(job, now) {
    const row = await getRow(job.requestId);
    if (!row || row.kind !== "service") return;
    if (row.voucher?.status === "reserved") {
      try {
        await ddb.send(new TransactWriteCommand({ TransactItems: [
          ...voucherItems(row.customerUserId, {
            set: "SET #s = :d, redeemedFor = :rid, redeemedAt = :now", cond: "#s = :r AND reservedFor = :rid",
            values: { ":d": "redeemed", ":r": "reserved", ":rid": row.requestId, ":now": iso(now) },
          }, { kind: "redeemed", requestId: row.requestId, amount: row.voucher.amount, jobId: job.jobId }, now),
        ] }));
      } catch (e) { if (e.name !== "TransactionCanceledException") throw e; }
      await update(row.requestId, { voucher: { ...row.voucher, status: "redeemed" }, updatedAt: iso(now) },
        { cond: "voucher.#vs = :res", values: { ":res": "reserved" }, names: { "#vs": "status" }, timeline: [ev("voucher_redeemed", now, { amount: row.voucher.amount })] })
        .catch((e) => { if (!ccf(e)) throw e; });
    }
    const record = row.record || await writeServiceRecord(row, job, now);
    // Completed once: timeline + email exactly once (conditional on completedNotifiedAt).
    try {
      await update(row.requestId, { completedNotifiedAt: iso(now), updatedAt: iso(now), ...(record ? { record } : {}) },
        { cond: "attribute_not_exists(completedNotifiedAt)", timeline: record && !row.record ? [ev("record_added", now, { serviceRecordId: record.serviceRecordId })] : [] });
    } catch (e) {
      if (!ccf(e)) throw e;
      if (record && !row.record) await update(row.requestId, { record }).catch(() => {});
      return;
    }
    const { serviceRequests } = await loadAll(["serviceRequests"]);
    if (serviceRequests.value.emails) {
      await email("completed", row.customerEmail, row.customerUserId, { firstName: row.customerFirstName,
        service: (await labelsOf(row.draft.serviceTypes)).join(" + "), vehicle: row.draft.vehicle, recordAdded: !!record });
    }
  }

  /** One row in ZoooomServiceRecord, only for a car this customer has in their garage. */
  /** opts.kind "diagnosis" (Round 3): a "Diagnosis" record from the findings; a repeat REPLACES it (same id). */
  async function writeServiceRecord(row, job, now, opts = {}) {
    const vin = (row.draft.vehicle.garageVehicleId || row.draft.vehicle.vin || "").toUpperCase();
    if (!vin) return null;
    const v = (await ddb.send(new GetCommand({ TableName: T.vehicle, Key: { vin, userId: row.customerUserId } }))).Item;
    if (!v) return null; // not the customer's car: no record
    const diag = opts.kind === "diagnosis";
    const serviceId = serviceRecordIdFor(diag ? `${job.jobId}|diagnosis` : job.jobId);
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
    const labels = await labelsOf(row.draft.serviceTypes);
    const approved = (job.changes || []).filter((c) => c.status === "approved").flatMap((c) => c.lines);
    const details = [...new Set([...(row.pricing?.lines || []), ...approved].filter((l) => ["labor", "parts"].includes(l.kind)).map((l) => l.label))];
    const mileage = Number.isFinite(row.draft.vehicle.mileage) ? row.draft.vehicle.mileage : 0;
    const item = diag ? {
      serviceId, vehicleId: vin, userId: row.customerUserId, date, serviceType: "Diagnosis", mileage,
      serviceDetails: [opts.findings.notes.slice(0, 500), ...opts.findings.codes.map((c) => `Code ${c}`)], codes: opts.findings.codes,
      mechanicId: job.masterMechanicId || "NONE", source: "carsido_mobile_mechanic", recordKind: "diagnosis", jobId: job.jobId, requestId: row.requestId,
      createdAt: iso(now),
    } : {
      serviceId, vehicleId: vin, userId: row.customerUserId, date,
      serviceType: labels.filter((l) => l !== "Something else").join(", ") || "Mobile mechanic service",
      mileage, serviceDetails: details.length ? details : labels, mechanicId: job.masterMechanicId || "NONE",
      source: "carsido_mobile_mechanic", jobId: job.jobId, requestId: row.requestId, createdAt: iso(now),
    };
    if (diag) {
      // Replace (same deterministic id), then link once on the garage car.
      await ddb.send(new PutCommand({ TableName: T.serviceRecord, Item: item }));
      await ddb.send(new UpdateCommand({ TableName: T.vehicle, Key: { vin, userId: row.customerUserId },
        UpdateExpression: "SET serviceRecords = list_append(if_not_exists(serviceRecords, :e), :id)",
        ConditionExpression: "attribute_exists(vin) AND NOT contains(serviceRecords, :sid)",
        ExpressionAttributeValues: { ":e": [], ":id": [serviceId], ":sid": serviceId } })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; });
      return { serviceRecordId: serviceId, vehicleId: vin, kind: "diagnosis" };
    }
    const lastDate = !v.lastServiceDate || v.lastServiceDate < date ? date : v.lastServiceDate;
    const curMiles = parseInt(v.mileage, 10) || 0;
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: [
        { Put: { TableName: T.serviceRecord, Item: item, ConditionExpression: "attribute_not_exists(serviceId)" } },
        { Update: { TableName: T.vehicle, Key: { vin, userId: row.customerUserId },
          UpdateExpression: "SET serviceRecords = list_append(if_not_exists(serviceRecords, :e), :id), lastServiceDate = :d, mileage = :m",
          ConditionExpression: "attribute_exists(vin) AND NOT contains(serviceRecords, :sid)",
          ExpressionAttributeValues: { ":e": [], ":id": [serviceId], ":sid": serviceId, ":d": lastDate, ":m": Math.max(curMiles, mileage) } } },
      ] }));
    } catch (e) {
      if (e.name !== "TransactionCanceledException") throw e; // already written by an earlier attempt
    }
    return { serviceRecordId: serviceId, vehicleId: vin };
  }

  // ── customer actions on an existing request ───────────────────────────────
  async function act(caller, b, now) {
    const action = str(b.action, 40);
    const row = await getRow(str(b.requestId, 80));
    if (!mine(row, caller.userId)) return err(404, "not_found");
    const opKey = str(b.idempotencyKey, 80);
    const d = dispatcher();

    if (action === "accept-quote") {
      if (row.jobId) {
        const same = row.acceptedQuote && (!b.quoteId || b.quoteId === row.acceptedQuote.quoteId);
        return same ? { http: 200, idempotent: true, request: await detail(row, now) } : err(409, "request_closed");
      }
      if (row.status === "expired") return err(409, "request_expired");
      if (row.status !== "quote_ready") return err(409, "request_closed", { status: customerStatus(row, null) });
      const live = liveQuotes(row, now);
      const q = b.quoteId ? live.find((x) => quoteIdFor(row.requestId, x.mechanicUserId) === b.quoteId) : live[0];
      const why = acceptError(q ? row.quotes[q.mechanicUserId] : null, Number(b.quoteVersion), now);
      if (why) return err(409, why);
      const quoteId = quoteIdFor(row.requestId, q.mechanicUserId);
      const quotes = { ...row.quotes, [q.mechanicUserId]: { ...row.quotes[q.mechanicUserId], status: "accepted", acceptedAt: iso(now) } };
      const bookRow = { ...row, request: { ...row.request, windowStart: q.slotStart, windowEnd: q.slotEnd },
        bookSet: {
          request: { ...row.request, windowStart: q.slotStart, windowEnd: q.slotEnd }, quotes,
          acceptedQuote: { quoteId, mechanicUserId: q.mechanicUserId, version: q.version, acceptedAt: iso(now) },
          pricing: { mode: "quote", lines: q.lines, subtotal: q.total, total: q.total, currency: "USD", estimate: true, quoteVersion: q.version },
        } };
      const r = await d.bookFor(bookRow, q.mechanicUserId, now, { cond: "#s = :qr", values: { ":qr": "quote_ready" } });
      await d.flush();
      if (!r.ok) {
        if (r.reason === "request_changed") {
          const fresh = await getRow(row.requestId);
          if (fresh?.jobId && fresh.acceptedQuote?.quoteId === quoteId) return { http: 200, idempotent: true, request: await detail(fresh, now) };
          return err(409, "request_closed");
        }
        return err(409, "slot_no_longer_available", { reason: r.reason });
      }
      return { http: 200, request: await detail(await getRow(row.requestId), now) };
    }

    if (action === "decline-quote") {
      if (!QUOTE_OPEN.has(row.status)) return row.status === "declined" ? { http: 200, idempotent: true, request: await detail(row, now) } : err(409, "request_closed");
      const live = liveQuotes(row, now);
      const targets = b.quoteId ? live.filter((x) => quoteIdFor(row.requestId, x.mechanicUserId) === b.quoteId) : live;
      if (!targets.length) return err(404, "quote_not_found");
      const quotes = { ...row.quotes };
      for (const t of targets) quotes[t.mechanicUserId] = { ...quotes[t.mechanicUserId], status: "declined", declinedAt: iso(now) };
      const stillLive = liveQuotes({ quotes }, now).length;
      const waiting = (row.quoteInvites || []).some((id) => !quotes[id]) && Date.parse(row.offerExpiresAt || 0) > now;
      const status = stillLive ? "quote_ready" : waiting ? "awaiting_quote" : "declined";
      await update(row.requestId, { quotes, status, updatedAt: iso(now) }, { cond: "#s = :st", values: { ":st": row.status },
        remove: status === "declined" ? ["openOffer", "offerExpiresAt"] : [],
        timeline: [ev("quote_declined", now, { by: "customer", reason: str(b.reason, 200) || null })] });
      return { http: 200, request: await detail(await getRow(row.requestId), now) };
    }

    if (action === "cancel") {
      if (row.status === "cancelled") return { http: 200, idempotent: true, request: await detail(row, now) };
      // Round 3: inside cancellationPolicy.freeUntilHours a cancel costs a late fee; without
      // confirmLateFee:true the answer is a PREVIEW (nothing is cancelled).
      const chk = extras() ? await extras().policy.cancelCheck(row, b, now) : { decision: null };
      if (chk.preview) return { http: 200, preview: true, lateFee: chk.preview, request: await detail(row, now) };
      const r = await d.customerCancel(row.requestId, caller.userId, now);
      await d.flush();
      if (r.error) return err(409, r.error === "too_late_to_cancel" ? "too_late_to_cancel" : r.error, r);
      if (str(b.reason, 200)) await update(row.requestId, { cancelReason: str(b.reason, 200) }).catch(() => {});
      const after = extras() ? await extras().policy.afterCustomerCancel(row, chk.decision, now) : { lateFee: null };
      return { http: 200, lateFee: after.lateFee ? { amount: after.lateFee.amount, currency: "USD", status: after.lateFee.status } : null,
        lateFeeWaived: !!after.waived, request: await detail(await getRow(row.requestId), now) };
    }

    if (action === "accept-reschedule" || action === "decline-reschedule") {
      if (!extras()) return err(503, "not_available");
      const r = await extras().policy.customerRespond(row, b, action === "accept-reschedule", now);
      if (r.error) return r;
      return { http: 200, ...(r.idempotent ? { idempotent: true } : {}), request: await detail(await getRow(row.requestId), now) };
    }

    if (action === "approve-change") {
      const job = await getJob(row.jobId);
      const pc = job?.pendingChange;
      if (!pc) return err(404, "no_change_pending");
      const version = Number(b.changeVersion);
      if (pc.version !== version) return err(409, "change_changed");
      const decision = b.approve === true ? "approved" : "declined";
      if (pc.status !== "pending") return pc.status === decision ? { http: 200, idempotent: true, request: await detail(row, now) } : err(409, "change_already_decided");
      const changes = [...(job.changes || []), { ...pc, status: decision, decidedAt: iso(now) }];
      await ddb.send(new UpdateCommand({ TableName: T.job, Key: { jobId: job.jobId },
        UpdateExpression: "SET pendingChange.#s = :d, pendingChange.decidedAt = :now, changes = :c, updatedAt = :now",
        ConditionExpression: "pendingChange.#s = :p AND pendingChange.version = :v",
        ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":d": decision, ":now": iso(now), ":c": changes, ":p": "pending", ":v": version } }));
      const set = { updatedAt: iso(now) };
      if (decision === "approved" && row.pricing) {
        const extra = pc.total;
        const subtotal = Math.round((row.pricing.subtotal + extra) * 100) / 100;
        const vline = (row.pricing.lines || []).find((l) => l.kind === "voucher");
        set.pricing = { ...row.pricing, lines: [...row.pricing.lines.filter((l) => l.kind !== "voucher"), ...pc.lines, ...(vline ? [vline] : [])],
          subtotal, total: Math.round(Math.max(0, subtotal + (vline ? vline.amount : 0)) * 100) / 100, changeVersions: [...(row.pricing.changeVersions || []), version] };
        // Round 3: a repair approved on the diagnostic visit gets the accepted quote's diagnosticFeeCredit (once).
        const credit = row.acceptedQuote && row.quotes?.[row.acceptedQuote.mechanicUserId]?.diagnosticFeeCredit;
        if (credit > 0) set.pricing = withDiagnosticCredit(set.pricing, credit);
      }
      await update(row.requestId, set, { timeline: [ev(decision === "approved" ? "change_approved" : "change_declined", now, { version })] });
      pushLater(job.mechanicUserId, decision === "approved" ? "change_approved" : "change_declined", { jobId: job.jobId, serviceTypes: row.request.serviceTypes });
      await flush();
      return { http: 200, request: await detail(await getRow(row.requestId), now) };
    }

    if (action === "reschedule") {
      const ws = Date.parse(b.windowStart), we = Date.parse(b.windowEnd);
      if (!(ws < we) || we <= now) return err(400, "windowStart < windowEnd, in the future");
      const win = { windowStart: iso(ws), windowEnd: iso(we), slotLabel: str(b.slotLabel, 60) || null };
      if (seen(row, opKey)) return { http: 200, idempotent: true, request: await detail(row, now) };
      if (QUOTE_OPEN.has(row.status)) {
        // Before booking: the window just changes. Quotes outside it stay; the customer sees them.
        await update(row.requestId, { draft: { ...row.draft, ...win }, request: { ...row.request, windowStart: win.windowStart, windowEnd: win.windowEnd }, updatedAt: iso(now) },
          { cond: "#s = :st", values: { ":st": row.status }, opKey, timeline: [ev("rescheduled", now, { by: "customer" })] });
      } else if (row.jobId && row.status === "booked") {
        // Round 3: a PROPOSAL the mechanic accepts or declines (policy.mjs); inside 24 h it is an offense (no fee).
        if (!extras()) return err(503, "not_available");
        const r = await extras().policy.customerPropose(row, { ...win, reason: b.reason }, now);
        if (r.error) return r;
        if (opKey) await update(row.requestId, { updatedAt: iso(now) }, { opKey }).catch(() => {});
        return { http: 200, lateOffense: r.lateOffense, request: await detail(await getRow(row.requestId), now) };
      } else return err(409, "request_closed");
      return { http: 200, request: await detail(await getRow(row.requestId), now) };
    }

    if (action === "answer") {
      const text = str(b.text, 1000);
      if (!text) return err(400, "text required");
      if (!QUOTE_OPEN.has(row.status)) return err(409, "request_closed");
      if (seen(row, opKey)) return { http: 200, idempotent: true, request: await detail(row, now) };
      const status = row.status === "needs_clarification" ? (liveQuotes(row, now).length ? "quote_ready" : "awaiting_quote") : row.status;
      const q = { questionId: `qa_${randomUUID()}`, at: iso(now), from: "customer", text };
      await update(row.requestId, { questions: [...(row.questions || []), q], status, updatedAt: iso(now) },
        { cond: "#s = :st", values: { ":st": row.status }, opKey, timeline: [ev("answer", now, { by: "customer", text })] });
      const askers = [...new Set((row.questions || []).filter((x) => x.from === "mechanic").map((x) => x.mechanicUserId))];
      for (const id of askers) pushLater(id, "customer_answered", { requestId: row.requestId, serviceTypes: row.request.serviceTypes });
      await flush();
      return { http: 200, request: await detail(await getRow(row.requestId), now) };
    }
    return err(400, "unknown_action", { actions: ["price-preview", "submit", "accept-quote", "decline-quote", "approve-change", "cancel", "reschedule", "accept-reschedule", "decline-reschedule", "answer"] });
  }

  async function list(customerUserId) {
    const rows = [];
    let ExclusiveStartKey;
    do {
      const r = await ddb.send(new QueryCommand({ TableName: T.request, IndexName: "CustomerIndex", KeyConditionExpression: "customerUserId = :c",
        FilterExpression: "kind = :k", ExpressionAttributeValues: { ":c": customerUserId, ":k": "service" }, ScanIndexForward: false, ExclusiveStartKey }));
      rows.push(...(r.Items || []));
      ExclusiveStartKey = rows.length < 100 ? r.LastEvaluatedKey : undefined;
    } while (ExclusiveStartKey);
    const jobs = await batchJobs(rows.map((r) => r.jobId).filter(Boolean));
    return Promise.all(rows.map((r) => summary(r, jobs[r.jobId])));
  }
  async function batchJobs(ids) {
    const out = {};
    for (let i = 0; i < ids.length; i += 100) {
      const r = await ddb.send(new BatchGetCommand({ RequestItems: { [T.job]: { Keys: ids.slice(i, i + 100).map((jobId) => ({ jobId })) } } }));
      for (const j of r.Responses?.[T.job] || []) out[j.jobId] = j;
    }
    return out;
  }

  // ── HTTP entry points (customer) ──────────────────────────────────────────
  async function customerHttp(method, caller, q, b, now) {
    if (method === "GET") {
      if (q.requestId) {
        const row = await getRow(str(q.requestId, 80));
        if (!mine(row, caller.userId)) return err(404, "not_found");
        // Round 3: live mechanic location, only inside the window, only for this customer's booked request.
        if (q.location === "1" || q.location === "true") {
          if (!extras()) return { http: 200, location: null, availableAt: null, reason: "not_available" };
          const job = row.status === "booked" ? await getJob(row.jobId) : null;
          return { http: 200, ...(await extras().live.forCustomer(row, job, now)) };
        }
        return { http: 200, request: await detail(row, now) };
      }
      const standing = extras() ? await extras().offenders.standing("customer", caller.userId, now) : { status: "ok", offenses90d: 0 };
      return { http: 200, requests: await list(caller.userId), standing };
    }
    const action = str(b.action, 40);
    if (action === "price-preview") return pricePreview(caller, b, now);
    if (action === "submit") return submit(caller, b, now);
    return act(caller, b, now);
  }
  async function voucherHttp(method, caller, b, now) {
    if (method === "GET") return { http: 200, ...(await voucherView(caller.userId, now)) };
    if (str(b.action, 20) === "claim") return claimVoucher(caller, b, now);
    return err(400, "unknown_action", { actions: ["claim"] });
  }

  // ── mechanic side ─────────────────────────────────────────────────────────
  async function inviteFor(mechanicUserId, requestId) {
    return (await ddb.send(new GetCommand({ TableName: T.quoteInvite, Key: { mechanicUserId, requestId } }))).Item || null;
  }

  async function quoteRequestsFor(mechanicUserId, now) {
    const r = await ddb.send(new QueryCommand({ TableName: T.quoteInvite, KeyConditionExpression: "mechanicUserId = :m",
      ExpressionAttributeValues: { ":m": mechanicUserId } }));
    const invites = (r.Items || []).filter((i) => Date.parse(i.createdAt) > now - 30 * 86400000);
    const rows = {};
    for (let i = 0; i < invites.length; i += 100) {
      const g = await ddb.send(new BatchGetCommand({ RequestItems: { [T.request]: { Keys: invites.slice(i, i + 100).map((x) => ({ requestId: x.requestId })) } } }));
      for (const row of g.Responses?.[T.request] || []) rows[row.requestId] = row;
    }
    const out = [];
    for (const inv of invites) {
      const row = rows[inv.requestId];
      if (!row) continue;
      const { status, myQuoteStatus } = mechanicQuoteStatus(row, mechanicUserId, inv);
      const q = row.quotes?.[mechanicUserId];
      out.push({
        requestId: row.requestId, createdAt: row.createdAt, expiresAt: row.openOffer === "q" ? row.offerExpiresAt : inv.expiresAt,
        vehicle: publicVehicle(row.draft.vehicle),
        intake: { services: row.draft.serviceTypes, symptom: row.draft.symptom || null, onset: row.draft.onset || null, when: row.draft.when || [],
          codes: row.draft.codes || [], parts: row.draft.parts, notes: row.draft.notes || null, safetyFlags: row.draft.safetyFlags || [] },
        // Before booking: ZIP + city + the area rounded to ~1 km (approxLocation), never the address.
        zip: row.draft.zip, city: row.draft.city || null, location: approxLocation(row.request?.location),
        windowStart: row.draft.windowStart, windowEnd: row.draft.windowEnd, slotLabel: row.draft.slotLabel || null, status,
        questions: (row.questions || []).filter((x) => x.from === "customer" || x.mechanicUserId === mechanicUserId).map((x) => ({ at: x.at, from: x.from, text: x.text })),
        myQuote: q ? { version: q.version, status: myQuoteStatus, lines: q.lines, total: q.total, diagnosticOnly: !!q.diagnosticOnly,
          slotStart: q.slotStart, slotEnd: q.slotEnd, note: q.note || null, expiresAt: q.expiresAt, diagnosticFeeCredit: q.diagnosticFeeCredit || 0 } : null,
      });
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** Common gate for a mechanic acting on a quote request. Returns {row, inv} or an error. */
  async function openForMechanic(mechanicUserId, requestId, now) {
    const inv = await inviteFor(mechanicUserId, requestId);
    if (!inv) return { e: err(404, "not_found") };
    const row = await getRow(requestId);
    if (!row) return { e: err(404, "not_found") };
    if (row.status === "expired" || (row.status === "awaiting_quote" && Date.parse(row.offerExpiresAt) <= now)) return { e: err(409, "request_expired") };
    if (!QUOTE_OPEN.has(row.status) || inv.status === "declined") return { e: err(409, "request_closed") };
    return { row, inv };
  }

  async function mechanicAction(action, mechanicUserId, b, now) {
    const opKey = str(b.idempotencyKey, 80);
    const { serviceRequests } = await loadAll(["serviceRequests"]);
    const sr = serviceRequests.value;

    if (action === "request-change") {
      const job = await getJob(str(b.jobId, 80));
      if (!job || job.mechanicUserId !== mechanicUserId || job.kind !== "service") return err(404, "not_found");
      if (!["arrived", "in_progress"].includes(job.status)) return err(409, "job_not_in_progress", { status: job.status });
      if (job.pendingChange?.status === "pending") {
        return opKey && job.pendingChange.opKey === opKey ? { http: 200, idempotent: true, jobId: job.jobId, pendingChange: job.pendingChange } : err(409, "change_pending");
      }
      const v = validateLines(b.lines, sr);
      if (v.errors.length) return err(400, "invalid_lines", { details: v.errors });
      const pc = { version: (job.pendingChange?.version || 0) + 1, status: "pending", lines: v.lines, total: v.total, note: str(b.note, 500) || null, at: iso(now), opKey: opKey || null };
      try {
        await ddb.send(new UpdateCommand({ TableName: T.job, Key: { jobId: job.jobId }, UpdateExpression: "SET pendingChange = :pc, updatedAt = :now",
          ConditionExpression: "mechanicUserId = :me AND (attribute_not_exists(pendingChange) OR pendingChange.#s <> :p)",
          ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":pc": pc, ":now": iso(now), ":me": mechanicUserId, ":p": "pending" } }));
      } catch (e) { if (ccf(e)) return err(409, "change_pending"); throw e; }
      await update(job.requestId, { updatedAt: iso(now) }, { timeline: [ev("change_requested", now, { version: pc.version, amount: pc.total })] });
      await cpush(job.customerUserId, "change_requested", { requestId: job.requestId });
      return { http: 200, jobId: job.jobId, pendingChange: pc };
    }

    const requestId = str(b.requestId, 80);
    const g = await openForMechanic(mechanicUserId, requestId, now);
    if (g.e) {
      // A retried send-quote after the customer already moved on is still "done".
      if (opKey && g.e.http === 409) { const row = await getRow(requestId); if (seen(row || {}, opKey)) return { http: 200, idempotent: true }; }
      return g.e;
    }
    const { row } = g;
    if (seen(row, opKey)) return { http: 200, idempotent: true, myQuote: row.quotes?.[mechanicUserId] || null };

    if (action === "send-quote") {
      const v = validateLines(b.lines, sr);
      if (v.errors.length) return err(400, "invalid_lines", { details: v.errors });
      const cr = cleanCredit(b.diagnosticFeeCredit, v.total);
      if (cr.error) return err(400, "invalid_credit", { details: [cr.error] });
      const se = slotError(b.slotStart, b.slotEnd, row.draft, now);
      if (se) return err(se === "slot_outside_window" ? 409 : 400, se);
      const prev = row.quotes?.[mechanicUserId];
      const q = nextQuote(prev, { lines: v.lines, total: v.total, diagnosticOnly: b.diagnosticOnly, slotStart: new Date(b.slotStart).toISOString(),
        slotEnd: new Date(b.slotEnd).toISOString(), note: b.note }, sr, now);
      if (cr.credit > 0) q.diagnosticFeeCredit = cr.credit;
      const quotes = { ...(row.quotes || {}), [mechanicUserId]: q };
      const deadline = Math.max(...liveQuotes({ quotes }, now).map((x) => Date.parse(x.expiresAt)));
      const wasReady = row.status === "quote_ready";
      try {
        // Guarded on the version this mechanic last sent, so two taps cannot both become v2.
        await update(requestId, { quotes, status: "quote_ready", openOffer: "q", offerExpiresAt: iso(deadline), updatedAt: iso(now) },
          prev
            ? { cond: "#s = :st AND quotes.#mq.version = :pv", values: { ":st": row.status, ":pv": prev.version }, names: { "#mq": mechanicUserId },
              opKey, timeline: [ev("quote_sent", now, { version: q.version })] }
            : { cond: "#s = :st AND attribute_not_exists(quotes.#mq)", values: { ":st": row.status }, names: { "#mq": mechanicUserId },
              opKey, timeline: [ev("quote_sent", now, { version: q.version })] });
      } catch (e) { if (ccf(e)) return err(409, "request_changed_retry"); throw e; }
      await ddb.send(new UpdateCommand({ TableName: T.quoteInvite, Key: { mechanicUserId, requestId }, UpdateExpression: "SET #s = :q, quotedAt = :now",
        ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":q": "quoted", ":now": iso(now) } }));
      if (!wasReady) await cpush(row.customerUserId, "quote_ready", { requestId });
      if (!wasReady && sr.emails) {
        await email("quote_ready", row.customerEmail, row.customerUserId, { firstName: row.customerFirstName,
          service: (await labelsOf(row.draft.serviceTypes)).join(" + ") || "your request", vehicle: row.draft.vehicle, total: q.total });
      }
      return { http: 200, requestId, myQuote: { ...q, status: "sent" } };
    }

    if (action === "decline-request") {
      await ddb.send(new UpdateCommand({ TableName: T.quoteInvite, Key: { mechanicUserId, requestId }, UpdateExpression: "SET #s = :d, declinedAt = :now, reason = :r",
        ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":d": "declined", ":now": iso(now), ":r": str(b.reason, 200) || null } }));
      const quotes = { ...(row.quotes || {}) };
      if (quotes[mechanicUserId]?.status === "sent") quotes[mechanicUserId] = { ...quotes[mechanicUserId], status: "withdrawn" };
      const declined = new Set([...(row.declinedBy || []), mechanicUserId]);
      const live = liveQuotes({ quotes }, now).length;
      const allDone = (row.quoteInvites || []).every((id) => declined.has(id));
      const status = live ? "quote_ready" : allDone ? "declined" : row.status === "quote_ready" ? "awaiting_quote" : row.status;
      await update(requestId, { quotes, declinedBy: [...declined], status, updatedAt: iso(now) },
        { cond: "#s = :st", values: { ":st": row.status }, opKey, remove: status === "declined" ? ["openOffer", "offerExpiresAt"] : [],
          timeline: status === "declined" ? [ev("declined", now, { reason: "no_mechanic_will_quote" })] : [] });
      return { http: 200, requestId, status: "declined" };
    }

    if (action === "ask-question") {
      const text = str(b.text, 500);
      if (!text) return err(400, "text required");
      const p = await getProfile(mechanicUserId);
      const q = { questionId: `qa_${randomUUID()}`, at: iso(now), from: "mechanic", mechanicUserId,
        firstName: firstNameOf(p?.kyc?.status === "VERIFIED" ? p.kyc.name : null) || firstNameOf(p?.contactName), text };
      const status = row.status === "awaiting_quote" ? "needs_clarification" : row.status;
      await update(requestId, { questions: [...(row.questions || []), q], status, updatedAt: iso(now) },
        { cond: "#s = :st", values: { ":st": row.status }, opKey, timeline: [ev("question", now, { by: "mechanic", text })] });
      return { http: 200, requestId, questionId: q.questionId };
    }
    return err(400, "unknown_action");
  }

  // ── sweep: quote deadlines (rides the existing every-minute sweep) ────────
  async function sweepQuotes(now) {
    const r = await ddb.send(new QueryCommand({ TableName: T.request, IndexName: "OpenOfferIndex",
      KeyConditionExpression: "openOffer = :o AND offerExpiresAt <= :now", ExpressionAttributeValues: { ":o": "q", ":now": iso(now) }, Limit: 50 }));
    const out = [];
    for (const k of r.Items || []) {
      const row = await getRow(k.requestId);
      if (!row || !QUOTE_OPEN.has(row.status) || row.offerExpiresAt !== k.offerExpiresAt) continue;
      const live = liveQuotes(row, now);
      try {
        if (live.length) {
          const next = Math.max(...live.map((x) => Date.parse(x.expiresAt)));
          await update(row.requestId, { status: "quote_ready", offerExpiresAt: iso(next), updatedAt: iso(now) },
            { cond: "#s = :st AND offerExpiresAt = :e", values: { ":st": row.status, ":e": row.offerExpiresAt } });
          out.push({ requestId: row.requestId, now: "quote_ready" });
        } else {
          await update(row.requestId, { status: "expired", updatedAt: iso(now) }, { cond: "#s = :st AND offerExpiresAt = :e",
            values: { ":st": row.status, ":e": row.offerExpiresAt }, remove: ["openOffer", "offerExpiresAt"],
            timeline: [ev("expired", now, { reason: Object.keys(row.quotes || {}).length ? "quote_not_accepted" : "no_quotes" })] });
          out.push({ requestId: row.requestId, now: "expired" });
        }
      } catch (e) { if (!ccf(e)) throw e; }
    }
    return { quotesSwept: out.length, quoteResults: out };
  }

  return { hooks, customerHttp, voucherHttp, pricePreview, quoteRequestsFor, mechanicAction, sweepQuotes, flush, completeService, getVoucher,
    writeServiceRecord, labelsOf };
}
