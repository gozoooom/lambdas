/**
 * Round 3 (backend B, Dec 24 2026, DEV): wires policy, offenders, reminders, live location, web push and
 * findings together with ONE set of dependencies from index.mjs, so the shared files only call
 * `extras.*`. Every module is SDK-free (commands are passed in) and unit-tested in test.mjs.
 *
 * deps: ddb, T, env, cmd {GetCommand, PutCommand, QueryCommand, UpdateCommand, DeleteCommand, TransactWriteCommand},
 *   loadAll(keys), getProfile(id), runMatchFor(request, now, profile), dispatcher(), pushMechanic(id, kind, payload),
 *   email(kind, to, userId, p), getSecret(name), presignPut(key, type), presignGet(key), headObject(key),
 *   labelsOf(keys), formatLocalTime(iso, tz), writeRecord(row, job, now, opts), onRequestEnded(row, status, now),
 *   chargeLateFee?(requestId, reason, amount)  <- backend A (payments); absent = fee kept as "pending_charge"
 *   phonePush?  makePhonePush(...) (phonePush.mjs): consumer-app push alongside web push
 */
import { makeOffenders } from "./offenders.mjs";
import { makeReminders } from "./reminders.mjs";
import { makeLiveLocation, sharingOn } from "./liveLocation.mjs";
import { makeWebPush } from "./webPush.mjs";
import { makeFindings } from "./findings.mjs";
import { makePolicy } from "./policy.mjs";
import { profilePhotoMissing } from "./onboarding.mjs";

export function makeExtras(deps) {
  const webPush = makeWebPush({ ddb: deps.ddb, T: deps.T, cmd: deps.cmd, env: deps.env, getSecret: deps.getSecret });
  // Every customer service update goes to the browser (web push) AND the consumer app (phone push,
  // phonePush.mjs; deps.phonePush, absent in unit tests). Each side is best effort and never throws.
  const notifyCustomer = async (id, kind, data) => {
    const [web, phone] = await Promise.all([
      webPush.sendToCustomer(id, kind, data),
      deps.phonePush ? deps.phonePush.sendToCustomer(id, kind, data) : Promise.resolve(null),
    ]);
    return phone ? { ...web, phone } : web;
  };
  const pushMechanic = (id, kind, payload) => deps.pushMechanic(id, kind, payload);
  const offenders = makeOffenders({ ddb: deps.ddb, T: deps.T, cmd: deps.cmd, loadAll: deps.loadAll, getProfile: deps.getProfile,
    notifyCustomer, pushMechanic, email: deps.email, displayFor: deps.displayFor, requestFee: deps.requestFee });
  let policy;
  const reminders = makeReminders({ ddb: deps.ddb, T: deps.T, cmd: deps.cmd, loadAll: deps.loadAll, getProfile: deps.getProfile,
    notifyCustomer, pushMechanic, email: deps.email, labelsOf: deps.labelsOf, formatLocalTime: deps.formatLocalTime,
    onMechanicNoShow: (row, job, now) => policy.mechanicNoShowSweep(row, job, now) });
  const live = makeLiveLocation({ ddb: deps.ddb, T: deps.T, cmd: deps.cmd, loadAll: deps.loadAll });
  const findings = makeFindings({ ddb: deps.ddb, T: deps.T, cmd: deps.cmd, presignPut: deps.presignPut, presignGet: deps.presignGet,
    headObject: deps.headObject, writeRecord: deps.writeRecord, notifyCustomer });
  policy = makePolicy({ ddb: deps.ddb, T: deps.T, cmd: deps.cmd, loadAll: deps.loadAll, getProfile: deps.getProfile, runMatchFor: deps.runMatchFor,
    dispatcher: deps.dispatcher, offenders, reminders, onRequestEnded: deps.onRequestEnded, chargeLateFee: deps.chargeLateFee || null,
    notify: {
      customer: notifyCustomer,
      mechanic: async (id, kind, p) => {
        const label = p.serviceTypes ? (await deps.labelsOf(p.serviceTypes).catch(() => [])).join(" + ") : null;
        return pushMechanic(id, kind, { ...p, text: mechanicText(kind, { ...p, label: label || p.label }) });
      },
    } });

  /**
   * Can this mechanic take a job right now? null = yes, else the error code. Used by every accept path
   * (accept-offer, send-quote, and bookFor for instant-book + quote acceptance).
   */
  function takeJobsGate(profile, identityCfg = null) {
    if (!profile) return "no_profile";
    if (profile.standing === "paused") return "mechanic_paused";
    if (!sharingOn(profile)) return "location_sharing_required";
    // Dec 27 2026: customers see who is coming. identityCfg null = caller did not load config (no photo check).
    if (identityCfg && profilePhotoMissing(profile, identityCfg)) return "profile_photo_required";
    return null;
  }

  /** takeJobsGate with the identity config loaded (the profile-photo rule). */
  async function takeJobsGateNow(profile) {
    const { identity } = await deps.loadAll(["identity"]);
    return takeJobsGate(profile, identity.value);
  }

  return { webPush, notifyCustomer, offenders, reminders, live, findings, policy, takeJobsGate, takeJobsGateNow };
}

/** Expo push text for the mechanic-side kinds this round adds. Service words only, never the address. */
export function mechanicText(kind, p = {}) {
  const label = p.label || "Service";
  switch (kind) {
    case "reschedule_requested": return { title: "Reschedule requested", body: `${label}. The customer asked for a new time. Tap to accept or decline.`, data: { type: "job", jobId: p.jobId } };
    case "reschedule_accepted": return { title: "New time accepted", body: `${label}. The customer accepted your new time.`, data: { type: "job", jobId: p.jobId } };
    case "reschedule_declined": return { title: "New time declined", body: `${label}. The customer kept the original time.`, data: { type: "job", jobId: p.jobId } };
    case "mechanic_no_show": return { title: "Job marked missed", body: `${label}. You didn't start the trip in time, so the customer was re-matched.`, data: { type: "standing" } };
    default: return null;
  }
}
