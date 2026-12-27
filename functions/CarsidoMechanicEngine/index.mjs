/**
 * CarsidoMechanicEngine: the mobile-mechanic backend, phase 1 (dev first).
 * Mechanic settings, plan pricing from versioned config, and matching engine v1.
 *
 * HTTP (mechanic gateway h7g4lqgvof, ${stageVariables.lambdaAlias}):
 *   GET  /MechanicPlans                      PUBLIC. Current plan prices + launch offer + service catalog,
 *                                            for the sign-up screen. Says `sample:true` while prices are TBD.
 *   GET  /MechanicSettings?masterMechanicId= COGNITO. The caller's profile + effective plan + serviceArea:
 *                                            the area matching uses {source: shop_listing | jobs_setting | none,
 *                                            center, radiusMiles, listing, jobsRadiusLimitMiles, limitApplied}.
 *                                            ONE SERVICE AREA (Dec 26 2026): the shop listing's mobile area wins;
 *                                            update-settings {jobsRadiusLimitMiles: N | null} is only a tighter
 *                                            limit; homeBase + serviceRadiusMiles are the fallback with no listing area.
 *   POST /MechanicSettings {action, masterMechanicId, ...}  COGNITO.
 *        update-settings | set-taking-jobs | update-location | set-capabilities | choose-plan
 *        | register-device | unregister-device
 *        | add-calendar | remove-calendar | sync-calendars | calendar-feed-link {rotate?}
 *        | connect-google {code, codeVerifier, clientId, redirectUri}
 *        | connect-microsoft {code, codeVerifier, clientId, redirectUri}   Outlook (msCal.mjs)
 *        ONBOARDING (Dec 23 2026; rules in onboarding.mjs, I/O in onboardingStore.mjs):
 *        | set-service-area {state, countyFips}   first step; creates the profile, reserves a $20 spot
 *        | credential-upload-url {contentType}    10-min presigned PUT to the private bucket
 *        | add-credential {type, number?, expiresAt?, aseAreas?, school?, fileKeys?, signedName?, agree?}
 *        | remove-credential {credentialId} | skip-credentials | onboarding (the full view)
 *        | background-consent {signedName, disclosureVersion, agree}   FCRA authorization
 *        | local-pricing {countyFips? | state?}   local average + default prices (MECHANIC ONLY)
 *        | set-hourly-rate {hourlyRate|null}      own rate; answer says % above/below local
 *        IDENTITY (identity.mjs; the same KYC as buyers/sellers, via ZoooomKyc*):
 *        | kyc-start | kyc-upload {verificationId, type: DL_FRONT|DL_BACK|SELFIE, contentType, dataBase64}
 *        | kyc-liveness {verificationId} -> {livenessSessionId, region} | kyc-run {verificationId} | kyc-skip
 *        | photo-use-verification {accept} | photo-upload-url {contentType} | photo-submit {fileKey, source}
 *   GET  /ServiceCoverage?zip=94107          PUBLIC. Is the CONSUMER mobile-mechanic service available at
 *                                            this ZIP? {zip,state,available,regionId,regionName} | reason
 *                                            unknown_zip | not_launched | not_in_area. No zip -> {launched}.
 *                                            Never the region list. (coverage.mjs; config key serviceCoverage)
 *   POST /ServiceCoverage {zip, email, consentVersion?}  PUBLIC. "Notify me" opt-in, idempotent,
 *                                            <= 5 new sign-ups per email per day. -> {ok:true}
 *   GET  /MechanicCalendar?m=&t=             PUBLIC, token-checked. The mechanic's Carsido jobs as an
 *                                            iCal feed their own calendar app subscribes to.
 *   GET  /MechanicJobs?masterMechanicId=&from=&to=   COGNITO. My open offers + my jobs.
 *   POST /MechanicJobs {action, masterMechanicId, ...}  COGNITO.
 *        accept-offer | decline-offer | job-status | cancel-job | rate-customer
 *        CUSTOMER SERVICE REQUESTS (Dec 24 2026; serviceRequestsStore.mjs):
 *        | send-quote {requestId, lines[], diagnosticOnly, slotStart, slotEnd, note?, idempotencyKey?}
 *        | decline-request {requestId, reason} | ask-question {requestId, text}
 *        | request-change {jobId, lines[], note}        GET also returns quoteRequests[] (ZIP + city only)
 *        ADDRESS PRIVACY (Dec 26 2026): before a mechanic is booked, offers[] and quoteRequests[] carry no street
 *        address and no addressLabel: ZIP + city + `location` rounded to 2 decimals (~1 km, approximate:true).
 *        Only jobs[] (the mechanic's own booked jobs) carry the exact address. Pushes: service + time only.
 *   GET|POST /ServiceRequests                  CUSTOMER COGNITO (CognitoCustomerAuthorizer + customerAuth.mjs).
 *        GET [?requestId=] | POST {action: price-preview | submit | accept-quote | decline-quote
 *        | approve-change | cancel | reschedule | answer}. Contract: REQUESTS-CONTRACT.md.
 *   GET|POST /ServiceVoucher                   CUSTOMER COGNITO. The $25 voucher: status | {action:"claim"}.
 *   POST /ServicePricePreview                  PUBLIC. price-preview for a signed-out intake (no voucher).
 *   ROUND 3, backend B (Dec 24 2026, DEV; serviceExtras.mjs -> policy/offenders/reminders/liveLocation/webPush/findings):
 *   /ServiceRequests  POST cancel {confirmLateFee?} (late -> preview first) | reschedule (after booking = proposal)
 *                     | accept-reschedule | decline-reschedule {requestId, proposalId};  GET ?requestId=&location=1
 *                     -> live mechanic location in the window;  GET (list) adds standing {status, offenses90d}
 *   GET|POST /ServicePush   CUSTOMER COGNITO. {vapidPublicKey, phonePush} | {action: subscribe | unsubscribe}
 *                     PHONE PUSH (Dec 26 2026, phonePush.mjs): every customer update also goes to the consumer app
 *                     (SNS endpoints in MobileNotificationToken_<env>) unless notificationPreferences.servicePush
 *                     is false.  GET ?scope=phone -> {phonePush} | POST {action:"set-phone-push", enabled}
 *   /MechanicSettings  set-location-sharing {enabled, consentVersion} (required to take any job)
 *   /MechanicJobs      post-location {jobId, lat, lng, heading?, speed?} | propose-reschedule {jobId, windowStart,
 *                      windowEnd, reason} | accept-reschedule | decline-reschedule {jobId, proposalId, reason?}
 *                      | no-show {jobId} | findings-upload-url {jobId, contentType} | record-findings {jobId, notes,
 *                      codes[], photoKeys[]};  send-quote takes diagnosticFeeCredit;  GET adds standing
 *   ROUND 3, backend A (Dec 24 2026, DEV, Stripe TEST; payments.mjs rules, paymentsStore.mjs I/O, stripeClient.mjs):
 *   GET|POST /ServicePayments   CUSTOMER COGNITO. setup-intent | cards | set-default {paymentMethodId} | remove {id}
 *                     | retry {requestId} | payment-action {requestId, kind?}.  /ServiceRequests detail adds bill + payment;
 *                     submit / accept-quote -> 402 card_required without a saved card (payments.requireCardToSubmit)
 *   /MechanicSettings  connect-onboarding-link {returnUrl, refreshUrl} | connect-status (Stripe Connect Express)
 *   /MechanicSettings  earnings-summary -> {connected, currency:"usd", weekEarned, weekStart, payouts:[{id, amount, status,
 *                      arrivalDate, createdAt}], payoutsUnavailable?}  (Dec 26 2026, app redesign) weekEarned = the caller's
 *                      own take-home from completed, charged service jobs since Monday 00:00 in their time zone;
 *                      payouts = Stripe payouts on THEIR connected account (limit 20). Not connected -> zeros.
 *                      | acknowledge-fees {version} -> {profile} stores feesAcknowledgedAt + feesVersion (profileView has both)
 *   /MechanicJobs      accept-offer / send-quote -> 409 payments_not_set_up unless Connect chargesEnabled
 *                      accept-offer / send-quote / set-taking-jobs on -> 409 profile_photo_required without an APPROVED
 *                      profile photo (config identity.profilePhotoRequiredToTakeJobs, default true; Dec 27 2026)
 *   POST /StripeConnectWebhook  PUBLIC, Stripe-signature verified (connected-account events)
 *   GET  /MechanicConnectReturn?r=return|refresh  PUBLIC. 302 -> carsidomechanic-<env>://stripe-connect/<r>
 *   Direct: payments-refund {requestId, amount?, note, by} | payments-get | payments-late-fee-quote
 *           | payments-charge-late-fee {requestId, reason} | payments-dev-fixture (DEV + test mode only)
 *   ROUND 5 (Dec 24 2026, DEV, Stripe TEST; preauth.mjs rules, paymentsHolds.mjs I/O, opsAlerts.mjs): card HOLDS
 *     (manual-capture PI on the mechanic's account) at booking (<= preauth.atBookingIfWithinDays) or preauth.hoursBefore
 *     the start (sweep); hold failures -> auth_failed | requires_action + email/push, retried, free auto-cancel at
 *     preauth.cancelIfNoHoldHoursBefore; capture at completion (<= held; approve-change adds a delta hold); late fee
 *     captured from the hold; automatic retries of failed charges (payments.retry.scheduleHours) -> failed_final;
 *     alerts (budget 80/100%, failed_final, auto-cancel) -> payments.alerts (email; Slack once slackChannelId is set).
 *     /ServicePayments adds retry-hold {requestId}; payment-action kind "hold". Detail payment.hold / payment.retry;
 *     mechanic jobs carry paymentSecured.  Direct: payments-sweep {now?, requestIds?} | payments-budget-check
 *     {month, absorbedUsd?, reset?} (DEV) | payments-staff-retry {requestId, by}
 *
 * DIRECT INVOKE ONLY (IAM; no gateway route, so no customer or mechanic can reach these):
 *   {action:"match", request}                          rank mechanics for a booking request
 *   {action:"book", customerUserId, request}           create a request and dispatch it
 *   {action:"choose", requestId, customerUserId, choice}   wait for preferred | someone now
 *   {action:"customer-cancel", requestId, customerUserId}
 *   {action:"get-request", requestId}
 *   {action:"phone-push-check", customerUserId, kind?, requestId?}   DEV only: one service phone push (phonePush.mjs)
 *   {action:"sweep-offers"}                            EventBridge, every minute (also expires quote requests,
 *                                                      sends 24 h / 2 h reminders, detects mechanic no-shows)
 *   {action:"sweep-reminders", now?}                   the reminder part alone, with an injectable clock (tests)
 *   {action:"offenders-list", type} | {action:"offenders-lift", type, subjectId, note, by}   staff, via
 *                                                      ZoooomInternalServiceOffenders
 *   {action:"offenders-standing", type, subjectId}
 *   {action:"sync-calendars"}                          EventBridge, every 15 minutes
 *   {action:"config-get", key, version?}               read a config key
 *   {action:"config-put", key, value, changedBy, note, expectVersion}   new validated version
 *   {action:"config-seed"}                             write defaults.mjs for keys that do not exist yet
 *   {action:"staff-set-capability", mechanicUserId, capability, status, by, note}
 *   {action:"staff-credential-queue"} | {action:"staff-credential-file-url", fileKey}   5-min presigned GET
 *   {action:"staff-review-credential", mechanicUserId, credentialId, decision, by, note?, expiresAt?, aseAreas?, lookupChecked?}
 *   {action:"staff-set-background", mechanicUserId, status: pending|clear|consider|failed, by, vendorRef?}
 *   {action:"staff-flag-complaint", mechanicUserId, kind: safety|fraud|quality|conduct, by, note?, jobId?}
 *   {action:"staff-clear-complaint", mechanicUserId, complaintId, by}
 *   {action:"onboarding-view", mechanicUserId} | {action:"sweep-onboarding"}   EventBridge, daily
 *   SERVICE COVERAGE (staff, via ZoooomInternalServiceCoverage):
 *   {action:"coverage-get", states?} -> {value, version, changedAt, changedBy, counties, waitlist}
 *   {action:"coverage-put", value, expectVersion, changedBy, note} -> {version} | invalid_config | version_conflict
 *   {action:"coverage-check", zip} | {action:"coverage-history", limit?} | {action:"coverage-waitlist-counts"}
 *
 * WHO IS A MECHANIC. A mobile mechanic is a PERSON who drives to the customer, so the
 * profile is keyed on the Cognito sub (mechanicUserId), with masterMechanicId (the
 * shop) as an attribute + GSI. Every HTTP write proves the caller is an ACTIVE member
 * of that shop in ZoooomMechanicUserShop_{env}: a verified token alone only proves
 * who you are, not which shop you work for.
 *
 * WHAT A MECHANIC CAN NEVER SET THEMSELVES: a capability's VERIFIED or PAUSED status,
 * their standing, their stats. Those are staff/outcome-owned.
 *
 * LOCATION is stored only while Taking jobs is ON and the mechanic consented, and is
 * cleared when they switch off. The app asks for "While using the app", never "Always".
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { makeCalendars, calendarView } from "./calendarStore.mjs";
import { KMSClient, EncryptCommand, DecryptCommand } from "@aws-sdk/client-kms";
import { jobsToIcs } from "./ics.mjs";
import { verifiedCaller, envFromContext } from "./mechanicAuth.mjs";
import { loadConfig, loadAll, putConfig, validateConfig, getConfigVersion } from "./config.mjs";
import { effectivePlan, feesAckInput } from "./plans.mjs";
import { match, listingArea, effectiveArea } from "./engine.mjs";
import { isValidTimeZone } from "./tz.mjs";
import { DEFAULT_CONFIG, CONFIG_KEYS } from "./defaults.mjs";
import { makeDispatch } from "./dispatch.mjs";
import { makePush } from "./push.mjs";
import { makeRatings } from "./ratingsStore.mjs";
import { deriveStats, ratingView } from "./ratings.mjs";
import { validateBookingRequest } from "./jobs.mjs";
import { makeOnboarding } from "./onboardingStore.mjs";
import { makeIdentity } from "./identity.mjs";
import { profilePhotoMissing } from "./onboarding.mjs";
import { checkZip, launched, lookupZip, regionFor, stampCoverage, summarize, waitlistCounts, waitlistInput, countiesFor, ZIP } from "./coverage.mjs";
import { county as countyRow, countiesInState, defaultRate, servicePrice, compareToLocal, countyData } from "./pricing.mjs";
import { TransactWriteCommand, BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { SESClient, SendEmailCommand } from "@aws-sdk/client-ses";
import { customerCaller } from "./customerAuth.mjs";
import { makeServiceRequests } from "./serviceRequestsStore.mjs";
import { makeEmailer } from "./serviceEmail.mjs";
import { makeExtras } from "./serviceExtras.mjs";
import { makePayments } from "./paymentsStore.mjs";
import { connectReturnTarget } from "./payments.mjs";
import { makeStripe } from "./stripeClient.mjs";
import { makePaymentEmailer } from "./paymentEmail.mjs";
import { makeOpsAlerts } from "./opsAlerts.mjs";
import { FROM as SERVICE_FROM } from "./serviceEmail.mjs";
import { quoteIdFor } from "./serviceRequestsStore.mjs";
import { formatLocalTime } from "./push.mjs";
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { SNSClient, PublishCommand, DeleteEndpointCommand } from "@aws-sdk/client-sns";
import { makePhonePush } from "./phonePush.mjs";
import { guessCounty } from "./geoCounty.mjs";

const REGION = process.env.AWS_REGION || "us-west-2";
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: { removeUndefinedValues: true },
});

const tables = (context) => {
  const s = `_${envFromContext(context)}`;
  return {
    config: `CarsidoMechanicConfig${s}`,
    profile: `CarsidoMechanicProfile${s}`,
    job: `CarsidoMechanicJob${s}`,
    request: `CarsidoMechanicRequest${s}`,
    rating: `CarsidoMechanicRating${s}`,
    customer: `CarsidoMechanicCustomer${s}`,
    calendar: `CarsidoMechanicCalendar${s}`,
    env: envFromContext(context),
    userShop: `ZoooomMechanicUserShop${s}`,
    waitlist: `CarsidoServiceWaitlist${s}`,
    // Customer service requests (Dec 24 2026)
    quoteInvite: `CarsidoMechanicQuoteInvite${s}`,
    voucher: `CarsidoServiceVoucher${s}`,
    serviceRecord: `ZoooomServiceRecord${s}`,
    vehicle: `ZoooomVehicle${s}`,
    user: `ZoooomUser${s}`,
    payment: `CarsidoServicePayment${s}`, // Round 3 payments (backend A)
    // Round 3, backend B (Dec 24 2026)
    offense: `CarsidoServiceOffense${s}`,
    location: `CarsidoMechanicLocation${s}`,
    webPushSub: `CarsidoWebPushSubscription${s}`,
    // Consumer-app phone push (Dec 26 2026, phonePush.mjs): device tokens + push engagement rows.
    mobileToken: `MobileNotificationToken${s}`,
    pushEvent: `ZoooomPushEvent${s}`,
  };
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Content-Type": "application/json",
};
const reply = (statusCode, obj, extra = {}) => ({ statusCode, headers: { ...CORS, ...extra }, body: JSON.stringify(obj) });
const str = (v, max = 120) => (typeof v === "string" ? v.slice(0, max).trim() : undefined);

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const kmsClient = new KMSClient({ region: REGION });
/** Refresh tokens are encrypted with the env's own key and bound to app/env/mechanic. */
const kmsFor = (env) => ({
  encrypt: async (plaintext, ctx) => Buffer.from((await kmsClient.send(new EncryptCommand({
    KeyId: `alias/carsido-mechanic-calendar-${env}`, Plaintext: Buffer.from(plaintext, "utf8"), EncryptionContext: ctx }))).CiphertextBlob).toString("base64"),
  decrypt: async (b64, ctx) => Buffer.from((await kmsClient.send(new DecryptCommand({
    CiphertextBlob: Buffer.from(b64, "base64"), EncryptionContext: ctx }))).Plaintext).toString("utf8"),
});

/** Every job (cancelled included, so a calendar can take them out) in a window. */
async function allJobsBetween(T, mechanicUserId, fromIso, toIso) {
  const out = [];
  let ExclusiveStartKey;
  do {
    const r = await ddb.send(new QueryCommand({ TableName: T.job, IndexName: "MechanicStartIndex",
      KeyConditionExpression: "mechanicUserId = :m AND startAt BETWEEN :a AND :b",
      ExpressionAttributeValues: { ":m": mechanicUserId, ":a": fromIso, ":b": toIso }, ExclusiveStartKey }));
    out.push(...(r.Items || []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return out;
}
async function serviceLabels(T) {
  const { services } = await loadAll(ddb, T.config, ["services"]);
  return Object.fromEntries(Object.entries(services.value).map(([k, v]) => [k, v.label]));
}

const calendarsFor = (T) => makeCalendars({ ddb, T, env: T.env, kms: kmsFor(T.env),
  cmd: { GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand, DeleteCommand },
  jobsFor: (id, a, b) => allJobsBetween(T, id, a, b), labelsFor: () => serviceLabels(T) });

/** The subscribe link for this gateway + stage. webcal:// opens "Subscribe" on iPhone and Mac. */
function feedLinks(event, mechanicUserId, token) {
  const host = event.requestContext?.domainName || "h7g4lqgvof.execute-api.us-west-2.amazonaws.com";
  const stage = event.requestContext?.stage;
  const path = `${host.includes("execute-api") && stage ? `/${stage}` : ""}/MechanicCalendar`;
  const q = `?m=${encodeURIComponent(mechanicUserId)}&t=${encodeURIComponent(token)}`;
  return { https: `https://${host}${path}${q}`, webcal: `webcal://${host}${path}${q}` };
}

// ── shop membership ─────────────────────────────────────────────────────────
async function activeMember(T, userId, masterMechanicId) {
  const r = await ddb.send(new GetCommand({ TableName: T.userShop, Key: { userId, mechanicId: masterMechanicId } }));
  return r.Item && (r.Item.status || "active") === "active" ? r.Item : null;
}

async function getProfile(T, mechanicUserId) {
  const r = await ddb.send(new GetCommand({ TableName: T.profile, Key: { mechanicUserId } }));
  return r.Item || null;
}

/**
 * ONE SERVICE AREA (Dec 26 2026): the shop listing's mobile service area, from the
 * master shop record MasterMechanicUpdate writes. Null when the listing has no usable
 * area; matching then falls back to the jobs setting's homeBase + serviceRadiusMiles.
 * IAM: dynamodb:GetItem on ZoooomMasterMechanic_<env> (ShopNameReadDev on dev).
 */
async function shopListingArea(T, masterMechanicId) {
  if (!masterMechanicId) return null;
  const r = await ddb.send(new GetCommand({ TableName: `ZoooomMasterMechanic_${T.env}`, Key: { masterMechanicId },
    ProjectionExpression: "isMobileService, mobile, mobileServiceAddress, serviceRadius, serviceRadiusUnit, serviceAreaLatitude, serviceAreaLongitude, latitude, longitude, city, #st",
    ExpressionAttributeNames: { "#st": "state" } })).catch((e) => { console.warn("shopListingArea", masterMechanicId, e.name); return {}; });
  return listingArea(r.Item);
}

/** The settings screen's view of the effective area: which one matching uses, and why. */
function serviceAreaView(p, listing, eng) {
  const a = effectiveArea(p || {}, listing, eng);
  return {
    source: a.source, // shop_listing | jobs_setting | none
    center: a.center ? { lat: a.center.lat, lng: a.center.lng, label: a.center.label || null } : null,
    radiusMiles: a.radiusMiles,
    listing: listing ? { label: listing.center.label, radius: listing.radius, unit: listing.unit, radiusMiles: listing.radiusMiles, pinned: listing.pinned } : null,
    jobsRadiusLimitMiles: p?.jobsRadiusLimitMiles ?? null,
    limitApplied: a.limitMiles != null,
  };
}

function monthStartIso(now) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
}

async function jobsBetween(T, mechanicUserId, fromIso, toIso) {
  const out = [];
  let ExclusiveStartKey;
  do {
    const r = await ddb.send(new QueryCommand({
      TableName: T.job, IndexName: "MechanicStartIndex",
      KeyConditionExpression: "mechanicUserId = :m AND startAt BETWEEN :a AND :b",
      ExpressionAttributeValues: { ":m": mechanicUserId, ":a": fromIso, ":b": toIso },
      ExclusiveStartKey,
    }));
    out.push(...(r.Items || []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return out.filter((j) => j.status !== "cancelled");
}

/** Public view of a profile: never echoes stats internals or staff notes. */
function profileView(p) {
  if (!p) return null;
  const { mechanicUserId, masterMechanicId, bookingMode, takingJobs, timeZone, weeklyHours, dailyJobLimit,
    gapMinutes, homeBase, serviceRadiusMiles, jobsRadiusLimitMiles, vehicleTypes, tools, typicalMinutes, locationConsent,
    capabilities, plan, standing, joinedAt, updatedAt, serviceState, serviceCountyFips, serviceCountyName,
    eligibleClasses, level, badges, hourlyRate, locationSharing, feesAcknowledgedAt, feesVersion } = p;
  return { mechanicUserId, masterMechanicId, bookingMode, takingJobs: !!takingJobs, timeZone, weeklyHours,
    dailyJobLimit, gapMinutes, homeBase, serviceRadiusMiles, jobsRadiusLimitMiles: jobsRadiusLimitMiles ?? null,
    vehicleTypes, tools, typicalMinutes, locationConsent: !!locationConsent, capabilities: capabilities || {}, plan, standing: standing || "active",
    joinedAt, updatedAt, serviceState: serviceState || null, serviceCountyFips: serviceCountyFips || null,
    serviceCountyName: serviceCountyName || null, eligibleClasses: eligibleClasses || [], level: level || "new",
    badges: badges || [], hourlyRate: hourlyRate ?? null,
    feesAcknowledgedAt: feesAcknowledgedAt || null, feesVersion: feesVersion || null,
    locationSharing: locationSharing ? { enabled: !!locationSharing.enabled, consentVersion: locationSharing.consentVersion || null, at: locationSharing.at || null }
      : { enabled: false, consentVersion: null, at: null } };
}

// ── settings validation ─────────────────────────────────────────────────────
function validateSettings(b, eng) {
  const set = {}, err = [];
  if (b.bookingMode !== undefined) {
    if (!["instant", "confirm"].includes(b.bookingMode)) err.push('bookingMode: "instant" or "confirm"');
    else set.bookingMode = b.bookingMode;
  }
  if (b.timeZone !== undefined) {
    if (typeof b.timeZone !== "string" || !isValidTimeZone(b.timeZone)) err.push("timeZone: an IANA zone, e.g. America/Los_Angeles");
    else set.timeZone = b.timeZone;
  }
  if (b.weeklyHours !== undefined) {
    const wh = {};
    const ok = b.weeklyHours && typeof b.weeklyHours === "object" && Object.entries(b.weeklyHours).every(([d, rs]) =>
      DAYS.includes(d) && Array.isArray(rs) && rs.length <= 3 && rs.every((r) =>
        Array.isArray(r) && r.length === 2 && HHMM.test(r[0]) && HHMM.test(r[1]) && r[0] < r[1]) && (wh[d] = rs));
    if (!ok) err.push('weeklyHours: {"mon":[["08:00","17:00"]], ...} up to 3 ranges a day, open < close');
    else set.weeklyHours = wh;
  }
  const num = (k, lo, hi, int = true) => {
    if (b[k] === undefined) return;
    const v = b[k];
    if (typeof v !== "number" || v < lo || v > hi || (int && !Number.isInteger(v))) err.push(`${k}: ${lo}-${hi}`);
    else set[k] = v;
  };
  num("dailyJobLimit", 1, 20);
  num("gapMinutes", 0, 120);
  num("serviceRadiusMiles", 1, 100, false);
  // Optional tighter limit inside the shop listing's area; null clears it (= the whole listing area).
  if (b.jobsRadiusLimitMiles === null) set.jobsRadiusLimitMiles = null;
  else num("jobsRadiusLimitMiles", 1, 100, false);
  if (b.homeBase !== undefined) {
    const h = b.homeBase;
    if (!h || typeof h.lat !== "number" || typeof h.lng !== "number" || Math.abs(h.lat) > 90 || Math.abs(h.lng) > 180) {
      err.push("homeBase: {lat, lng}");
    } else set.homeBase = { lat: h.lat, lng: h.lng, label: str(h.label, 120) };
  }
  const list = (k) => {
    if (b[k] === undefined) return;
    if (!Array.isArray(b[k]) || b[k].length > 30 || !b[k].every((x) => typeof x === "string" && x.length <= 40)) {
      err.push(`${k}: up to 30 short strings`);
    } else set[k] = [...new Set(b[k].map((x) => x.trim().toLowerCase()).filter(Boolean))];
  };
  list("vehicleTypes");
  list("tools");
  if (b.typicalMinutes !== undefined) {
    const t = b.typicalMinutes;
    if (!t || typeof t !== "object" || !Object.values(t).every((v) => Number.isInteger(v) && v >= 10 && v <= 600)) {
      err.push("typicalMinutes: {serviceType: 10-600}");
    } else set.typicalMinutes = t;
  }
  if (b.locationConsent !== undefined) set.locationConsent = b.locationConsent === true;
  return { set, err };
}

async function upsertProfile(T, caller, masterMechanicId, set, now) {
  const names = {}, values = { ":now": new Date(now).toISOString(), ":shop": masterMechanicId };
  const parts = ["masterMechanicId = :shop", "updatedAt = :now", "joinedAt = if_not_exists(joinedAt, :now)"];
  // First-write defaults, skipped when this call sets the field itself (DynamoDB
  // refuses two SETs on one path in a single expression).
  if (!("standing" in set)) { parts.push("standing = if_not_exists(standing, :active)"); values[":active"] = "active"; }
  if (!("takingJobs" in set)) { parts.push("takingJobs = if_not_exists(takingJobs, :f)"); values[":f"] = false; }
  for (const [k, v] of Object.entries(set)) {
    names[`#${k}`] = k; values[`:${k}`] = v; parts.push(`#${k} = :${k}`);
  }
  const r = await ddb.send(new UpdateCommand({
    TableName: T.profile, Key: { mechanicUserId: caller.userId },
    UpdateExpression: `SET ${parts.join(", ")}`,
    ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
    ExpressionAttributeValues: values, ReturnValues: "ALL_NEW",
  }));
  return r.Attributes;
}

async function planFor(T, profile, now) {
  const plans = await loadConfig(ddb, T.config, "plans");
  const jobs = profile?.mechanicUserId
    ? await jobsBetween(T, profile.mechanicUserId, monthStartIso(now), new Date(now + 40 * 86400000).toISOString())
    : [];
  const thisMonth = jobs.filter((j) => j.startAt.slice(0, 7) === new Date(now).toISOString().slice(0, 7)).length;
  return effectivePlan(profile, plans, now, thisMonth);
}

// ── HTTP: /MechanicPlans (public) ───────────────────────────────────────────
async function publicPlans(T, now) {
  const { plans, customerFees, services, ratings } = await loadAll(ddb, T.config, ["plans", "customerFees", "services", "ratings"]);
  const p = plans.value;
  const offerLive = p.launchOffer?.enabled && now < Date.parse(p.launchOffer.endsAt);
  return reply(200, {
    sample: !!p.sample,
    currency: p.currency,
    tiers: p.tiers,
    defaultTier: p.defaultTier,
    launchOffer: offerLive ? p.launchOffer : null,
    customerFeesAbsorbed: customerFees.value.absorb?.enabled ? {
      startsAt: customerFees.value.absorb.startsAt, endsAt: customerFees.value.absorb.endsAt,
      cardFee: !!customerFees.value.absorb.cardFee, bookingFee: !!customerFees.value.absorb.bookingFee,
      tax: !!customerFees.value.absorb.tax,
    } : null,
    services: Object.fromEntries(Object.entries(services.value).map(([k, s]) =>
      [k, { label: s.label, capability: s.capability, requiresVerified: !!s.requiresVerified }])),
    ratingTags: ratings.value.tags,
    // The $20 activation bonus + spots left, for the website counter. null once it is over.
    activationOffer: await onboardingFor(T).publicOffer(now),
    config: { plans: plans.version, customerFees: customerFees.version, services: services.version, ratings: ratings.version },
  }, { "Cache-Control": "public, max-age=60" });
}

// ── service coverage (consumer side; coverage.mjs holds the rules) ──────────
const COVERAGE_KEY = "serviceCoverage";
const WAITLIST_PER_EMAIL_PER_DAY = 5;

async function publicCoverage(event, T, now) {
  if (event.httpMethod === "GET") {
    const zip = str(event.queryStringParameters?.zip, 10);
    const { value } = await loadConfig(ddb, T.config, COVERAGE_KEY);
    const cache = { "Cache-Control": "public, max-age=60" };
    if (!zip) return reply(200, { launched: launched(value) }, cache);
    if (!ZIP.test(zip)) return reply(400, { error: "zip must be 5 digits" });
    return reply(200, checkZip(value, zip), cache);
  }
  if (event.httpMethod !== "POST") return reply(405, { error: "method_not_allowed" });
  const input = waitlistInput(JSON.parse(event.body || "{}"));
  if (input.error) return reply(400, { error: input.error });
  const loc = lookupZip(input.zip);
  if (!loc) return reply(400, { error: "unknown_zip" });
  const r = await joinWaitlist(T, input, loc, now);
  return r.http ? reply(r.http, { error: r.error }) : reply(200, { ok: true });
}

/**
 * One row per (zip, email). Re-sending is a no-op. A per-email day counter (same table,
 * pk "rate#<email>", TTL'd) caps NEW sign-ups at 5 a day so the form cannot be used to
 * stuff the list. The email is never logged.
 */
async function joinWaitlist(T, { zip, email, consentVersion }, loc, now) {
  const existing = await ddb.send(new GetCommand({ TableName: T.waitlist, Key: { zip, email } }));
  if (existing.Item) return { ok: true, already: true };
  const day = new Date(now).toISOString().slice(0, 10);
  try {
    await ddb.send(new UpdateCommand({
      TableName: T.waitlist, Key: { zip: `rate#${email}`, email: day },
      UpdateExpression: "ADD n :one SET expiresAt = if_not_exists(expiresAt, :ttl)",
      ConditionExpression: "attribute_not_exists(n) OR n < :max",
      ExpressionAttributeValues: { ":one": 1, ":max": WAITLIST_PER_EMAIL_PER_DAY, ":ttl": Math.floor(now / 1000) + 2 * 86400 },
    }));
  } catch (e) {
    if (e.name === "ConditionalCheckFailedException") return { http: 429, error: "too_many_signups_today" };
    throw e;
  }
  let regionId = null;
  try { regionId = regionFor((await loadConfig(ddb, T.config, COVERAGE_KEY)).value, loc)?.id || null; } catch { /* config missing: still keep the opt-in */ }
  try {
    await ddb.send(new PutCommand({
      TableName: T.waitlist,
      Item: { zip, email, createdAt: new Date(now).toISOString(), state: loc.state, regionId, consentVersion, source: "web" },
      ConditionExpression: "attribute_not_exists(email)",
    }));
  } catch (e) { if (e.name !== "ConditionalCheckFailedException") throw e; }
  return { ok: true };
}

async function waitlistRows(T) {
  const rows = [];
  let ExclusiveStartKey;
  do {
    const r = await ddb.send(new ScanCommand({ TableName: T.waitlist, ProjectionExpression: "zip", ExclusiveStartKey }));
    rows.push(...(r.Items || []).filter((i) => !String(i.zip).startsWith("rate#")));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return rows;
}

async function coverageDirect(event, T, now) {
  switch (event.action) {
    case "coverage-check": {
      const zip = str(event.zip, 10);
      if (!zip || !ZIP.test(zip)) return { error: "zip must be 5 digits" };
      return checkZip((await loadConfig(ddb, T.config, COVERAGE_KEY, { fresh: true })).value, zip);
    }
    case "coverage-waitlist-counts":
      return waitlistCounts((await loadConfig(ddb, T.config, COVERAGE_KEY, { fresh: true })).value, await waitlistRows(T));
    case "coverage-get": {
      const cur = await loadConfig(ddb, T.config, COVERAGE_KEY, { fresh: true });
      const row = await getConfigVersion(ddb, T.config, COVERAGE_KEY, cur.version);
      const split = new Set(cur.value.regions.filter((r) => r.type === "metro").map((r) => r.state));
      for (const s of Array.isArray(event.states) ? event.states : []) if (/^[A-Z]{2}$/.test(s)) split.add(s);
      return {
        value: cur.value, version: cur.version, changedAt: cur.changedAt, changedBy: row?.changedBy || null,
        counties: countiesFor([...split], countyData().counties),
        waitlist: waitlistCounts(cur.value, await waitlistRows(T)),
      };
    }
    case "coverage-put": {
      const changedBy = str(event.changedBy, 120);
      if (!changedBy) return { error: "changedBy required" };
      if (!Number.isInteger(event.expectVersion)) return { error: "expectVersion required" };
      const details = validateConfig(COVERAGE_KEY, event.value);
      if (details.length) return { error: "invalid_config", details };
      let prev = null;
      try { prev = (await loadConfig(ddb, T.config, COVERAGE_KEY, { fresh: true })).value; } catch (e) { if (e.code !== "config_missing") throw e; }
      const value = stampCoverage(event.value, prev, changedBy, new Date(now).toISOString());
      try {
        const r = await putConfig(ddb, T.config, COVERAGE_KEY, value, { changedBy, note: str(event.note, 300), expectVersion: event.expectVersion });
        return { version: r.version };
      } catch (e) {
        if (e.code === "version_conflict") return { error: "version_conflict", message: e.message };
        if (e.name === "ConditionalCheckFailedException") return { error: "version_conflict", message: "someone saved at the same moment" };
        throw e;
      }
    }
    case "coverage-history": {
      const limit = Math.min(Math.max(parseInt(event.limit, 10) || 20, 1), 100);
      const r = await ddb.send(new QueryCommand({ TableName: T.config, KeyConditionExpression: "configKey = :k",
        ExpressionAttributeValues: { ":k": COVERAGE_KEY }, ScanIndexForward: false, Limit: limit + 1 }));
      const rows = r.Items || [];
      return { history: rows.slice(0, limit).map((row, i) => ({
        version: row.version, changedAt: row.changedAt, changedBy: row.changedBy || null, note: row.note || null,
        summary: summarize(row.value, rows[i + 1]?.value || null),
      })) };
    }
    default:
      return { error: "unknown_action" };
  }
}

// ── local-average pricing (mechanic only: the % vs local is never shown to customers) ──
async function localPricing(T, { fips, state, myRate }) {
  const { localPricing: lp, services } = await loadAll(ddb, T.config, ["localPricing", "services"]);
  if (!fips && state) {
    return { state, dataYear: lp.value.dataYear,
      counties: countiesInState(state).map((c) => ({ ...c, hourlyRate: defaultRate(countyRow(c.fips), lp.value).hourlyRate })) };
  }
  const c = fips ? countyRow(fips) : null;
  if (!c) return { http: 400, error: "countyFips or state required" };
  const rate = defaultRate(c, lp.value);
  const useRate = myRate || rate.hourlyRate;
  return {
    county: { fips, name: c.name, state: c.state, areaType: c.areaType },
    localAverage: rate, dataYear: lp.value.dataYear, source: countyData().source,
    myRate: myRate || null, compareToLocal: myRate ? compareToLocal(myRate, rate.hourlyRate) : null,
    tripFee: lp.value.tripFee, minimumBillableHours: lp.value.minimumBillableHours,
    services: Object.fromEntries(Object.entries(services.value).map(([k, s]) => [k, { label: s.label, ...servicePrice(k, s, useRate, lp.value) }])),
    config: { localPricing: lp.version, services: services.version },
  };
}

// ── HTTP: /MechanicSettings (Cognito) ───────────────────────────────────────
async function settings(event, context, T, now) {
  const caller = verifiedCaller(event, context);
  if (!caller.ok) return reply(401, { error: caller.reason, detail: caller.detail });

  const method = event.httpMethod;
  const body = method === "POST" ? JSON.parse(event.body || "{}") : {};
  const masterMechanicId = str(method === "GET" ? event.queryStringParameters?.masterMechanicId : body.masterMechanicId);
  if (!masterMechanicId) return reply(400, { error: "masterMechanicId required" });
  if (!(await activeMember(T, caller.userId, masterMechanicId))) return reply(403, { error: "not_a_member_of_this_shop" });

  if (method === "GET") {
    const p = await getProfile(T, caller.userId);
    const { services, engine } = await loadAll(ddb, T.config, ["services", "engine"]);
    const listing = await shopListingArea(T, masterMechanicId);
    return reply(200, {
      profile: profileView(p),
      serviceArea: serviceAreaView(p, listing, engine.value),
      exists: !!p,
      plan: await planFor(T, p || { mechanicUserId: caller.userId }, now),
      capabilityCatalog: [...new Set(Object.values(services.value).map((s) => s.capability))].sort(),
      calendars: p ? (await calendarsFor(T).list(caller.userId)).map(calendarView) : [],
      calendarFeed: p?.calendarFeedToken ? feedLinks(event, caller.userId, p.calendarFeedToken) : null,
      onboarding: await obView(T, caller.userId, now),
      payments: p?.stripeConnect ? { connected: true, chargesEnabled: !!p.stripeConnect.chargesEnabled, payoutsEnabled: !!p.stripeConnect.payoutsEnabled,
        detailsSubmitted: !!p.stripeConnect.detailsSubmitted, requirementsDue: p.stripeConnect.requirementsDue || [] } : { connected: false, chargesEnabled: false },
    });
  }

  const action = str(body.action, 40);
  const eng = (await loadConfig(ddb, T.config, "engine")).value;

  if (action === "set-location-sharing") {
    const { http = 200, ...rest } = await extrasFor(T).live.setSharing(caller.userId, body, now);
    return reply(http, rest);
  }

  // Round 3 payments (backend A): Stripe Connect Express onboarding + status (paymentsStore.mjs).
  if (action === "connect-onboarding-link" || action === "connect-status") {
    const p0 = await getProfile(T, caller.userId);
    if (!p0) return reply(409, { error: "finish_setup_first", missing: ["serviceState"] });
    const { http = 200, ...rest } = await paymentsFor(T).mechanicSettings(action, p0, { returnUrl: str(body.returnUrl, 500), refreshUrl: str(body.refreshUrl, 500) });
    return reply(http, rest);
  }

  // Dec 26 2026 (app redesign): this week's take-home + recent Stripe payouts, the caller's OWN account only.
  if (action === "earnings-summary") {
    const p0 = await getProfile(T, caller.userId);
    const r = await paymentsFor(T).earningsSummary(p0, now);
    return reply(200, r);
  }

  // Dec 26 2026: the mechanic read the fee screen. Creates the profile like set-service-area if missing.
  if (action === "acknowledge-fees") {
    const a = feesAckInput(body, now);
    if (a.error) return reply(400, { error: "invalid_version", detail: a.error });
    const p = await upsertProfile(T, caller, masterMechanicId, a.set, now);
    return reply(200, { profile: profileView(p) });
  }

  if (action === "update-settings") {
    const { set, err } = validateSettings(body, eng);
    if (err.length) return reply(400, { error: "invalid_settings", details: err });
    if (set.locationConsent === false) set.lastLocation = null; // withdrawing consent erases the last ping
    const p = await upsertProfile(T, caller, masterMechanicId, set, now);
    return reply(200, { profile: profileView(p), serviceArea: serviceAreaView(p, await shopListingArea(T, p.masterMechanicId), eng) });
  }

  if (action === "set-taking-jobs") {
    const on = body.on === true;
    const p0 = await getProfile(T, caller.userId);
    if (on) {
      const missing = [];
      if (!p0?.serviceState) missing.push("serviceState");
      if (!p0?.homeBase && !(await shopListingArea(T, masterMechanicId))) missing.push("serviceArea");
      if (!p0?.timeZone) missing.push("timeZone");
      if (!p0?.weeklyHours || !Object.keys(p0.weeklyHours).length) missing.push("weeklyHours");
      if (!Object.keys(p0?.capabilities || {}).length) missing.push("capabilities");
      if (profilePhotoMissing(p0, (await loadConfig(ddb, T.config, "identity")).value)) missing.push("profilePhoto");
      // Only the photo left -> its own code, so the app can open the photo step directly.
      if (missing.length === 1 && missing[0] === "profilePhoto") return reply(409, photoGateBody());
      if (missing.length) return reply(409, { error: "finish_setup_first", missing });
    }
    // Off = no new requests or pushes, and location stops. Booked jobs stay.
    const p = await upsertProfile(T, caller, masterMechanicId,
      on ? { takingJobs: true } : { takingJobs: false, lastLocation: null }, now);
    return reply(200, { profile: profileView(p) });
  }

  if (action === "update-location") {
    const p0 = await getProfile(T, caller.userId);
    if (!p0?.takingJobs) return reply(409, { error: "not_taking_jobs" });
    if (!p0?.locationConsent) return reply(409, { error: "no_location_consent" });
    const { lat, lng } = body;
    if (typeof lat !== "number" || typeof lng !== "number" || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return reply(400, { error: "lat,lng required" });
    }
    await upsertProfile(T, caller, masterMechanicId,
      { lastLocation: { lat, lng, at: new Date(now).toISOString() } }, now);
    return reply(204, {});
  }

  if (action === "set-capabilities") {
    // The mechanic CLAIMS capabilities. Verified/paused are staff-owned and untouched here.
    const claimed = Array.isArray(body.claimed) ? body.claimed.map((x) => str(x, 40)).filter(Boolean) : null;
    if (!claimed) return reply(400, { error: "claimed: [capability, ...]" });
    const { services } = await loadAll(ddb, T.config, ["services"]);
    const known = new Set(Object.values(services.value).map((s) => s.capability));
    const unknown = claimed.filter((c) => !known.has(c));
    if (unknown.length) return reply(400, { error: "unknown_capability", unknown });
    const p0 = await getProfile(T, caller.userId);
    const caps = { ...(p0?.capabilities || {}) };
    for (const [k, v] of Object.entries(caps)) if (v.status === "claimed" && !claimed.includes(k)) delete caps[k];
    for (const c of claimed) if (!caps[c]) caps[c] = { status: "claimed", since: new Date(now).toISOString() };
    const p = await upsertProfile(T, caller, masterMechanicId, { capabilities: caps }, now);
    return reply(200, { profile: profileView(p) });
  }

  if (action === "register-device") {
    // Expo push token for this phone. Keyed by token so re-registering is a no-op;
    // at most 5 devices, oldest dropped, so a mechanic who reinstalls a lot does not
    // collect dead tokens forever.
    const token = str(body.expoPushToken, 200);
    if (!token || !/^Expo(nent)?PushToken\[[^\]]+\]$/.test(token)) return reply(400, { error: "expoPushToken: ExponentPushToken[...]" });
    const p0 = await getProfile(T, caller.userId);
    const devices = { ...(p0?.devices || {}) };
    devices[token] = { platform: str(body.platform, 10) || null, name: str(body.deviceName, 60) || null, at: new Date(now).toISOString() };
    const keep = Object.entries(devices).sort((a, b) => (a[1].at < b[1].at ? 1 : -1)).slice(0, 5);
    const p = await upsertProfile(T, caller, masterMechanicId, { devices: Object.fromEntries(keep) }, now);
    return reply(200, { devices: Object.keys(p.devices || {}).length });
  }

  if (action === "unregister-device") {
    const token = str(body.expoPushToken, 200);
    const p0 = await getProfile(T, caller.userId);
    const devices = { ...(p0?.devices || {}) };
    if (token) delete devices[token];
    await upsertProfile(T, caller, masterMechanicId, { devices }, now);
    return reply(200, { devices: Object.keys(devices).length });
  }

  if (action === "choose-plan") {
    const plans = await loadConfig(ddb, T.config, "plans");
    const tier = str(body.tier, 20);
    if (!plans.value.tiers?.[tier]) return reply(400, { error: "unknown_tier", tiers: Object.keys(plans.value.tiers) });
    const seats = tier === "shop" ? Math.max(1, Math.min(200, Number(body.seats) || 1)) : 1;
    // Records the choice only. No card is charged here: billing is a later phase, and the
    // launch offer never auto-charges when it ends.
    const p = await upsertProfile(T, caller, masterMechanicId,
      { plan: { tier, seats, chosenAt: new Date(now).toISOString(), configVersion: plans.version } }, now);
    return reply(200, { profile: profileView(p), plan: await planFor(T, p, now) });
  }

  // ── onboarding: service area, credentials, background check, local rate ──
  if (["set-service-area", "credential-upload-url", "add-credential", "remove-credential", "skip-credentials",
    "background-consent", "onboarding", "local-pricing", "set-hourly-rate", "guess-county"].includes(action)) {
    // Read-only: the county for a city/state (or ZIP) the mechanic already gave. No profile needed.
    if (action === "guess-county") {
      return reply(200, guessCounty({ city: str(body.city, 80), state: str(body.state, 2), zip: str(body.zip, 10) }));
    }
    const ob = onboardingFor(T);
    if (action === "set-service-area") {
      // Creates the profile on first call: this is the first onboarding step.
      const p0 = (await getProfile(T, caller.userId)) || await upsertProfile(T, caller, masterMechanicId, {}, now);
      const claims = event.requestContext?.authorizer?.claims || {};
      const name = str(claims.name, 80) || [str(claims.given_name, 40), str(claims.family_name, 40)].filter(Boolean).join(" ") || caller.shopName || null;
      const fips = str(body.countyFips, 5);
      const c = fips ? countyRow(fips) : null;
      if (fips && !c) return reply(400, { error: "unknown_county" });
      const r = await ob.setServiceArea(p0, { state: str(body.state, 2)?.toUpperCase(), countyFips: fips, countyName: c?.name }, { name, email: caller.email }, now);
      if (r.http !== 200) return reply(r.http, r);
      return reply(200, { onboarding: await obView(T, caller.userId, now) });
    }
    const p0 = await getProfile(T, caller.userId);
    if (action === "onboarding") return reply(200, { onboarding: await obView(T, caller.userId, now) });
    if (!p0 && action !== "local-pricing") return reply(409, { error: "finish_setup_first", missing: ["serviceState"] });
    let r;
    if (action === "credential-upload-url") r = await ob.uploadUrl(caller.userId, str(body.contentType, 40));
    else if (action === "add-credential") {
      r = await ob.addCredential(p0, body, now);
      if (r.http === 201) r.onboarding = await obView(T, caller.userId, now);
    } else if (action === "remove-credential") {
      r = await ob.removeCredential(caller.userId, str(body.credentialId, 80));
      if (r.http === 200) r.onboarding = await obView(T, caller.userId, now);
    } else if (action === "skip-credentials") {
      r = await ob.skipCredentials(caller.userId, now);
      r.onboarding = await obView(T, caller.userId, now);
    } else if (action === "background-consent") {
      r = await ob.backgroundConsent(p0, body, now);
    } else if (action === "local-pricing") {
      // {state} alone = that state's county list; {countyFips} or nothing = one county (default: mine).
      const st = str(body.state, 2)?.toUpperCase();
      r = await localPricing(T, { fips: str(body.countyFips, 5) || (st ? undefined : p0?.serviceCountyFips), state: st, myRate: p0?.hourlyRate });
    } else if (action === "set-hourly-rate") {
      const rate = body.hourlyRate;
      if (rate !== null && !(typeof rate === "number" && rate >= 20 && rate <= 400)) return reply(400, { error: "hourlyRate: 20-400, or null to use the local average" });
      await upsertProfile(T, caller, masterMechanicId, { hourlyRate: rate === null ? null : Math.round(rate) }, now);
      r = await localPricing(T, { fips: p0.serviceCountyFips, myRate: rate });
    }
    const { http = 200, ...rest } = r;
    return reply(http, rest);
  }

  // ── identity check (KYC through ZoooomKyc*) + profile photo ──
  if (["kyc-start", "kyc-upload", "kyc-liveness", "kyc-run", "kyc-skip", "photo-use-verification", "photo-upload-url", "photo-submit"].includes(action)) {
    const p0 = await getProfile(T, caller.userId);
    if (!p0) return reply(409, { error: "finish_setup_first", missing: ["serviceState"] });
    const id = identityFor(T);
    let r;
    if (action === "kyc-start") r = await id.start(p0, now);
    else if (action === "kyc-upload") r = await id.upload(p0, body);
    else if (action === "kyc-liveness") r = await id.liveness(p0, body);
    else if (action === "kyc-run") r = await id.run(p0, body, now);
    else if (action === "kyc-skip") r = await id.skip(p0, now);
    else if (action === "photo-use-verification") r = await id.useVerificationPhoto(p0, body.accept === true, now);
    else if (action === "photo-upload-url") r = await id.photoUploadUrl(p0, str(body.contentType, 40));
    else r = await id.photoSubmit(p0, body, now);
    if (["kyc-run", "kyc-skip", "photo-use-verification", "photo-submit"].includes(action) && (r.http || 200) < 300) r.onboarding = await obView(T, caller.userId, now);
    const { http = 200, ...rest } = r;
    return reply(http, rest);
  }

  if (["add-calendar", "remove-calendar", "sync-calendars", "calendar-feed-link", "connect-google", "connect-microsoft"].includes(action)) {
    const p0 = await getProfile(T, caller.userId);
    if (!p0) return reply(409, { error: "finish_setup_first" });
    const cals = calendarsFor(T);
    let r;
    if (action === "add-calendar") r = await cals.add(p0, str(body.url, 2000), str(body.label, 40), now);
    else if (action === "remove-calendar") r = await cals.remove(caller.userId, str(body.calendarId, 80));
    else if (action === "sync-calendars") r = await cals.syncMine(p0, now);
    else if (action === "connect-google") r = await cals.connectGoogle(p0, { code: body.code, codeVerifier: body.codeVerifier,
      clientId: str(body.clientId, 200), redirectUri: str(body.redirectUri, 300) }, now);
    else if (action === "connect-microsoft") r = await cals.connectMicrosoft(p0, { code: body.code, codeVerifier: body.codeVerifier,
      clientId: str(body.clientId, 200), redirectUri: str(body.redirectUri, 300) }, now);
    else r = { calendarFeed: feedLinks(event, caller.userId, await cals.feedToken(caller.userId, { rotate: body.rotate === true }, now)) };
    const { http = 200, ...rest } = r;
    return reply(http, rest);
  }

  return reply(400, { error: "unknown_action", actions: ["update-settings", "set-taking-jobs", "update-location", "set-capabilities", "choose-plan", "register-device", "unregister-device", "add-calendar", "remove-calendar", "sync-calendars", "calendar-feed-link", "connect-google", "connect-microsoft",
    "set-service-area", "credential-upload-url", "add-credential", "remove-credential", "skip-credentials", "background-consent",
    "onboarding", "local-pricing", "set-hourly-rate", "guess-county", "kyc-start", "kyc-upload", "kyc-liveness", "kyc-run", "kyc-skip",
    "photo-use-verification", "photo-upload-url", "photo-submit", "set-location-sharing", "connect-onboarding-link", "connect-status",
    "earnings-summary", "acknowledge-fees"] });
}

// ── HTTP: /MechanicCalendar (public, token-checked) ─────────────────────────
async function calendarFeed(event, T, now) {
  const q = event.queryStringParameters || {};
  const id = str(q.m, 80), token = str(q.t, 80);
  // Same answer for "no such mechanic" and "wrong token": nothing to probe.
  if (!(await calendarsFor(T).checkFeedToken(id, token))) return { statusCode: 404, headers: { "Content-Type": "text/plain" }, body: "Not found" };
  const from = new Date(now - 30 * 86400000).toISOString(), to = new Date(now + 90 * 86400000).toISOString();
  const jobs = await allJobsBetween(T, id, from, to);
  return { statusCode: 200, body: jobsToIcs(jobs, await serviceLabels(T), { now }),
    headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "private, max-age=300", "Content-Disposition": 'inline; filename="carsido-jobs.ics"' } };
}

// ── direct invoke ───────────────────────────────────────────────────────────
async function runMatch(T, request, now, onlyProfile = null) {
  const cfg = await loadAll(ddb, T.config, ["engine", "services", "plans"]);
  const ws = Date.parse(request?.windowStart), we = Date.parse(request?.windowEnd);
  if (!(ws < we)) return { error: "bad_window" };

  // Candidates: mechanics taking jobs and in good standing. A Scan is fine at today's
  // size; add a geohash GSI before this table reaches the thousands.
  const profiles = onlyProfile ? [onlyProfile] : [];
  // Round 3 payments: with payments.requireConnectToAccept, only mechanics whose Connect account can take charges.
  const pay = paymentsFor(T);
  const needPay = await pay.connectRequired().catch(() => false);
  if (needPay && onlyProfile && !pay.chargesEnabled(onlyProfile)) return { matches: [], rejected: [{ mechanicUserId: onlyProfile.mechanicUserId, reason: "payments_not_set_up" }] };
  // Dec 27 2026: no approved profile photo (identity.profilePhotoRequiredToTakeJobs) = no offers or quote invites.
  const identityCfg = onlyProfile ? null : (await loadConfig(ddb, T.config, "identity")).value;
  let ExclusiveStartKey;
  if (!onlyProfile) do {
    const r = await ddb.send(new ScanCommand({
      TableName: T.profile,
      FilterExpression: "takingJobs = :t AND standing = :a",
      ExpressionAttributeValues: { ":t": true, ":a": "active" },
      ExclusiveStartKey,
    }));
    // Round 3: only mechanics who may take jobs (location sharing on, not paused) get offers or quote invites.
    profiles.push(...(r.Items || []).filter((p) => !extrasFor(T).takeJobsGate(p, identityCfg) && (!needPay || pay.chargesEnabled(p))));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);

  const from = new Date(Math.min(ws, now) - 7 * 86400000).toISOString();
  const to = new Date(we + 86400000).toISOString();
  const mStart = monthStartIso(now);
  // One service area: each shop listing's area, read once per shop.
  const listings = new Map();
  for (const id of new Set(profiles.map((p) => p.masterMechanicId).filter(Boolean))) listings.set(id, await shopListingArea(T, id));
  const candidates = await Promise.all(profiles.map(async (profile) => {
    // request.ignoreJobId: re-checking a reschedule, the job being moved must not block itself.
    const jobs = (await jobsBetween(T, profile.mechanicUserId, from < mStart ? from : mStart, to)).filter((j) => !request.ignoreJobId || j.jobId !== request.ignoreJobId);
    const monthKey = new Date(now).toISOString().slice(0, 7);
    const thisMonth = jobs.filter((j) => j.startAt.slice(0, 7) === monthKey).length;
    const last7 = jobs.filter((j) => Date.parse(j.startAt) >= now - 7 * 86400000 && Date.parse(j.startAt) <= now).length;
    return {
      profile: { ...profile, stats: deriveStats(profile) }, jobs,
      busy: await calendarsFor(T).busyFor(profile.mechanicUserId, Date.parse(from), Date.parse(to)),
      plan: effectivePlan(profile, cfg.plans, now, thisMonth),
      jobsLast7Days: last7,
      listing: listings.get(profile.masterMechanicId) || null,
    };
  }));

  const result = match(request, candidates, { engine: cfg.engine.value, services: cfg.services.value }, now,
    { proTieBreaker: !!cfg.plans.value.proMatchTieBreaker });
  return { ...result, config: { engine: cfg.engine.version, services: cfg.services.version, plans: cfg.plans.version }, candidatesConsidered: profiles.length };
}

async function staffSetCapability(T, b, now) {
  const id = str(b.mechanicUserId), cap = str(b.capability, 40), by = str(b.by, 80);
  if (!id || !cap || !by) return { error: "mechanicUserId, capability, by required" };
  if (!["verified", "paused", "claimed", "removed"].includes(b.status)) return { error: "status: verified|paused|claimed|removed" };
  const p = await getProfile(T, id);
  if (!p) return { error: "no_profile" };
  const caps = { ...(p.capabilities || {}) };
  if (b.status === "removed") delete caps[cap];
  else caps[cap] = { ...(caps[cap] || {}), status: b.status, by, note: str(b.note, 300) || null, since: new Date(now).toISOString() };
  const audit = [...(p.capabilityAudit || []).slice(-49),
    { capability: cap, status: b.status, by, note: str(b.note, 300) || null, at: new Date(now).toISOString() }];
  await ddb.send(new UpdateCommand({
    TableName: T.profile, Key: { mechanicUserId: id },
    UpdateExpression: "SET capabilities = :c, capabilityAudit = :a, updatedAt = :n",
    ExpressionAttributeValues: { ":c": caps, ":a": audit, ":n": new Date(now).toISOString() },
  }));
  return { ok: true, capabilities: caps };
}

function onboardingFor(T) {
  return makeOnboarding({ ddb, T, loadAll: (keys) => loadAll(ddb, T.config, keys), getProfile: (id) => getProfile(T, id),
    cmd: { GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand, DeleteCommand } });
}

function identityFor(T) {
  return makeIdentity({ ddb, T, loadAll: (keys) => loadAll(ddb, T.config, keys), getProfile: (id) => getProfile(T, id),
    refresh: (id, now) => onboardingFor(T).refresh(id, now), cmd: { GetCommand, QueryCommand, UpdateCommand } });
}
/** 409 body when an approved profile photo is needed (identity.profilePhotoRequiredToTakeJobs, Dec 27 2026). */
const photoGateBody = () => ({ error: "profile_photo_required", missing: ["profilePhoto"],
  message: "Add a profile photo so customers know who's coming." });

const obView = (T, id, now) => onboardingFor(T).view(id, now, (k) => identityFor(T).photoUrl(k));

function ratingsFor(T) {
  return makeRatings({ ddb, T, loadRatingsConfig: () => loadConfig(ddb, T.config, "ratings"),
    onMechanicRated: (id, stars, now) => onboardingFor(T).onMechanicRated(id, stars, now) });
}

const ses = new SESClient({ region: REGION });
/** A customer's email preference (ZoooomUser). Mechanic ids have no row there: null = send. */
const prefsFor = (T) => async (userId) => {
  const r = await ddb.send(new QueryCommand({ TableName: T.user, KeyConditionExpression: "IdUser = :u", ExpressionAttributeValues: { ":u": userId }, Limit: 1 }));
  const u = r.Items?.[0];
  return u ? (u.notificationPreferences || u.preferences || {}) : null;
};

/** Customer service requests (instant + quote), the voucher, completion records. */
function serviceFor(T) {
  return makeServiceRequests({
    ddb, T, loadAll: (keys) => loadAll(ddb, T.config, keys), getProfile: (id) => getProfile(T, id),
    cmd: { GetCommand, PutCommand, QueryCommand, UpdateCommand, TransactWriteCommand, BatchGetCommand },
    dispatcher: () => dispatcherFor(T),
    runMatch: (request, now) => runMatch(T, request, now),
    push: makePush({ ddb, T, GetCommand, UpdateCommand }),
    email: makeEmailer({ ses, SendEmailCommand, env: T.env, prefsFor: prefsFor(T) }),
    photoUrl: (k) => identityFor(T).photoUrl(k),
    coverage: { lookupZip, check: async (zip) => checkZip((await loadConfig(ddb, T.config, COVERAGE_KEY)).value, zip) },
    county: countyRow,
    extras: () => extrasFor(T),
  });
}

// ── Round 3, backend B: policy, offenders, reminders, live location, web push, findings ──
/** The policy numbers the mechanic app shows (never hardcoded in the app). */
async function mechanicPolicyNumbers(T) {
  const c = await loadAll(ddb, T.config, ["cancellationPolicy", "liveLocation", "offenderPolicy", "reminders"]);
  const { customer, mechanic, ...base } = c.offenderPolicy.value;
  return {
    cancellationPolicy: { freeUntilHours: c.cancellationPolicy.value.freeUntilHours, noShowGraceMinutes: c.cancellationPolicy.value.noShowGraceMinutes },
    liveLocation: { visibleMinutesBefore: c.liveLocation.value.visibleMinutesBefore },
    offenderPolicy: { windowDays: 90, warnAt: [1, 2], blockAt: 3, ...base, ...(mechanic || {}) },
    reminders: { offsetsMinutes: c.reminders.value.offsetsMinutes },
    configVersion: { cancellationPolicy: c.cancellationPolicy.version, liveLocation: c.liveLocation.version, offenderPolicy: c.offenderPolicy.version, reminders: c.reminders.version },
  };
}
const s3 = new S3Client({ region: REGION });
const secrets = new SecretsManagerClient({ region: REGION });
const extrasCache = new Map();
const sns = new SNSClient({ region: REGION });
const phoneCache = new Map();
/** Consumer-app phone push for service updates (phonePush.mjs). */
function phonePushFor(T) {
  if (!phoneCache.has(T.env)) phoneCache.set(T.env, makePhonePush({ ddb, T, cmd: { QueryCommand, DeleteCommand, PutCommand, UpdateCommand },
    sns, PublishCommand, DeleteEndpointCommand, prefsFor: prefsFor(T) }));
  return phoneCache.get(T.env);
}

function extrasFor(T) {
  if (extrasCache.has(T.env)) return extrasCache.get(T.env);
  const bucket = `carsido-mechanic-credentials-${T.env}-754623618539`;
  const x = makeExtras({
    ddb, T, env: T.env, cmd: { GetCommand, PutCommand, QueryCommand, UpdateCommand, DeleteCommand, TransactWriteCommand },
    loadAll: (keys) => loadAll(ddb, T.config, keys), getProfile: (id) => getProfile(T, id),
    runMatchFor: (request, now, profile) => runMatch(T, request, now, profile),
    dispatcher: () => dispatcherFor(T),
    pushMechanic: makePush({ ddb, T, GetCommand, UpdateCommand }),
    phonePush: phonePushFor(T),
    email: makeEmailer({ ses, SendEmailCommand, env: T.env, prefsFor: prefsFor(T) }),
    getSecret: async (name) => (await secrets.send(new GetSecretValueCommand({ SecretId: name }))).SecretString,
    presignPut: (key, type) => getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: type }), { expiresIn: 600 }),
    presignGet: (key) => getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 3600 }),
    headObject: async (key) => !!(await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))),
    labelsOf: (keys) => serviceFor(T).labelsOf(keys),
    formatLocalTime,
    writeRecord: (row, job, now, opts) => serviceFor(T).writeServiceRecord(row, job, now, opts),
    onRequestEnded: (row, status, now) => serviceFor(T).hooks.onRequestEnded(row, status, now),
    // Backend A (payments, paymentsStore.mjs): chargeLateFee(requestId, reason, now) -> {status, amount, ...},
    // idempotent per request. Until A's paymentsFor exists here the fee stays lateFee.status "pending_charge".
    // Staff offender list display fields (customer name/email from ZoooomUser; mechanic name + shop name).
    displayFor: async (side, id) => {
      if (side === "customer") {
        const u = (await ddb.send(new QueryCommand({ TableName: T.user, KeyConditionExpression: "IdUser = :u", ExpressionAttributeValues: { ":u": id }, Limit: 1 }))).Items?.[0];
        return u ? { name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.name || null, email: u.email || null } : null;
      }
      const p = await getProfile(T, id);
      if (!p) return null;
      const name = p.kyc?.status === "VERIFIED" && p.kyc.name ? [p.kyc.name.first, p.kyc.name.last].filter(Boolean).join(" ") : p.contactName || null;
      let shopName = null;
      if (p.masterMechanicId) {
        const m = (await ddb.send(new GetCommand({ TableName: `ZoooomMasterMechanic_${T.env}`, Key: { masterMechanicId: p.masterMechanicId },
          ProjectionExpression: "shopName, #n", ExpressionAttributeNames: { "#n": "name" } })).catch(() => ({}))).Item;
        shopName = m?.shopName || m?.name || null;
      }
      return { name, email: p.contactEmail || null, shopName };
    },
    // Late fee on a request for the staff ledger view: B's policy record + A's payment status when present.
    requestFee: async (requestId) => {
      const r = (await ddb.send(new GetCommand({ TableName: T.request, Key: { requestId }, ProjectionExpression: "lateFee, payment" }))).Item;
      const f = r?.lateFee, pf = r?.payment?.lateFee;
      if (!f && !pf) return null;
      return { amount: pf?.amount ?? f?.amount ?? null, status: pf?.status || f?.status || null, reason: f?.reason || pf?.reason || null };
    },
    chargeLateFee: typeof paymentsFor === "function" ? (requestId, reason) => paymentsFor(T).chargeLateFee(requestId, reason, Date.now()) : null,
  });
  extrasCache.set(T.env, x);
  return x;
}

// ── Round 3, backend A: payments (Stripe Connect DIRECT charges; payments.mjs + paymentsStore.mjs) ──
const secretCache = new Map();
async function secretValue(name) {
  const hit = secretCache.get(name);
  if (hit && Date.now() - hit.at < 300000) return hit.v;
  const v = (await secrets.send(new GetSecretValueCommand({ SecretId: name }))).SecretString;
  secretCache.set(name, { v, at: Date.now() });
  return v;
}
function paymentsFor(T) {
  return makePayments({
    ddb, T, cmd: { GetCommand, PutCommand, UpdateCommand, QueryCommand, DeleteCommand },
    loadAll: (keys) => loadAll(ddb, T.config, keys), getProfile: (id) => getProfile(T, id),
    stripeFor: (mode) => makeStripe({ env: T.env, mode, secretFor: secretValue }), secretFor: secretValue,
    sendEmail: makePaymentEmailer({ ses, SendEmailCommand, env: T.env }), lookupZip, quoteIdFor,
    notifyCustomer: (id, kind, data) => extrasFor(T).notifyCustomer(id, kind, data),
    // Round 5 (holds / retries / alerts, paymentsHolds.mjs)
    pushMechanic: makePush({ ddb, T, GetCommand, UpdateCommand }),
    opsAlert: makeOpsAlerts({ env: T.env, ses, SendEmailCommand, from: SERVICE_FROM, secretFor: secretValue }),
    onRequestEnded: (row, status, now) => serviceFor(T).hooks.onRequestEnded(row, status, now), // voucher back + reminders off
  });
}
/** Booking -> bill on the booked mechanic's account; completion -> the ONE direct charge. After the existing hooks. */
function withPayments(T, h) {
  return {
    ...h,
    async onBooked(row, job, now) {
      if (h.onBooked) await h.onBooked(row, job, now);
      if (row.kind === "service") {
        const pay = paymentsFor(T);
        await pay.onBooked(row, job, now).catch((e) => console.warn("payments.onBooked", e.code || e.message));
        // Round 5: card hold now (visit within preauth.atBookingIfWithinDays) or scheduled for preauth.hoursBefore the start.
        await pay.holds.onBooked(row, job, now).catch((e) => console.warn("holds.onBooked", e.code || e.message));
      }
    },
    async onRequestEnded(row, status, now) {
      if (h.onRequestEnded) await h.onRequestEnded(row, status, now);
      // no_match -> release the hold now; cancelled -> after preauth.releaseGraceMinutes (a late fee may be captured from it first).
      if (row.kind === "service") await paymentsFor(T).holds.onRequestEnded(row.requestId, status, now).catch((e) => console.warn("holds.onRequestEnded", e.code || e.message));
    },
    async onServiceJobCompleted(job, now) {
      if (h.onServiceJobCompleted) await h.onServiceJobCompleted(job, now);
      if (job.kind === "service") await paymentsFor(T).chargeOnComplete(job, now).catch((e) => console.warn("payments.chargeOnComplete", e.code || e.message));
    },
  };
}
async function stripeWebhook(event, T, now) {
  if (event.httpMethod !== "POST") return reply(405, { error: "method_not_allowed" });
  const raw = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : (event.body || "");
  const { http = 200, ...rest } = await paymentsFor(T).webhook(event.headers || {}, raw, now);
  return reply(http, rest);
}

async function serviceHttp(event, context, T, now, path) {
  if (path.endsWith("/ServicePricePreview")) {
    if (event.httpMethod !== "POST") return reply(405, { error: "method_not_allowed" });
    const { http = 200, ...rest } = await serviceFor(T).pricePreview(null, JSON.parse(event.body || "{}"), now);
    if (http === 200 && rest.mode === "instant") rest.bill = await paymentsFor(T).previewBill(rest, now).catch(() => null);
    return reply(http, rest);
  }
  const caller = customerCaller(event, context);
  if (!caller.ok) return reply(401, { error: caller.reason, detail: caller.detail });
  const body = event.httpMethod === "POST" ? JSON.parse(event.body || "{}") : {};
  const svc = serviceFor(T);
  if (path.endsWith("/ServicePush")) {
    // Phone push (consumer app): GET ?scope=phone -> {phonePush}; POST {action:"set-phone-push", enabled}.
    const phone = phonePushFor(T);
    if (event.httpMethod === "POST" && body.action === "set-phone-push") {
      const { http = 200, ...rest } = await phone.setPref(caller.userId, body.enabled);
      return reply(http, rest);
    }
    if (event.httpMethod === "GET" && event.queryStringParameters?.scope === "phone") {
      return reply(200, { phonePush: await phone.getPref(caller.userId) });
    }
    const { http = 200, ...rest } = await extrasFor(T).webPush.http(event.httpMethod, caller, body, now);
    if (event.httpMethod === "GET" && http === 200) rest.phonePush = await phone.getPref(caller.userId).catch(() => true);
    return reply(http, rest);
  }
  const pay = paymentsFor(T);
  if (path.endsWith("/ServicePayments")) {
    const { http = 200, ...rest } = await pay.customerHttp(event.httpMethod, caller, body);
    return reply(http, rest);
  }
  if (!path.endsWith("/ServiceVoucher") && event.httpMethod === "POST") {
    const gate = await pay.customerGate(str(body.action, 40), caller); // card_required for submit / accept-quote
    if (gate) { const { http, ...e } = gate; return reply(http, e); }
  }
  const r = path.endsWith("/ServiceVoucher")
    ? await svc.voucherHttp(event.httpMethod, caller, body, now)
    : await svc.customerHttp(event.httpMethod, caller, event.queryStringParameters || {}, body, now);
  const { http = 200, ...rest } = r;
  // Round 5 (card holds): extra work approved -> its own hold; free cancel -> release; accepted new time -> re-time the hold.
  const act = event.httpMethod === "POST" ? str(body.action, 40) : null;
  const rid = str(body.requestId, 80);
  if (http === 200 && rid && !path.endsWith("/ServiceVoucher") && !rest.idempotent) {
    const hp = pay.holds;
    const after = act === "approve-change" && body.approve === true ? hp.onChangeApproved(rid, now)
      : act === "cancel" && !rest.preview ? hp.release(rid, rest.lateFee ? "cancelled_after_fee" : "customer_cancel", now)
      : act === "accept-reschedule" ? hp.onRescheduled(rid, now) : null;
    if (after) {
      await after.catch((e) => console.warn(`holds.${act}`, e.code || e.message));
      if (rest.request?.requestId) rest.request = await svc.customerHttp("GET", caller, { requestId: rid }, {}, now).then((g) => g.request || rest.request).catch(() => rest.request);
    }
  }
  if (!path.endsWith("/ServiceVoucher")) {
    if (rest.request?.requestId) rest.request = await pay.decorateDetail(rest.request, caller.userId, now).catch((e) => { console.warn("payments.decorate", e.message); return rest.request; });
    if (http === 200 && rest.mode === "instant" && str(body.action, 40) === "price-preview") rest.bill = await pay.previewBill(rest, now).catch(() => null);
  }
  return reply(http, rest);
}

function dispatcherFor(T) {
  return makeDispatch({
    hooks: withPayments(T, serviceFor(T).hooks),
    ddb, T,
    loadAll: (keys) => loadAll(ddb, T.config, keys),
    matchFor: (request, now, profile) => runMatch(T, request, now, profile || null),
    getProfile: (id) => getProfile(T, id),
    push: makePush({ ddb, T, GetCommand, UpdateCommand }),
    ratings: ratingsFor(T),
    onJobCompleted: (id, now) => onboardingFor(T).refresh(id, now),
  });
}

/** Run a dispatcher action, then send its queued pushes before the Lambda returns. */
async function withFlush(d, fn) {
  const r = await fn(d);
  await d.flush();
  return r;
}

// ── HTTP: /MechanicJobs (Cognito) ───────────────────────────────────────────
async function mechanicJobs(event, context, T, now) {
  const caller = verifiedCaller(event, context);
  if (!caller.ok) return reply(401, { error: caller.reason, detail: caller.detail });
  const method = event.httpMethod;
  const body = method === "POST" ? JSON.parse(event.body || "{}") : {};
  const q = event.queryStringParameters || {};
  const masterMechanicId = str(method === "GET" ? q.masterMechanicId : body.masterMechanicId);
  if (!masterMechanicId) return reply(400, { error: "masterMechanicId required" });
  if (!(await activeMember(T, caller.userId, masterMechanicId))) return reply(403, { error: "not_a_member_of_this_shop" });
  const d = dispatcherFor(T);

  if (method === "GET") {
    const from = Date.parse(q.from) || now - 86400000;
    const to = Date.parse(q.to) || now + 14 * 86400000;
    if (to - from > 62 * 86400000) return reply(400, { error: "range at most 62 days" });
    const mine = await d.myOffersAndJobs(caller.userId, new Date(from).toISOString(), new Date(to).toISOString(), now);
    return reply(200, { ...mine, quoteRequests: await serviceFor(T).quoteRequestsFor(caller.userId, now),
      standing: await extrasFor(T).offenders.standing("mechanic", caller.userId, now), policy: await mechanicPolicyNumbers(T) });
  }

  const action = str(body.action, 40);
  // Round 3: paused for offenses / location sharing off -> cannot take jobs.
  if (action === "accept-offer" || action === "send-quote") {
    const me = await getProfile(T, caller.userId);
    const gate = await extrasFor(T).takeJobsGateNow(me);
    if (gate) return reply(gate === "mechanic_paused" ? 403 : 409, gate === "profile_photo_required" ? photoGateBody() : { error: gate });
    const payGate = await paymentsFor(T).mechanicGate(me); // payments_not_set_up (Connect charges not enabled)
    if (payGate) { const { http, ...e } = payGate; return reply(http, e); }
  }
  if (["post-location", "propose-reschedule", "accept-reschedule", "decline-reschedule", "no-show", "findings-upload-url", "record-findings"].includes(action)) {
    const x = extrasFor(T);
    let r;
    if (action === "post-location") r = await x.live.post(caller.userId, await getProfile(T, caller.userId), body, now);
    else if (action === "propose-reschedule") r = await x.policy.mechanicPropose(caller.userId, body, now);
    else if (action === "accept-reschedule" || action === "decline-reschedule") {
      r = await x.policy.mechanicRespond(caller.userId, body, action === "accept-reschedule", now);
      if (action === "accept-reschedule" && (r.http || 200) < 300 && !r.idempotent) {
        const j = (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId: str(body.jobId, 80) } }))).Item;
        if (j?.requestId) await paymentsFor(T).holds.onRescheduled(j.requestId, now).catch((e) => console.warn("holds.onRescheduled", e.code || e.message));
      }
    } else if (action === "no-show") {
      r = await x.policy.customerNoShow(caller.userId, body, now);
      // The fee was captured from the hold (or charged); whatever is still held goes back now.
      if ((r.http || 200) < 300) {
        const j = (await ddb.send(new GetCommand({ TableName: T.job, Key: { jobId: str(body.jobId, 80) } }))).Item;
        if (j?.requestId) await paymentsFor(T).holds.release(j.requestId, "no_show", now).catch((e) => console.warn("holds.release", e.code || e.message));
      }
    }
    else if (action === "findings-upload-url") r = await x.findings.uploadUrl(caller.userId, body);
    else r = await x.findings.record(caller.userId, body, now);
    const { http = 200, ...rest } = r;
    return http === 204 ? { statusCode: 204, headers: CORS, body: "" } : reply(http, rest);
  }
  if (["send-quote", "decline-request", "ask-question", "request-change"].includes(action)) {
    const svc = serviceFor(T);
    const r = await svc.mechanicAction(action, caller.userId, body, now);
    await svc.flush();
    const { http = 200, ...rest } = r;
    if (action === "send-quote" && http < 300 && !rest.idempotent) await paymentsFor(T).onQuoteSent(str(body.requestId, 80), caller.userId, now).catch((e) => console.warn("payments.onQuoteSent", e.code || e.message));
    return reply(http, rest);
  }
  const id = str(body.requestId || body.jobId, 80);
  if (!id) return reply(400, { error: "requestId or jobId required" });
  let r;
  if (action === "accept-offer") r = await withFlush(d, (x) => x.accept(id, caller.userId, now));
  else if (action === "decline-offer") r = await withFlush(d, (x) => x.decline(id, caller.userId, str(body.reason, 200), now));
  else if (action === "job-status") {
    r = await withFlush(d, (x) => x.setJobStatus(id, caller.userId, str(body.status, 20), now));
    // Live location ends at arrival: the latest position is deleted (TTL would also clear it).
    if ((r.http || 200) < 300 && ["arrived", "in_progress", "completed"].includes(str(body.status, 20))) await extrasFor(T).live.clear(id);
  }
  else if (action === "cancel-job") r = await withFlush(d, (x) => x.mechanicCancel(id, caller.userId, str(body.reason, 300), now));
  else if (action === "rate-customer") r = await ratingsFor(T).rate("mechanic", id, caller.userId,
    { customerStars: body.customerStars, tags: body.tags, comment: body.comment }, now);
  else return reply(400, { error: "unknown_action", actions: ["accept-offer", "decline-offer", "job-status", "cancel-job", "rate-customer", "send-quote", "decline-request", "ask-question", "request-change",
    "post-location", "propose-reschedule", "accept-reschedule", "decline-reschedule", "no-show", "findings-upload-url", "record-findings"] });
  const { http = 200, ...rest } = r;
  if (rest.job) { const { customerUserId, ...job } = rest.job; rest.job = job; } // mechanic never gets the customer id
  return reply(http, rest);
}

async function direct(event, T, now, context) {
  switch (event.action) {
    case "match":
      return runMatch(T, event.request, now);
    case "book": {
      const customerUserId = str(event.customerUserId, 80);
      if (!customerUserId) return { error: "customerUserId required" };
      const cfg = await loadAll(ddb, T.config, ["engine", "services"]);
      const { request, errors } = validateBookingRequest(event.request, { engine: cfg.engine.value, services: cfg.services.value }, now);
      if (errors.length) return { error: "invalid_request", errors };
      return withFlush(dispatcherFor(T), (d) => d.book(customerUserId, request, now));
    }
    case "choose":
      return withFlush(dispatcherFor(T), (d) => d.choose(str(event.requestId, 80), str(event.customerUserId, 80), event.choice, now));
    case "customer-cancel":
      return withFlush(dispatcherFor(T), (d) => d.customerCancel(str(event.requestId, 80), str(event.customerUserId, 80), now));
    case "get-request":
      return (await dispatcherFor(T).getRequest(str(event.requestId, 80))) || { error: "not_found" };
    case "phone-push-check": {
      // DEV only: one service phone push to ONE customer's registered phones (ops check of phonePush.mjs).
      if (T.env !== "dev") return { error: "dev_only" };
      const id = str(event.customerUserId, 80);
      if (!id) return { error: "customerUserId required" };
      return phonePushFor(T).sendToCustomer(id, str(event.kind, 40) || "status_changed", { requestId: str(event.requestId, 120) });
    }
    case "rate-mechanic": {
      const { http, ...rest } = await ratingsFor(T).rate("customer", str(event.jobId, 80), str(event.customerUserId, 80),
        { mechanicStars: event.mechanicStars, workStars: event.workStars, tags: event.tags, comment: event.comment }, now);
      return rest;
    }
    case "get-rating": {
      const row = await ratingsFor(T).getRow(str(event.jobId, 80));
      if (!row || row.customerUserId !== str(event.customerUserId, 80)) return { error: "not_found" };
      return ratingView(row, "customer");
    }
    case "sweep-offers": {
      const offers = await withFlush(dispatcherFor(T), (d) => d.sweep(now));
      const quotes = await serviceFor(T).sweepQuotes(now);
      let rem = {}, pays = {};
      try { rem = await extrasFor(T).reminders.sweep(now); } catch (e) { console.warn("reminders.sweep", e.message); rem = { remindersError: e.message }; }
      // Round 5: scheduled card holds, hold retries / re-auth / auto-cancel, automatic charge retries.
      try { pays = await paymentsFor(T).holds.sweep(now); } catch (e) { console.warn("payments.sweep", e.message); pays = { paymentsError: e.message }; }
      return { ...offers, ...quotes, ...rem, ...pays };
    }
    case "payments-sweep": {
      // Injectable clock for tests (IAM direct invoke only), same rule as sweep-reminders: an injected now needs requestIds.
      const at = event.now ? Date.parse(event.now) : now;
      if (!Number.isFinite(at)) return { error: "now must be an ISO time" };
      const only = Array.isArray(event.requestIds) ? event.requestIds.map((x) => str(x, 80)).filter(Boolean).slice(0, 50) : null;
      if (event.now && !only) return { error: "requestIds required with an injected now" };
      return paymentsFor(T).holds.sweep(at, { only });
    }
    case "payments-budget-check":
      // DEV + test mode only: inject the month's absorbed amount and run the 80% / 100% alert check (month "2099-01" for tests).
      return paymentsFor(T).devBudgetCheck(event, now);
    case "payments-staff-retry": {
      // Staff "retry now" (ZoooomInternalServicePayments can forward it): service charge with the customer's current card, or the hold.
      const rq = str(event.requestId, 80);
      if (!str(event.by, 120)?.startsWith("staff:")) return { error: "by required (staff:<email>)" };
      const pay = paymentsFor(T);
      const c = await pay.on();
      if (!c) return { error: "payments_disabled" };
      const row = (await ddb.send(new GetCommand({ TableName: T.request, Key: { requestId: rq } }))).Item;
      if (!row) return { error: "not_found" };
      const r = row.payment?.holdProblem ? await pay.holds.retryHold(rq, now) : await pay.retryChargeCore(c, rq, now);
      return { ok: true, by: event.by, result: r?.status || r?.error || r?.skipped || null };
    }
    case "sweep-reminders": {
      // Injectable clock for tests: IAM direct invoke only (no gateway route reaches this).
      const at = event.now ? Date.parse(event.now) : now;
      if (!Number.isFinite(at)) return { error: "now must be an ISO time" };
      // requestIds: only those rows (an injected future clock must never fire other people's reminders/no-shows).
      const only = Array.isArray(event.requestIds) ? event.requestIds.map((x) => str(x, 80)).filter(Boolean).slice(0, 50) : null;
      if (event.now && !only) return { error: "requestIds required with an injected now" };
      return extrasFor(T).reminders.sweep(at, { only });
    }
    case "offenders-list":
      return extrasFor(T).offenders.list(str(event.type, 20), now, Number(event.limit) || 100);
    case "offenders-lift":
      return extrasFor(T).offenders.lift(str(event.type, 20), str(event.subjectId, 80), str(event.note, 500), str(event.by, 120), now);
    case "offenders-standing":
      return extrasFor(T).offenders.standing(str(event.type, 20), str(event.subjectId, 80), now);
    case "sync-calendars":
      return calendarsFor(T).sweep(now, async (id) => (await getProfile(T, id))?.timeZone,
        () => (context?.getRemainingTimeInMillis ? context.getRemainingTimeInMillis() : Infinity));
    case "config-get":
      return event.version != null
        ? (await getConfigVersion(ddb, T.config, event.key, event.version)) || { error: "not_found" }
        : loadConfig(ddb, T.config, event.key, { fresh: true });
    case "config-put": {
      const errors = validateConfig(event.key, event.value);
      if (errors.length) return { error: "invalid_config", errors };
      if (!str(event.changedBy, 80)) return { error: "changedBy required" };
      return putConfig(ddb, T.config, event.key, event.value,
        { changedBy: str(event.changedBy, 80), note: str(event.note, 300), expectVersion: event.expectVersion });
    }
    case "config-seed": {
      const out = {};
      for (const k of CONFIG_KEYS) {
        try { await loadConfig(ddb, T.config, k, { fresh: true }); out[k] = "exists, untouched"; }
        catch (e) {
          if (e.code !== "config_missing") throw e;
          const r = await putConfig(ddb, T.config, k, DEFAULT_CONFIG[k], { changedBy: str(event.changedBy, 80) || "seed", note: "seed from defaults.mjs", expectVersion: 0 });
          out[k] = `seeded v${r.version}`;
        }
      }
      return out;
    }
    case "staff-set-capability":
      return staffSetCapability(T, event, now);
    // Onboarding staff tools (IAM only): review queue, file viewing, decisions.
    case "staff-credential-queue":
      return onboardingFor(T).staffQueue();
    case "staff-credential-file-url":
      return onboardingFor(T).staffFileUrl(event);
    case "staff-review-credential":
      return onboardingFor(T).staffReview(event, now);
    case "staff-set-background":
      return onboardingFor(T).staffSetBackground(event, now);
    case "staff-flag-complaint":
      return onboardingFor(T).staffComplaint(event, now);
    case "staff-clear-complaint":
      return onboardingFor(T).staffComplaint(event, now, { clear: true });
    case "onboarding-view":
      return obView(T, str(event.mechanicUserId, 80), now);
    case "staff-review-photo":
      return identityFor(T).staffReviewPhoto(event, now);
    case "staff-photo-url": {
      const p = await getProfile(T, str(event.mechanicUserId, 80));
      return { url: await identityFor(T).photoUrl(p?.profilePhoto?.key || p?.photoOffer?.key || null) };
    }
    case "sweep-onboarding":
      return onboardingFor(T).sweep(now);
    case "coverage-get": case "coverage-put": case "coverage-check": case "coverage-history": case "coverage-waitlist-counts":
      return coverageDirect(event, T, now);
    // Round 3 payments (backend A). Staff refund comes from ZoooomInternalServicePayments with by = staff:<email>.
    case "payments-refund":
      return paymentsFor(T).staffRefund({ requestId: str(event.requestId, 80), amount: event.amount ?? null, note: str(event.note, 500), by: str(event.by, 120),
        kind: event.kind === "late_fee" ? "late_fee" : "service" }, now);
    case "payments-get":
      return paymentsFor(T).staffGet(str(event.requestId, 80));
    case "payments-late-fee-quote":
      return paymentsFor(T).lateFeeQuote(str(event.requestId, 80));
    case "payments-charge-late-fee":
      return paymentsFor(T).chargeLateFee(str(event.requestId, 80), str(event.reason, 20), now);
    case "payments-dev-fixture":
      return paymentsFor(T).devFixture(event);
    default:
      return { error: "unknown_action" };
  }
}

export const handler = async (event, context) => {
  const T = tables(context);
  const now = Date.now();
  try {
    if (!event?.httpMethod) return await direct(event || {}, T, now, context); // IAM direct invoke
    if (event.httpMethod === "OPTIONS") return reply(200, {});
    const path = event.resource || event.path || "";
    if (path.endsWith("/StripeConnectWebhook")) return await stripeWebhook(event, T, now);
    if (path.endsWith("/MechanicConnectReturn") && event.httpMethod === "GET") { // PUBLIC: Stripe onboarding -> back into the mechanic app
      const to = connectReturnTarget(T.env, event.queryStringParameters?.r);
      return { statusCode: 302, headers: { Location: to, "Content-Type": "text/html", "Cache-Control": "no-store" },
        body: `<!DOCTYPE html><meta http-equiv="refresh" content="0;url=${to}"><p>Returning to Carsido Mechanic&hellip; <a href="${to}">Open the app</a></p>` };
    }
    if (path.endsWith("/MechanicPlans") && event.httpMethod === "GET") return await publicPlans(T, now);
    if (path.endsWith("/ServiceCoverage")) return await publicCoverage(event, T, now);
    if (path.endsWith("/MechanicCalendar") && event.httpMethod === "GET") return await calendarFeed(event, T, now);
    if (path.endsWith("/MechanicSettings")) return await settings(event, context, T, now);
    if (path.endsWith("/MechanicJobs")) return await mechanicJobs(event, context, T, now);
    if (path.endsWith("/ServiceRequests") || path.endsWith("/ServiceVoucher") || path.endsWith("/ServicePricePreview") || path.endsWith("/ServicePush") || path.endsWith("/ServicePayments")) return await serviceHttp(event, context, T, now, path);
    return reply(404, { error: "not_found" });
  } catch (e) {
    if (e instanceof SyntaxError) return reply(400, { error: "invalid_json" });
    console.error("CarsidoMechanicEngine", e);
    if (!event?.httpMethod) return { error: e.code || "internal", message: e.message };
    return reply(e.status || 500, { error: e.code || "internal" });
  }
};
