/**
 * Onboarding I/O: credentials, background check, levels, the $20 activation bonus.
 * The decisions are in onboarding.mjs (pure, unit-tested); this file loads rows,
 * calls them, and writes the result.
 *
 * refresh(mechanicUserId) is the ONE place that recomputes a mechanic's standing:
 * eligible service classes (the matcher's state-law gate), level, badges and the
 * activation bonus. Every event that can change any of them calls it: a credential
 * added/reviewed/expired, a background-check change, a complaint, a completed job,
 * a revealed rating, the daily sweep. Recomputing from scratch every time means
 * there is no "forgot to update the level when X happened" bug to have.
 *
 * ACTIVATION MONEY PATH. Reserve, earn and forfeit are each ONE DynamoDB
 * transaction over the profile, the spot counter and the reward row in
 * ZoooomMechanicReward_{env}. The reward row is what pays: HELD while reserved
 * (no Slack), PENDING_ISSUE when earned (ZoooomMechanicRewardNotify posts "issue
 * the Tremendous card" to #mechanic-rewards off the table stream), VOID when
 * forfeited. rewardId = mobile_activation#<mechanicUserId>, so a mechanic can
 * hold at most one, and it can never collide with the shop program's
 * activation#<masterMechanicId> rows.
 */
import { randomUUID } from "node:crypto";
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { eligibility, computeLevel, badges, activationStep, licenseRequirementMet, stateRule, nameMatches, profilePhotoMissing, profilePhotoRequired } from "./onboarding.mjs";

const ACCT = "754623618539";
const s3 = new S3Client({ region: process.env.AWS_REGION || "us-west-2" });
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/heic": "heic", "application/pdf": "pdf" };
const iso = (t) => new Date(t).toISOString();
const str = (v, max = 120) => (typeof v === "string" ? v.slice(0, max).trim() : undefined);
const STATES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" "));

export function makeOnboarding({ ddb, T, loadAll, getProfile, cmd }) {
  const { GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand, DeleteCommand } = cmd;
  const bucket = `carsido-mechanic-credentials-${T.env}-${ACCT}`;
  const credTable = `CarsidoMechanicCredential_${T.env}`;
  const counterTable = `CarsidoMechanicCounter_${T.env}`;
  const rewardTable = `ZoooomMechanicReward_${T.env}`;

  async function credentials(mechanicUserId) {
    const out = [];
    let ExclusiveStartKey;
    do {
      const r = await ddb.send(new QueryCommand({ TableName: credTable, KeyConditionExpression: "mechanicUserId = :m",
        ExpressionAttributeValues: { ":m": mechanicUserId }, ExclusiveStartKey }));
      out.push(...(r.Items || []));
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out;
  }

  /** What the mechanic sees about one credential: never the file key or staff notes beyond the reason. */
  const credentialView = (c) => ({
    credentialId: c.credentialId, type: c.type, state: c.state || null, number: c.number || null, expiresAt: c.expiresAt || null,
    aseAreas: c.aseAreas || null, school: c.school || null, status: c.status, submittedAt: c.submittedAt,
    reviewedAt: c.reviewedAt || null, rejectReason: c.status === "rejected" ? c.reviewNote || null : null,
    hasFile: !!(c.fileKeys || []).length,
    holderName: c.holderName || c.attestation?.signedName || null,
    nameMatch: c.nameMatch ?? null,
  });

  async function spotsLeft(cfg) {
    const r = await ddb.send(new GetCommand({ TableName: counterTable, Key: { counterKey: `activation#${cfg.campaignId}` } }));
    return Math.max(0, cfg.spotLimit - (r.Item?.held || 0));
  }

  /** The public offer for the website counter. null when it is over. */
  async function publicOffer(now) {
    const { activation } = await loadAll(["activation"]);
    const a = activation.value;
    if (!a.enabled || now > Date.parse(a.signupEndsAt)) return null;
    const left = await spotsLeft(a);
    return { amountUsd: a.amountUsd, spotLimit: a.spotLimit, spotsLeft: left, signupEndsAt: a.signupEndsAt, open: left > 0 && now >= Date.parse(a.startsAt) };
  }

  // ── activation transactions ───────────────────────────────────────────────
  async function reserve(p, a, now) {
    const counterKey = `activation#${a.campaignId}`;
    const rewardId = `mobile_activation#${p.mechanicUserId}`;
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: [
        { Update: { TableName: counterTable, Key: { counterKey },
          UpdateExpression: "ADD held :one SET updatedAt = :now",
          ConditionExpression: "attribute_not_exists(held) OR held < :limit",
          ExpressionAttributeValues: { ":one": 1, ":limit": a.spotLimit, ":now": iso(now) } } },
        { Update: { TableName: T.profile, Key: { mechanicUserId: p.mechanicUserId },
          UpdateExpression: "SET activation = :act",
          ConditionExpression: "attribute_not_exists(activation)",
          ExpressionAttributeValues: { ":act": { status: "reserved", campaignId: a.campaignId, amountUsd: a.amountUsd, reservedAt: iso(now), rewardId } } } },
        { Put: { TableName: rewardTable, ConditionExpression: "attribute_not_exists(rewardId)", Item: {
          rewardId, masterMechanicId: p.masterMechanicId, mechanicUserId: p.mechanicUserId, type: "ACTIVATION_BONUS",
          source: "mobile_activation", campaignId: a.campaignId, amountUsd: a.amountUsd, status: "HELD",
          holdReason: "Reserved at sign-up; paid when activated",
          reason: `Mobile mechanic $${a.amountUsd} activation bonus (${a.campaignId})`,
          shopName: p.contactName || null, contactName: p.contactName || null, email: p.contactEmail || null,
          createdAt: iso(now) } } },
      ] }));
      return { reserved: true };
    } catch (e) {
      if (e.name !== "TransactionCanceledException") throw e;
      const reasons = (e.CancellationReasons || []).map((r) => r.Code);
      if (reasons[0] === "ConditionalCheckFailed") {
        // Out of spots: remember that, so we do not retry on every refresh.
        await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: p.mechanicUserId },
          UpdateExpression: "SET activation = :act", ConditionExpression: "attribute_not_exists(activation)",
          ExpressionAttributeValues: { ":act": { status: "not_eligible", reason: "no_spots_left", campaignId: a.campaignId, at: iso(now) } } })).catch(() => {});
        return { reserved: false, reason: "no_spots_left" };
      }
      return { reserved: false, reason: "already_has_activation" };
    }
  }

  async function earn(p, trigger, now) {
    const act = p.activation;
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: [
        { Update: { TableName: T.profile, Key: { mechanicUserId: p.mechanicUserId },
          UpdateExpression: "SET activation.#s = :earned, activation.earnedAt = :now, activation.#t = :trigger",
          ConditionExpression: "activation.#s = :reserved",
          ExpressionAttributeNames: { "#s": "status", "#t": "trigger" },
          ExpressionAttributeValues: { ":earned": "earned", ":reserved": "reserved", ":now": iso(now), ":trigger": trigger } } },
        { Update: { TableName: rewardTable, Key: { rewardId: act.rewardId },
          UpdateExpression: "SET #s = :pending, earnedAt = :now, reason = :why REMOVE holdReason",
          ConditionExpression: "#s = :held",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":pending": "PENDING_ISSUE", ":held": "HELD", ":now": iso(now),
            ":why": `Mobile mechanic $${act.amountUsd} activation bonus: ${trigger === "license_verified" ? "license verified + background check clear" : "first paid job completed + background check clear"}. Send right away.` } } },
      ] }));
      return { earned: true, trigger };
    } catch (e) {
      if (e.name === "TransactionCanceledException") return { earned: false, reason: "state_changed" };
      throw e;
    }
  }

  async function forfeit(p, reason, now) {
    const act = p.activation;
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: [
        { Update: { TableName: T.profile, Key: { mechanicUserId: p.mechanicUserId },
          UpdateExpression: "SET activation.#s = :f, activation.forfeitedAt = :now, activation.forfeitReason = :r",
          ConditionExpression: "activation.#s = :reserved",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":f": "forfeited", ":reserved": "reserved", ":now": iso(now), ":r": reason } } },
        { Update: { TableName: rewardTable, Key: { rewardId: act.rewardId },
          UpdateExpression: "SET #s = :void, voidedAt = :now, voidReason = :r",
          ConditionExpression: "#s = :held",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":void": "VOID", ":held": "HELD", ":now": iso(now), ":r": reason } } },
        // The spot goes back to the pool (only reachable while sign-ups are open).
        { Update: { TableName: counterTable, Key: { counterKey: `activation#${act.campaignId}` },
          UpdateExpression: "ADD held :minus SET updatedAt = :now", ConditionExpression: "held > :zero",
          ExpressionAttributeValues: { ":minus": -1, ":zero": 0, ":now": iso(now) } } },
      ] }));
      return { forfeited: true, reason };
    } catch (e) {
      if (e.name === "TransactionCanceledException") return { forfeited: false, reason: "state_changed" };
      throw e;
    }
  }

  // ── the one recompute ─────────────────────────────────────────────────────
  async function refresh(mechanicUserId, now) {
    let p = await getProfile(mechanicUserId);
    if (!p) return { error: "no_profile" };
    const cfg = await loadAll(["stateRules", "credentials", "levels", "activation", "identity"]);
    const creds = await credentials(mechanicUserId);
    const el = eligibility({ stateRules: cfg.stateRules.value, state: p.serviceState, credentials: creds, backgroundCheck: p.backgroundCheck, now,
      identityVerified: p.kyc?.status === "VERIFIED", identityRequiredFor: cfg.identity.value.requiredForClasses });
    const lv = computeLevel({ levels: cfg.levels.value, profile: p, credentials: creds, now });
    const bd = badges({ credentials: creds, backgroundCheck: p.backgroundCheck, credentialTypes: cfg.credentials.value.types, now });

    const changed = JSON.stringify([p.eligibleClasses, p.level, p.badges]) !== JSON.stringify([el.eligibleClasses, lv.level, bd]);
    if (changed) {
      const levelChanged = p.level !== lv.level;
      await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId },
        UpdateExpression: `SET eligibleClasses = :e, #lv = :l, badges = :b, eligibilityVersion = :v, updatedAt = :now${levelChanged ? ", levelSince = :now" : ""}`,
        ExpressionAttributeNames: { "#lv": "level" },
        ExpressionAttributeValues: { ":e": el.eligibleClasses, ":l": lv.level, ":b": bd, ":v": cfg.stateRules.version, ":now": iso(now) } }));
    }

    // Activation bonus.
    const a = cfg.activation.value;
    const licenseState = p.serviceState ? stateRule(cfg.stateRules.value, p.serviceState).licenseState : false;
    const step = activationStep({
      activation: p.activation, cfg: a, profile: p, now, licenseState,
      licenseMet: p.serviceState ? licenseRequirementMet({ stateRules: cfg.stateRules.value, state: p.serviceState, credentials: creds, now }) : false,
      lowRating: p.lowestMechanicStars != null && p.lowestMechanicStars < a.forfeitBelowStars,
    });
    let activationResult = null;
    if (step.step === "reserve" && p.serviceState) activationResult = await reserve(p, a, now);
    else if (step.step === "earn") activationResult = await earn(p, step.trigger, now);
    else if (step.step === "forfeit") activationResult = await forfeit(p, step.reason, now);
    // A reservation can be earned in the same refresh (e.g. license already verified).
    if (activationResult?.reserved) return refresh(mechanicUserId, now);
    if (activationResult) p = await getProfile(mechanicUserId);

    return { profile: p, credentials: creds, eligibility: el, level: lv, badges: bd, activationStep: step, activationResult, config: cfg };
  }

  /** Everything the onboarding screens need, in one object. */
  /** A new mechanic (no profile yet): the "not started" view, read-only, no writes. */
  async function blankState(now) {
    const p = {};
    const cfg = await loadAll(["stateRules", "credentials", "levels", "activation", "identity"]);
    const el = eligibility({ stateRules: cfg.stateRules.value, state: null, credentials: [], backgroundCheck: null, now,
      identityVerified: false, identityRequiredFor: cfg.identity.value.requiredForClasses });
    const lv = computeLevel({ levels: cfg.levels.value, profile: p, credentials: [], now });
    const bd = badges({ credentials: [], backgroundCheck: null, credentialTypes: cfg.credentials.value.types, now });
    return { profile: p, credentials: [], eligibility: el, level: lv, badges: bd, activationStep: null, activationResult: null, config: cfg };
  }

  async function view(mechanicUserId, now, photoUrl = async () => null) {
    let r = await refresh(mechanicUserId, now);
    // Get verified is where the profile is created ("Where you work"), so a mechanic with no
    // profile yet must still get a view, or the screen can never load for them.
    if (r.error === "no_profile") r = await blankState(now);
    if (r.error) return r;
    const { profile: p, credentials: creds, eligibility: el, level: lv, badges: bd, config: cfg } = r;
    const rule = p.serviceState ? stateRule(cfg.stateRules.value, p.serviceState) : null;
    const act = p.activation || null;
    return {
      serviceState: p.serviceState || null,
      serviceCounty: p.serviceCountyFips ? { fips: p.serviceCountyFips, name: p.serviceCountyName } : null,
      stateRule: rule && { group: rule.group, licenseState: rule.licenseState, notes: rule.notes, classes: rule.classes },
      credentials: creds.map(credentialView),
      credentialsSkippedAt: p.credentialsSkippedAt || null,
      backgroundCheck: p.backgroundCheck ? { status: p.backgroundCheck.status, consentAt: p.backgroundCheck.consentAt || null } : { status: "not_started" },
      eligibleClasses: el.eligibleClasses,
      blocked: el.blocked,
      level: { id: lv.level, label: lv.label, next: lv.next, benefits: cfg.levels.value.benefits?.[lv.level] || [], sample: !!cfg.levels.value.sample },
      badges: bd,
      activation: act && {
        status: act.status, amountUsd: act.amountUsd ?? cfg.activation.value.amountUsd, reservedAt: act.reservedAt || null,
        earnedAt: act.earnedAt || null, forfeitReason: act.forfeitReason || null,
        earnBy: act.reservedAt ? iso(Date.parse(act.reservedAt) + cfg.activation.value.earnWithinDays * 86400000) : null,
        waitingFor: r.activationStep?.waiting || null,
        howToEarn: rule?.licenseState ? "license_verified" : "first_paid_job",
      },
      kyc: {
        // A skip is newer than any KYC activity (setKyc clears it), so it wins unless VERIFIED.
        status: p.kycSkippedAt && p.kyc?.status !== "VERIFIED" ? "skipped" : p.kyc?.status || "not_started",
        needsIdentity: p.kyc?.status !== "VERIFIED",
        name: p.kyc?.status === "VERIFIED" || p.kyc?.status === "REVIEW" ? p.kyc.name || null : null,
        verificationId: p.kyc?.status === "started" ? p.kyc.verificationId : null,
        skippedAt: p.kycSkippedAt || null,
      },
      profilePhoto: p.profilePhoto ? { status: p.profilePhoto.status, source: p.profilePhoto.source, similarity: p.profilePhoto.similarity ?? null,
        url: p.profilePhoto.status !== "rejected" ? await photoUrl(p.profilePhoto.key) : null } : null,
      photoOffer: p.photoOffer?.key ? { url: await photoUrl(p.photoOffer.key) } : null,
      // Dec 27 2026: an APPROVED photo is needed to take jobs (config identity.profilePhotoRequiredToTakeJobs).
      profilePhotoRequired: profilePhotoRequired(cfg.identity.value),
      takeJobsMissing: profilePhotoMissing(p, cfg.identity.value) ? ["profilePhoto"] : [],
      credentialTypes: cfg.credentials.value.types,
      config: { stateRules: cfg.stateRules.version, credentials: cfg.credentials.version, levels: cfg.levels.version, activation: cfg.activation.version },
    };
  }

  // ── mechanic actions ──────────────────────────────────────────────────────
  async function setServiceArea(p, { state, countyFips, countyName }, contact, now) {
    if (!STATES.has(state)) return { http: 400, error: "state: two-letter US state code" };
    if (countyFips !== undefined && !/^\d{5}$/.test(countyFips || "")) return { http: 400, error: "countyFips: 5 digits" };
    if (countyFips && countyFips.slice(0, 2) !== FIPS_STATE[state]) return { http: 400, error: "county_not_in_state" };
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: p.mechanicUserId },
      UpdateExpression: "SET serviceState = :s, serviceCountyFips = :c, serviceCountyName = :cn, contactName = if_not_exists(contactName, :name), contactEmail = :email, updatedAt = :now",
      ExpressionAttributeValues: { ":s": state, ":c": countyFips || null, ":cn": str(countyName, 80) || null,
        ":name": contact.name || null, ":email": contact.email || null, ":now": iso(now) } }));
    return { http: 200 };
  }

  async function uploadUrl(mechanicUserId, contentType) {
    const { credentials: c } = await loadAll(["credentials"]);
    if (!c.value.fileTypes.includes(contentType)) return { http: 400, error: "contentType", allowed: c.value.fileTypes };
    const fileKey = `cred/${mechanicUserId}/${randomUUID()}.${EXT[contentType] || "bin"}`;
    const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: fileKey, ContentType: contentType }), { expiresIn: 600 });
    return { http: 200, uploadUrl: url, fileKey, method: "PUT", headers: { "Content-Type": contentType }, maxMb: c.value.maxFileMb, expiresInSeconds: 600 };
  }

  async function addCredential(p, b, now) {
    const { credentials: c } = await loadAll(["credentials"]);
    const types = c.value.types;
    const type = str(b.type, 40), t = types[type];
    if (!t) return { http: 400, error: "unknown_type", types: Object.keys(types) };
    const err = [];
    const row = { mechanicUserId: p.mechanicUserId, credentialId: randomUUID(), type, submittedAt: iso(now) };
    row.state = str(b.state, 2) || p.serviceState || null;
    if (t.needsNumber) { row.number = str(b.number, 40); if (!row.number) err.push("number"); }
    if (t.needsExpiry && b.expiresAt) {
      if (Number.isNaN(Date.parse(b.expiresAt))) err.push("expiresAt: a date");
      else if (Date.parse(b.expiresAt) < now) err.push("expiresAt: already expired");
      else row.expiresAt = String(b.expiresAt).slice(0, 10);
    }
    if (t.needsAreas) {
      const areas = Array.isArray(b.aseAreas) ? [...new Set(b.aseAreas.map((x) => str(x, 4)))].filter((x) => t.areas.includes(x)) : [];
      if (!areas.length) err.push(`aseAreas: one or more of ${t.areas.join(", ")}`);
      row.aseAreas = areas;
    }
    if (t.needsSchool) { row.school = str(b.school, 120); if (!row.school) err.push("school"); }
    // The name printed on the document: checked against the verified ID.
    if (!t.attestation) { row.holderName = str(b.holderName, 120); if (!row.holderName) err.push("holderName: the name printed on the document"); }
    if (t.attestation) {
      const name = str(b.signedName, 80);
      if (!name || b.agree !== true) err.push("signedName + agree:true (the statement)");
      row.attestation = { text: t.text, signedName: name, signedAt: iso(now) };
    }
    if (t.needsFile) {
      const keys = (Array.isArray(b.fileKeys) ? b.fileKeys : []).map((k) => str(k, 200)).filter(Boolean).slice(0, 4);
      if (!keys.length) err.push("fileKeys: upload the document first (credential-upload-url)");
      for (const k of keys) {
        if (!k.startsWith(`cred/${p.mechanicUserId}/`)) { err.push("fileKeys: not your upload"); break; }
        try {
          const h = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: k }));
          if (h.ContentLength > c.value.maxFileMb * 1024 * 1024) {
            await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: k })).catch(() => {});
            err.push(`file over ${c.value.maxFileMb} MB`);
          }
        } catch { err.push("fileKeys: upload not found (it may have expired)"); }
      }
      row.fileKeys = keys;
    }
    if (err.length) return { http: 400, error: "invalid_credential", details: err };
    row.nameMatch = p.kyc?.status === "VERIFIED" ? nameMatches(p.kyc.name, row.holderName || row.attestation?.signedName) : null;
    // A signed statement is the credential itself: it counts once signed. Everything
    // else waits for staff ("verified license, not just upload": user, Dec 23 2026).
    if (t.attestation) Object.assign(row, { status: "verified", reviewedBy: "self_attested", reviewedAt: iso(now) });
    else Object.assign(row, { status: "submitted", pendingReview: "1" });
    await ddb.send(new PutCommand({ TableName: credTable, Item: row }));
    return { http: 201, credential: credentialView(row) };
  }

  async function removeCredential(mechanicUserId, credentialId) {
    const r = await ddb.send(new DeleteCommand({ TableName: credTable, Key: { mechanicUserId, credentialId }, ReturnValues: "ALL_OLD" }));
    if (!r.Attributes) return { http: 404, error: "not_found" };
    // Files stay (versioned bucket) as the record of what was submitted.
    return { http: 200, removed: credentialId };
  }

  async function skipCredentials(mechanicUserId, now) {
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId },
      UpdateExpression: "SET credentialsSkippedAt = :now", ExpressionAttributeValues: { ":now": iso(now) } }));
    return { http: 200 };
  }

  async function backgroundConsent(p, b, now) {
    const st = p.backgroundCheck?.status;
    if (["pending", "clear", "consider", "failed"].includes(st)) return { http: 409, error: "background_check_already_started", status: st };
    const name = str(b.signedName, 80), ver = str(b.disclosureVersion, 40);
    if (!name || !ver || b.agree !== true) return { http: 400, error: "signedName, disclosureVersion and agree:true required" };
    // FCRA: the standalone disclosure was shown (disclosureVersion) and authorized (signedName).
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: p.mechanicUserId },
      UpdateExpression: "SET backgroundCheck = :bg, updatedAt = :now",
      ExpressionAttributeValues: { ":bg": { status: "consented", consentAt: iso(now), disclosureVersion: ver, signedName: name, state: p.serviceState || null }, ":now": iso(now) } }));
    return { http: 200, backgroundCheck: { status: "consented" } };
  }

  // ── staff (direct invoke only) ────────────────────────────────────────────
  async function staffReview(b, now) {
    const id = str(b.mechanicUserId, 80), cid = str(b.credentialId, 80), by = str(b.by, 80);
    if (!id || !cid || !by) return { error: "mechanicUserId, credentialId, by required" };
    if (!["verified", "rejected"].includes(b.decision)) return { error: "decision: verified|rejected" };
    if (b.decision === "rejected" && !str(b.note, 300)) return { error: "note required to reject (the mechanic sees it)" };
    const cur = (await ddb.send(new GetCommand({ TableName: credTable, Key: { mechanicUserId: id, credentialId: cid } }))).Item;
    if (!cur) return { error: "not_found" };
    if (b.decision === "verified") {
      const owner = await getProfile(id);
      if (owner?.kyc?.status !== "VERIFIED") return { error: "identity_not_verified", detail: "The mechanic must pass the ID check before a credential can be verified (the name has to match)." };
      if (cur.nameMatch === false && !(b.overrideNameMatch === true && str(b.note, 300))) {
        return { error: "name_mismatch", detail: "The name on the document does not match the verified ID. Verify only with overrideNameMatch:true and a note (e.g. legal name change).", idName: owner.kyc.name, holderName: cur.holderName };
      }
    }
    const set = { status: b.decision, reviewedBy: by, reviewedAt: iso(now), reviewNote: str(b.note, 300) || null };
    if (b.expiresAt) set.expiresAt = String(b.expiresAt).slice(0, 10);
    if (Array.isArray(b.aseAreas)) set.aseAreas = b.aseAreas.map((x) => str(x, 4)).filter(Boolean);
    if (b.lookupChecked) set.lookupChecked = { url: str(b.lookupChecked, 300), at: iso(now) };
    if (b.decision === "verified" && cur.nameMatch === false) set.nameMatch = "override";
    const names = Object.fromEntries(Object.keys(set).map((k) => [`#${k}`, k]));
    await ddb.send(new UpdateCommand({ TableName: credTable, Key: { mechanicUserId: id, credentialId: cid },
      UpdateExpression: `SET ${Object.keys(set).map((k) => `#${k} = :${k}`).join(", ")} REMOVE pendingReview`,
      ExpressionAttributeNames: names, ExpressionAttributeValues: Object.fromEntries(Object.entries(set).map(([k, v]) => [`:${k}`, v])) }));
    // Verified ASE areas verify the matching skills too.
    let capabilities = null;
    if (b.decision === "verified" && cur.type === "ase") {
      const { credentials: c } = await loadAll(["credentials"]);
      const caps = new Set((set.aseAreas || cur.aseAreas || []).flatMap((a) => c.value.aseAreaCapabilities?.[a] || []));
      if (caps.size) {
        const p = await getProfile(id);
        const next = { ...(p?.capabilities || {}) };
        for (const k of caps) if (next[k]?.status !== "paused") next[k] = { status: "verified", by, note: `ASE ${cid}`, since: iso(now) };
        await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: id },
          UpdateExpression: "SET capabilities = :c", ExpressionAttributeValues: { ":c": next } }));
        capabilities = [...caps];
      }
    }
    const r = await refresh(id, now);
    return { ok: true, credential: credentialView({ ...cur, ...set }), capabilitiesVerified: capabilities, eligibleClasses: r.eligibility?.eligibleClasses,
      level: r.level?.level, activation: r.activationResult || r.activationStep };
  }

  async function staffQueue() {
    const r = await ddb.send(new QueryCommand({ TableName: credTable, IndexName: "PendingReviewIndex",
      KeyConditionExpression: "pendingReview = :p", ExpressionAttributeValues: { ":p": "1" } }));
    const owners = {};
    for (const id of new Set((r.Items || []).map((c) => c.mechanicUserId))) {
      const p = await getProfile(id);
      owners[id] = { kycStatus: p?.kyc?.status || (p?.kycSkippedAt ? "skipped" : "not_started"), idName: p?.kyc?.status === "VERIFIED" ? p.kyc.name || null : null,
        contactName: p?.contactName || null, serviceState: p?.serviceState || null };
    }
    return { pending: (r.Items || []).sort((a, b) => (a.submittedAt < b.submittedAt ? -1 : 1))
      .map((c) => ({ mechanicUserId: c.mechanicUserId, ...credentialView(c), fileKeys: c.fileKeys, owner: owners[c.mechanicUserId] })) };
  }

  async function staffFileUrl(b) {
    const k = str(b.fileKey, 200);
    if (!k?.startsWith("cred/")) return { error: "fileKey" };
    return { url: await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: k }), { expiresIn: 300 }), expiresInSeconds: 300 };
  }

  async function staffSetBackground(b, now) {
    const id = str(b.mechanicUserId, 80), by = str(b.by, 80);
    if (!id || !by) return { error: "mechanicUserId, by required" };
    // consider = the report needs a human look; failed = after the FCRA pre-adverse
    // notice + waiting period, the final adverse action. Never jump straight to failed.
    if (!["pending", "clear", "consider", "failed"].includes(b.status)) return { error: "status: pending|clear|consider|failed" };
    const p = await getProfile(id);
    if (!p) return { error: "no_profile" };
    if (b.status === "failed" && p.backgroundCheck?.status !== "consider") return { error: "failed only after consider (pre-adverse notice first)" };
    if (b.status !== "pending" && !p.backgroundCheck?.consentAt) return { error: "no consent on file" };
    const bg = { ...(p.backgroundCheck || {}), status: b.status, updatedAt: iso(now), by, vendorRef: str(b.vendorRef, 80) || p.backgroundCheck?.vendorRef || null,
      ...(b.status === "clear" ? { clearedAt: iso(now), recheckDue: iso(now + 365 * 86400000) } : {}) };
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: id },
      UpdateExpression: "SET backgroundCheck = :bg", ExpressionAttributeValues: { ":bg": bg } }));
    const r = await refresh(id, now);
    return { ok: true, backgroundCheck: { status: bg.status }, eligibleClasses: r.eligibility?.eligibleClasses, level: r.level?.level, activation: r.activationResult || r.activationStep };
  }

  async function staffComplaint(b, now, { clear = false } = {}) {
    const id = str(b.mechanicUserId, 80), by = str(b.by, 80);
    if (!id || !by) return { error: "mechanicUserId, by required" };
    const p = await getProfile(id);
    if (!p) return { error: "no_profile" };
    const list = [...(p.complaints || [])];
    if (clear) {
      const i = list.findIndex((c) => c.id === b.complaintId);
      if (i < 0) return { error: "complaint not found" };
      list[i] = { ...list[i], cleared: true, clearedBy: by, clearedAt: iso(now) };
    } else {
      if (!["safety", "fraud", "quality", "conduct"].includes(b.kind)) return { error: "kind: safety|fraud|quality|conduct" };
      list.push({ id: randomUUID(), kind: b.kind, by, note: str(b.note, 300) || null, at: iso(now), jobId: str(b.jobId, 80) || null });
    }
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId: id },
      UpdateExpression: "SET complaints = :c", ExpressionAttributeValues: { ":c": list.slice(-50) } }));
    const r = await refresh(id, now);
    return { ok: true, complaints: list.length, level: r.level?.level, activation: r.activationResult || r.activationStep };
  }

  /** A revealed customer rating. Keeps the lowest one, which can forfeit a reserved bonus. */
  async function onMechanicRated(mechanicUserId, stars, now) {
    if (typeof stars !== "number") return;
    await ddb.send(new UpdateCommand({ TableName: T.profile, Key: { mechanicUserId },
      UpdateExpression: "SET lowestMechanicStars = :s", ConditionExpression: "attribute_not_exists(lowestMechanicStars) OR lowestMechanicStars > :s",
      ExpressionAttributeValues: { ":s": stars } })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; });
    await refresh(mechanicUserId, now);
  }

  /** Daily: forfeit late reservations, expire lapsed credentials, recompute. */
  async function sweep(now) {
    const touched = new Set();
    let ExclusiveStartKey, expired = 0;
    do {
      const r = await ddb.send(new ScanCommand({ TableName: credTable, FilterExpression: "#s = :v AND expiresAt < :today",
        ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":v": "verified", ":today": iso(now).slice(0, 10) }, ExclusiveStartKey }));
      for (const c of r.Items || []) {
        await ddb.send(new UpdateCommand({ TableName: credTable, Key: { mechanicUserId: c.mechanicUserId, credentialId: c.credentialId },
          UpdateExpression: "SET #s = :e, expiredAt = :now", ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":e": "expired", ":now": iso(now) } }));
        touched.add(c.mechanicUserId); expired++;
      }
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    do {
      const r = await ddb.send(new ScanCommand({ TableName: T.profile, FilterExpression: "activation.#s = :r",
        ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":r": "reserved" }, ProjectionExpression: "mechanicUserId", ExclusiveStartKey }));
      for (const p of r.Items || []) touched.add(p.mechanicUserId);
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    const results = [];
    for (const id of touched) {
      const r = await refresh(id, now);
      if (r.activationResult) results.push({ mechanicUserId: id, ...r.activationResult });
    }
    return { credentialsExpired: expired, refreshed: touched.size, activationChanges: results };
  }

  return { refresh, view, publicOffer, spotsLeft, setServiceArea, uploadUrl, addCredential, removeCredential, skipCredentials,
    backgroundConsent, staffReview, staffQueue, staffFileUrl, staffSetBackground, staffComplaint, onMechanicRated, sweep, credentials };
}

// State postal code -> FIPS state prefix, to check a county belongs to the state.
const FIPS_STATE = { AL: "01", AK: "02", AZ: "04", AR: "05", CA: "06", CO: "08", CT: "09", DE: "10", DC: "11", FL: "12", GA: "13", HI: "15",
  ID: "16", IL: "17", IN: "18", IA: "19", KS: "20", KY: "21", LA: "22", ME: "23", MD: "24", MA: "25", MI: "26", MN: "27", MS: "28", MO: "29",
  MT: "30", NE: "31", NV: "32", NH: "33", NJ: "34", NM: "35", NY: "36", NC: "37", ND: "38", OH: "39", OK: "40", OR: "41", PA: "42", RI: "44",
  SC: "45", SD: "46", TN: "47", TX: "48", UT: "49", VT: "50", VA: "51", WA: "53", WV: "54", WI: "55", WY: "56" };
