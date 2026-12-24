/**
 * Appointment reminders + time-based checks for booked service requests (Round 3, Dec 24 2026, DEV).
 * Config keys `reminders` {offsetsMinutes:[1440,120], email, push}, `liveLocation` {visibleMinutesBefore},
 * `cancellationPolicy` {noShowGraceMinutes}.
 *
 * PLAN, armed on the request row when it is booked and RE-ARMED on every reschedule:
 *   rem|<offset>|<start>   24 h and 2 h reminders: email + push to BOTH sides
 *   loc|<start>            the live-location window opens: customer push "Track your mechanic"
 *   nos|<start>            start + grace: a job still "booked" (mechanic never left) = mechanic no-show
 * Keys carry the start time, so a reschedule makes new keys and the old ones can never fire.
 *
 * DRIVEN by the existing every-minute EventBridge sweep (sweep-offers) through a sparse GSI on
 * CarsidoMechanicRequest_{env}: ReminderIndex (remindPk = "r", remindAt = next due ISO). An idle
 * minute reads nothing. Direct action {action:"sweep-reminders", now?} runs it with an injected clock (tests).
 *
 * IDEMPOTENT: each key is CLAIMED with a conditional list_append on remindersSent (NOT contains) BEFORE
 * anything is sent, so two overlapping sweeps can never send twice. Cancelled / completed requests are
 * disarmed (remindPk removed). A reminder found more than lateToleranceMinutes late (60) is skipped
 * (marked, not sent): "your appointment is in 24 h" three hours late is worse than nothing.
 */
const iso = (t) => new Date(t).toISOString();
const MIN = 60000;
export const LATE_TOLERANCE_MINUTES = 60;

/** The plan for an appointment starting at `startIso`. Items already in the past at arm time are dropped. */
export function planFor(startIso, { reminders, liveLocation, cancellationPolicy }, now) {
  const start = Date.parse(startIso);
  const out = [];
  for (const off of reminders?.offsetsMinutes || []) {
    const at = start - off * MIN;
    if (at > now) out.push({ key: `rem|${off}|${startIso}`, kind: "reminder", offset: off, at: iso(at) });
  }
  const loc = start - (liveLocation?.visibleMinutesBefore ?? 20) * MIN;
  if (loc > now) out.push({ key: `loc|${startIso}`, kind: "location", at: iso(loc) });
  out.push({ key: `nos|${startIso}`, kind: "noshow", at: iso(start + (cancellationPolicy?.noShowGraceMinutes ?? 15) * MIN) });
  return out.sort((a, b) => (a.at < b.at ? -1 : 1));
}

/** What to do now: {send:[items], skip:[items], nextAt}. `sent` = keys already claimed. */
export function dueItems(plan, sent, now, toleranceMin = LATE_TOLERANCE_MINUTES) {
  const done = new Set(sent || []);
  const send = [], skip = [];
  let nextAt = null;
  for (const it of plan || []) {
    if (done.has(it.key)) continue;
    const at = Date.parse(it.at);
    if (at > now) { if (!nextAt || it.at < nextAt) nextAt = it.at; continue; }
    // no-show checks never go stale; reminders/location do
    if (it.kind !== "noshow" && now - at > toleranceMin * MIN) skip.push(it); else send.push(it);
  }
  return { send, skip, nextAt };
}

/** Reminder copy. No address, no prices. `who` = customer | mechanic. */
export function reminderCopy(who, offset, p) {
  const span = offset >= 1440 ? "tomorrow" : offset >= 60 ? `in ${Math.round(offset / 60)} hours` : `in ${offset} minutes`;
  const car = p.vehicle ? `${p.vehicle.year} ${p.vehicle.make} ${p.vehicle.model}` : "your car";
  if (who === "customer") return {
    subject: offset >= 1440 ? "Reminder: your Carsido service is tomorrow" : "Reminder: your Carsido mechanic comes soon",
    heading: offset >= 1440 ? "Your service is tomorrow" : "Your mechanic comes soon",
    body: `${p.service} for ${car} is ${span}${p.when ? `, ${p.when}` : ""}. Need to change it? Changes more than 24 hours ahead are free.`,
    cta: "See your appointment", push: { title: offset >= 1440 ? "Service tomorrow" : "Your mechanic comes soon", body: `${p.service} · ${p.when || span}` } };
  return {
    subject: offset >= 1440 ? "Reminder: Carsido job tomorrow" : "Reminder: Carsido job soon", heading: offset >= 1440 ? "Job tomorrow" : "Job soon",
    body: `${p.service} for a ${car} is ${span}${p.when ? `, ${p.when}` : ""}. The address is in the Carsido Mechanic app.`,
    cta: "Open Carsido Mechanic", mechanic: true, push: { title: offset >= 1440 ? "Job tomorrow" : "Job soon", body: `${p.service} · ${p.when || span}` } };
}

/**
 * deps: ddb, T, cmd {GetCommand, QueryCommand, UpdateCommand}, loadAll, getProfile,
 * notifyCustomer(id, kind, data), pushMechanic(id, kind, payload), email(kind, to, userId, p),
 * labelsOf(keys), formatLocalTime(iso, tz), onMechanicNoShow(row, job, now)
 */
export function makeReminders(deps) {
  const { ddb, T, cmd, loadAll } = deps;
  const { GetCommand, QueryCommand, UpdateCommand } = cmd;
  const cfgs = async () => {
    const c = await loadAll(["reminders", "liveLocation", "cancellationPolicy"]);
    return { reminders: c.reminders.value, liveLocation: c.liveLocation.value, cancellationPolicy: c.cancellationPolicy.value };
  };

  /** (Re-)arm the plan for a booked request. Keeps the sent list (keys of the old start never match again). */
  async function arm(requestId, startIso, now) {
    const plan = planFor(startIso, await cfgs(), now);
    const next = plan[0]?.at;
    await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId },
      UpdateExpression: next ? "SET reminderPlan = :p, remindPk = :r, remindAt = :a" : "SET reminderPlan = :p REMOVE remindPk, remindAt",
      ExpressionAttributeValues: next ? { ":p": plan, ":r": "r", ":a": next } : { ":p": plan } }));
    return plan;
  }
  async function disarm(requestId) {
    await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId }, UpdateExpression: "REMOVE remindPk, remindAt",
      ConditionExpression: "attribute_exists(requestId)" })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; });
  }

  /** Claim a key (true = this sweep owns it and must act). */
  async function claim(requestId, key, now) {
    try {
      await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId },
        UpdateExpression: "SET remindersSent = list_append(if_not_exists(remindersSent, :e), :k), remindedAt = :now",
        ConditionExpression: "NOT contains(remindersSent, :key)",
        ExpressionAttributeValues: { ":e": [], ":k": [key], ":key": key, ":now": iso(now) } }));
      return true;
    } catch (e) { if (e.name === "ConditionalCheckFailedException") return false; throw e; }
  }

  async function sendReminder(row, job, it, rc) {
    const p = await deps.getProfile(job.mechanicUserId).catch(() => null);
    const service = (await deps.labelsOf(row.draft?.serviceTypes || row.request?.serviceTypes)).join(" + ") || "Service";
    const out = {};
    const cWhen = deps.formatLocalTime(job.startAt, p?.timeZone || "America/Los_Angeles");
    const cust = reminderCopy("customer", it.offset, { service, vehicle: row.draft?.vehicle, when: cWhen });
    const mech = reminderCopy("mechanic", it.offset, { service, vehicle: row.draft?.vehicle, when: cWhen });
    if (rc.push) {
      out.customerPush = await deps.notifyCustomer(row.customerUserId, "reminder", { requestId: row.requestId, text: cust.push }).catch((e) => ({ error: e.message }));
      out.mechanicPush = await deps.pushMechanic(job.mechanicUserId, "reminder", { text: { ...mech.push, data: { type: "job", jobId: job.jobId } } }).catch((e) => ({ error: e.message }));
    }
    if (rc.email) {
      if (row.customerEmail) out.customerEmail = await deps.email("reminder", row.customerEmail, row.customerUserId, { firstName: row.customerFirstName, copy: cust }).catch((e) => ({ error: e.message }));
      if (p?.contactEmail) out.mechanicEmail = await deps.email("reminder", p.contactEmail, job.mechanicUserId, { copy: mech }).catch((e) => ({ error: e.message }));
    }
    return out;
  }

  /** One request: act on due keys, then set the next due time (or disarm). */
  async function processRow(requestId, now) {
    const row = (await ddb.send(new GetCommand({ TableName: T.request, Key: { requestId } }))).Item;
    if (!row) return { requestId, gone: true };
    const job = row.jobId ? (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId: row.jobId } }))).Item : null;
    if (row.status !== "booked" || !job || ["cancelled", "completed"].includes(job.status)) {
      await disarm(requestId);
      return { requestId, disarmed: row.status };
    }
    // Plan items of an older start (a reschedule that did not re-arm yet) are ignored.
    const plan = (row.reminderPlan || []).filter((it) => it.key.endsWith(`|${job.startAt}`));
    const { send, skip } = dueItems(plan, row.remindersSent, now);
    const rc = (await cfgs()).reminders;
    const acted = [];
    for (const it of [...skip, ...send]) {
      if (!(await claim(requestId, it.key, now))) continue; // another sweep has it
      if (skip.includes(it)) { acted.push({ key: it.key, skipped: "late" }); continue; }
      if (it.kind === "reminder") acted.push({ key: it.key, sent: await sendReminder(row, job, it, rc) });
      else if (it.kind === "location") {
        if (["booked", "en_route"].includes(job.status)) await deps.notifyCustomer(row.customerUserId, "location_available", { requestId }).catch(() => {});
        acted.push({ key: it.key, sent: "location_available" });
      } else if (it.kind === "noshow") {
        acted.push({ key: it.key, noShow: job.status === "booked" ? await deps.onMechanicNoShow(row, job, now) : { skipped: job.status } });
      }
    }
    const fresh = (await ddb.send(new GetCommand({ TableName: T.request, Key: { requestId } }))).Item;
    const freshJob = fresh?.jobId ? (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId: fresh.jobId } }))).Item : null;
    const freshPlan = (fresh?.reminderPlan || []).filter((it) => freshJob && it.key.endsWith(`|${freshJob.startAt}`));
    const left = dueItems(freshPlan, fresh?.remindersSent, now);
    if (fresh?.status === "booked" && (left.nextAt || left.send.length)) {
      await ddb.send(new UpdateCommand({ TableName: T.request, Key: { requestId }, UpdateExpression: "SET remindPk = :r, remindAt = :a",
        ExpressionAttributeValues: { ":r": "r", ":a": left.send.length ? iso(now) : left.nextAt } }));
    } else if (fresh && fresh.remindPk) await disarm(requestId);
    return { requestId, acted };
  }

  /** `only` (tests): process just these request ids, so an injected future clock never touches anyone else's rows. */
  async function sweep(now, { only } = {}) {
    const keys = only ? only.map((requestId) => ({ requestId })) : (await ddb.send(new QueryCommand({ TableName: T.request, IndexName: "ReminderIndex",
      KeyConditionExpression: "remindPk = :r AND remindAt <= :now", ExpressionAttributeValues: { ":r": "r", ":now": iso(now) }, Limit: 100 }))).Items || [];
    const out = [];
    for (const k of keys) {
      try { out.push(await processRow(k.requestId, now)); } catch (e) { console.warn(JSON.stringify({ reminders: "row_failed", requestId: k.requestId, error: e.message })); }
    }
    return { remindersSwept: out.length, reminderResults: out };
  }

  return { arm, disarm, sweep, processRow };
}
