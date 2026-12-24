"""E2E for Round 3 backend B on DEV ONLY: cancellation policy, reschedule proposals, offenders (+ staff lift),
reminders (injected clock), live location, web push (a REAL send through Mozilla's push service), diagnostic findings.

Gateway h7g4lqgvof/dev -> CarsidoMechanicEngine:Dev. Customers A and B: throwaway users in the customer dev pool
(@e2e.carsido.com). Mechanic: the dev test mechanic (authz-mech, shop master-authz-test); profile snapshotted and
restored byte-for-byte; its offense rows created by the run are deleted. Coverage: ca-bay-area ON for the run,
restored (all OFF) at the end. Staff routes: ZoooomInternalServiceOffenders:Dev invoked with the event the gateway
builds after ZoooomInternalStaffAuth (no staff account needed); the gateway route is checked for 401.
If backend A's payment gates are live, its payments-dev-fixture gives the customers a test card and the mechanic the
test connected account (removed at the end). Needs boto3 + websockets + node + the default AWS profile.

  python3 e2e/service_policy_e2e.py
"""
import asyncio, base64, datetime as dt, json, os, subprocess, sys, time, urllib.error, urllib.request, uuid
from decimal import Decimal
import boto3
from boto3.dynamodb.conditions import Key
import websockets

REGION = "us-west-2"; ENV = "dev"
BASE = "https://h7g4lqgvof.execute-api.us-west-2.amazonaws.com/dev"
STAFF_API = "https://0ntan6ver9.execute-api.us-west-2.amazonaws.com/dev"; STAFF_POOL = "us-west-2_TXqy6UVpM"
CUST_POOL = "us-west-2_YbCcOFoOH"; CUST_CLIENT = "27obdesaqia89r76l4ui9ae912"
MECH_CLIENT = "6g5tk0ac7jn2b6pm2dknp134ol"; MECH_USER = "authz-mech-1794984312@e2e.carsido.com"; MECH_PW = "Test1234!"; SHOP = "master-authz-test"
ZIP = "94107"; ADDRESS = "77 Policy Test Street Apt 3"
WEBPUSH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "functions", "CarsidoMechanicEngine", "webPush.mjs")
AP = "wss://push.services.mozilla.com"

ddb = boto3.resource("dynamodb", region_name=REGION)
cog = boto3.client("cognito-idp", region_name=REGION)
lam = boto3.client("lambda", region_name=REGION)
s3 = boto3.client("s3", region_name=REGION)
tbl = lambda n: ddb.Table(f"{n}_{ENV}")
results = []
RUN_START = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")

def ok(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {str(detail)[:600]}"))

def invoke(payload, fn="CarsidoMechanicEngine:Dev"):
    return json.loads(lam.invoke(FunctionName=fn, Payload=json.dumps(payload).encode())["Payload"].read())

def http(method, path, body=None, tok=None, raw_url=None):
    req = urllib.request.Request(raw_url or BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", **({"Authorization": tok} if tok else {})})
    try:
        with urllib.request.urlopen(req) as r:
            raw = r.read() or b"{}"
            return r.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as e:
        raw = e.read() or b"{}"
        try: return e.code, json.loads(raw)
        except Exception: return e.code, {"raw": raw.decode()[:200]}

def iso(t): return t.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")
def now_utc(): return dt.datetime.now(dt.timezone.utc)
def hours(h): return now_utc() + dt.timedelta(hours=h)
def pt(s): return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
def sub_of(tok): return json.loads(base64.urlsafe_b64decode(tok.split(".")[1] + "=="))["sub"]

def node(js):
    r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True, timeout=30)
    if r.returncode: raise RuntimeError(r.stderr[:500])
    return json.loads(r.stdout)

TS = int(time.time())
created = {"users": [], "requests": set(), "jobs": set(), "vehicles": [], "userRows": [], "s3": []}
VIN = ("1E2EPOL" + uuid.uuid4().hex.upper())[:17]

def make_customer(tag, first):
    email = f"e2e-pol-{tag}-{TS}@e2e.carsido.com"; pw = "Pol-e2e-" + uuid.uuid4().hex[:8] + "A1!"
    cog.admin_create_user(UserPoolId=CUST_POOL, Username=email, MessageAction="SUPPRESS",
                          UserAttributes=[{"Name": "email", "Value": email}, {"Name": "email_verified", "Value": "true"},
                                          {"Name": "given_name", "Value": first}, {"Name": "family_name", "Value": "Tester"}])
    created["users"].append(email)
    cog.admin_set_user_password(UserPoolId=CUST_POOL, Username=email, Password=pw, Permanent=True)
    r = cog.initiate_auth(ClientId=CUST_CLIENT, AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": email, "PASSWORD": pw})
    return email, r["AuthenticationResult"]["IdToken"]

def svc(tok, **body): return http("POST", "/ServiceRequests", body, tok)
def detail(tok, rid): return http("GET", f"/ServiceRequests?requestId={rid}", None, tok)
def loc(tok, rid): return http("GET", f"/ServiceRequests?requestId={rid}&location=1", None, tok)
def mjobs(**body): return http("POST", "/MechanicJobs", {"masterMechanicId": SHOP, **body}, MTOK)
def mset(**body): return http("POST", "/MechanicSettings", {"masterMechanicId": SHOP, **body}, MTOK)
def mget(): return http("GET", f"/MechanicJobs?masterMechanicId={SHOP}&from={iso(hours(-24))}&to={iso(hours(24 * 9))}", None, MTOK)
def staff(method, body=None, query=None):
    ev = {"httpMethod": method, "resource": "/service-offenders", "path": "/service-offenders", "queryStringParameters": query,
          "body": json.dumps(body) if body is not None else None,
          "requestContext": {"authorizer": {"claims": {"iss": f"https://cognito-idp.{REGION}.amazonaws.com/{STAFF_POOL}", "token_use": "id",
                                                         "email": "e2e-service-policy@e2e.carsido.com", "sub": "e2e-staff"}}}}
    out = invoke(ev, "ZoooomInternalServiceOffenders:Dev")
    return out.get("statusCode"), json.loads(out.get("body") or "{}")

def draft(ws, we, **over):
    d = {"vehicle": {"garageVehicleId": VIN, "year": 2019, "make": "Honda", "model": "Civic", "mileage": 42000},
         "mode": "expert", "serviceTypes": ["oil_change"], "when": ["soon"], "parts": "mechanic", "safetyFlags": [],
         "zip": ZIP, "address": ADDRESS, "windowStart": iso(ws), "windowEnd": iso(we), "slotLabel": "Test",
         "consentVersion": "svc-terms-v1", "useVoucher": False, "source": "e2e-policy"}
    d.update(over); return d

def book(tok, tag, start_h, len_h=4):
    """Instant oil change -> offered to the test mechanic -> accepted. Returns (requestId, jobId)."""
    s, r = svc(tok, action="submit", idempotencyKey=f"e2e-pol-{TS}-{tag}", draft=draft(hours(start_h), hours(start_h + len_h)))
    rid = r.get("requestId"); created["requests"].add(rid)
    if s not in (200, 201): return rid, None, (s, r)
    s, a = mjobs(action="accept-offer", requestId=rid)
    jid = (a.get("job") or {}).get("jobId"); created["jobs"].add(jid)
    return rid, jid, (s, a)

def job(jid): return tbl("CarsidoMechanicJob").get_item(Key={"jobId": jid}).get("Item") or {}
def reqrow(rid): return tbl("CarsidoMechanicRequest").get_item(Key={"requestId": rid}).get("Item") or {}

# ── autopush (Mozilla's real push service, used by Firefox) ────────────────────
async def ap_register(n, key):
    async with websockets.connect(AP) as ws:
        await ws.send(json.dumps({"messageType": "hello", "use_webpush": True, "uaid": ""}))
        uaid = json.loads(await ws.recv())["uaid"]; chans = []
        for _ in range(n):
            cid = str(uuid.uuid4())
            await ws.send(json.dumps({"messageType": "register", "channelID": cid, "key": key}))
            chans.append((cid, json.loads(await ws.recv())["pushEndpoint"]))
        return uaid, chans

async def ap_unregister(uaid, cid):
    async with websockets.connect(AP) as ws:
        await ws.send(json.dumps({"messageType": "hello", "use_webpush": True, "uaid": uaid, "channelIDs": [cid]}))
        await ws.recv()
        await ws.send(json.dumps({"messageType": "unregister", "channelID": cid}))
        return json.loads(await ws.recv())

async def ap_collect(uaid, cids, wait=10):
    got = []
    async with websockets.connect(AP) as ws:
        await ws.send(json.dumps({"messageType": "hello", "use_webpush": True, "uaid": uaid, "channelIDs": cids}))
        await ws.recv()
        end = time.time() + wait
        while time.time() < end:
            try: m = json.loads(await asyncio.wait_for(ws.recv(), timeout=max(0.5, end - time.time())))
            except asyncio.TimeoutError: break
            if m.get("messageType") == "notification":
                got.append(m)
                await ws.send(json.dumps({"messageType": "ack", "updates": [{"channelID": m["channelID"], "version": m["version"]}]}))
    return got

# ── setup ───────────────────────────────────────────────────────────────────
mtok = cog.initiate_auth(ClientId=MECH_CLIENT, AuthFlow="USER_AUTH", AuthParameters={"USERNAME": MECH_USER, "PREFERRED_CHALLENGE": "PASSWORD", "PASSWORD": MECH_PW})
MTOK = mtok["AuthenticationResult"]["IdToken"]; ME = sub_of(MTOK)
profiles = tbl("CarsidoMechanicProfile")
def all_off(v): return not v["consumerEnabled"] and not any(r["enabled"] for r in v["regions"])
# Other e2e suites (service-requests, service-payments) share this mechanic and the coverage switch.
# Wait until none is mid-run (coverage all OFF, no payments fixture on the mechanic) so we never
# snapshot another run's temporary state or flip it under them.
for _ in range(90):
    cov0 = invoke({"action": "config-get", "key": "serviceCoverage"})
    if all_off(cov0["value"]) and not (profiles.get_item(Key={"mechanicUserId": ME})["Item"].get("stripeConnect") or {}).get("fixture"): break
    print("another e2e run is using the shared mechanic / coverage; waiting ..."); time.sleep(10)
else:
    sys.exit("shared mechanic / coverage still busy after 15 min; not starting")
SNAPSHOT = profiles.get_item(Key={"mechanicUserId": ME})["Item"]
COV_VALUE0, COV_VER0 = cov0["value"], cov0["version"]
FIXTURE = False

try:
    AEMAIL, ATOK = make_customer("a", "Avery"); A = sub_of(ATOK)
    BEMAIL, BTOK = make_customer("b", "Blake"); B = sub_of(BTOK)
    tbl("ZoooomUser").put_item(Item={"IdUser": A, "email": AEMAIL, "firstName": "Avery", "lastName": "Tester", "vehicles": []}); created["userRows"].append((A, AEMAIL))
    tbl("ZoooomUser").put_item(Item={"IdUser": B, "email": BEMAIL, "firstName": "Blake", "lastName": "Tester", "vehicles": []}); created["userRows"].append((B, BEMAIL))
    tbl("ZoooomVehicle").put_item(Item={"vin": VIN, "userId": B, "make": "Honda", "model": "Civic", "year": "2019", "mileage": 41000, "serviceRecords": []}); created["vehicles"].append((VIN, B))

    caps = dict(SNAPSHOT.get("capabilities") or {})
    for c, st in (("basic_maintenance", "claimed"), ("brakes", "verified"), ("diagnostics", "verified"), ("electrical", "verified")):
        caps[c] = {"status": st, "since": "2026-12-24T00:00:00Z", "by": "staff:e2e"}
    allday = {d: [["00:00", "23:59"]] for d in ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]}
    profiles.update_item(Key={"mechanicUserId": ME},
        UpdateExpression="SET bookingMode = :c, takingJobs = :t, standing = :a, eligibleClasses = :e, capabilities = :caps, weeklyHours = :w, dailyJobLimit = :d, homeBase = :h, serviceRadiusMiles = :r, #tz = :tz, gapMinutes = :g REMOVE lastLocation, locationSharing, standingReason",
        ExpressionAttributeNames={"#tz": "timeZone"},
        ExpressionAttributeValues={":c": "confirm", ":t": True, ":a": "active", ":e": ["tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery", "repair", "ac"],
                                   ":caps": caps, ":w": allday, ":d": 20, ":h": {"lat": Decimal("37.7749"), "lng": Decimal("-122.4194")}, ":r": 20,
                                   ":tz": "America/Los_Angeles", ":g": 0})
    fx = invoke({"action": "payments-dev-fixture", "mechanicUserId": ME, "customerUserId": A, "card": "visa"})
    if not fx.get("error"):
        FIXTURE = True
        invoke({"action": "payments-dev-fixture", "customerUserId": B, "card": "visa"})
    print("payments fixture:", "used" if FIXTURE else f"not available ({fx.get('error')})")

    on = json.loads(json.dumps(COV_VALUE0)); on["consumerEnabled"] = True
    for r in on["regions"]:
        if r["id"] == "ca-bay-area": r["enabled"] = True
    put = invoke({"action": "coverage-put", "value": on, "expectVersion": COV_VER0, "changedBy": "e2e:service-policy", "note": "e2e: Bay Area on for the run"})
    ok("setup: coverage Bay Area on for the run", put.get("version"), put)
    time.sleep(31)  # engine config cache

    # ── 1. location-sharing consent gates every accept path ──────────────────
    s, st = http("GET", f"/MechanicSettings?masterMechanicId={SHOP}", None, MTOK)
    ok("settings: profile.locationSharing present, enabled:false before consent", s == 200 and st["profile"]["locationSharing"]["enabled"] is False, st.get("profile", {}).get("locationSharing"))
    s, r = mjobs(action="accept-offer", requestId="req_nothing")
    ok("accept-offer without location sharing -> 409 location_sharing_required", s == 409 and r.get("error") == "location_sharing_required", (s, r))
    s, r = mjobs(action="send-quote", requestId="srq_nothing", lines=[{"label": "x", "kind": "labor", "amount": 1}], slotStart=iso(hours(30)), slotEnd=iso(hours(31)))
    ok("send-quote without location sharing -> 409 location_sharing_required", s == 409 and r.get("error") == "location_sharing_required", (s, r))
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-pol-{TS}-nosharing", draft=draft(hours(30), hours(34)))
    created["requests"].add(r.get("requestId"))
    ok("matcher skips a mechanic without sharing -> no offer (no_mechanic)", s == 201 and r.get("status") == "no_mechanic", (s, r))
    s, r = mset(action="set-location-sharing", enabled=True)
    ok("set-location-sharing without consentVersion -> 400", s == 400, (s, r))
    s, r = mset(action="set-location-sharing", enabled=True, consentVersion="location-v1")
    ok("set-location-sharing on -> stored with consentVersion + at", s == 200 and r["locationSharing"]["enabled"] and r["locationSharing"]["consentVersion"] == "location-v1", (s, r))
    s, st = http("GET", f"/MechanicSettings?masterMechanicId={SHOP}", None, MTOK)
    ok("settings: locationSharing.enabled true", st["profile"]["locationSharing"]["enabled"] is True, st["profile"].get("locationSharing"))
    s, mj = mget()
    pol = mj.get("policy", {})
    ok("GET /MechanicJobs: standing ok + policy numbers from config", mj.get("standing", {}).get("status") == "ok" and pol.get("cancellationPolicy", {}).get("freeUntilHours") == 24
       and pol.get("cancellationPolicy", {}).get("noShowGraceMinutes") == 15 and pol.get("liveLocation", {}).get("visibleMinutesBefore") == 20 and pol.get("offenderPolicy", {}).get("blockAt") == 3, (mj.get("standing"), pol))

    # ── 2. web push: subscribe B with a REAL Mozilla push endpoint ───────────
    s, k = http("GET", "/ServicePush", None, BTOK)
    VAPID = k.get("vapidPublicKey")
    ok("GET /ServicePush -> vapidPublicKey (65-byte P-256 point)", s == 200 and len(base64.urlsafe_b64decode(VAPID + "==")) == 65, (s, k))
    s, r = http("GET", "/ServicePush", None, None)
    ok("GET /ServicePush needs a customer token (401)", s == 401, (s, r))
    UA = node("import {createECDH, randomBytes} from 'node:crypto'; const e=createECDH('prime256v1'); e.generateKeys();"
              "const b=(x)=>Buffer.from(x).toString('base64url'); console.log(JSON.stringify({priv:b(e.getPrivateKey()), pub:b(e.getPublicKey()), auth:b(randomBytes(16))}))")
    UAID, CHANS = asyncio.run(ap_register(2, VAPID))
    s, r = http("POST", "/ServicePush", {"action": "subscribe", "subscription": {"endpoint": "https://evil.example.com/push/1", "keys": {"p256dh": UA["pub"], "auth": UA["auth"]}}}, BTOK)
    ok("subscribe to a non push-service URL -> 400 unsupported_push_service (no SSRF)", s == 400 and r.get("error") == "unsupported_push_service", (s, r))
    for cid, ep in CHANS:
        s, r = http("POST", "/ServicePush", {"action": "subscribe", "subscription": {"endpoint": ep, "keys": {"p256dh": UA["pub"], "auth": UA["auth"]}}, "userAgent": "e2e"}, BTOK)
    ok("subscribe two real Mozilla endpoints -> stored", s == 200 and r.get("subscriptions") == 2, (s, r))
    un = asyncio.run(ap_unregister(UAID, CHANS[1][0]))
    ok("second channel unregistered at Mozilla (its endpoint will answer 404/410)", un.get("status") == 200, un)

    # ── 3. customer A: late cancel -> preview, confirm -> fee + offense 1 ─────
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-pol-{TS}-free", draft=draft(hours(40), hours(44)))
    RF = r.get("requestId"); created["requests"].add(RF)
    s, a = mjobs(action="accept-offer", requestId=RF); created["jobs"].add((a.get("job") or {}).get("jobId"))
    s, r = svc(ATOK, action="cancel", requestId=RF)
    ok("cancel > 24 h ahead -> cancelled at once, no fee, no preview", s == 200 and not r.get("preview") and r.get("lateFee") is None and r["request"]["status"] == "cancelled", (s, r.get("lateFee"), r.get("request", {}).get("status")))
    RA1, JA1, info = book(ATOK, "a1", 3)
    ok("A booked a job starting in ~3 h", JA1, info)
    s, d = detail(ATOK, RA1)
    c = d["request"].get("cancellation") or {}
    ok("detail.cancellation shows the fee before the tap ($42.50 = 50% of $85)", c.get("lateFeeIfCancelledNow") == 42.5 and c.get("freeUntilHours") == 24, c)
    s, r = svc(ATOK, action="cancel", requestId=RA1)
    ok("late cancel without confirmLateFee -> preview, nothing cancelled", s == 200 and r.get("preview") and (r.get("lateFee") or {})["amount"] == 42.5 and "42.50" in (r.get("lateFee") or {})["text"]
       and r["request"]["status"] == "booked", (s, r.get("lateFee"), r.get("request", {}).get("status")))
    s, r = svc(ATOK, action="cancel", requestId=RA1, confirmLateFee=True, reason="Plans changed")
    ok("late cancel confirmed -> cancelled + late fee recorded/charged", s == 200 and r["request"]["status"] == "cancelled" and (r.get("lateFee") or {})["amount"] == 42.5
       and (r.get("lateFee") or {})["status"] in ("pending_charge", "charged", "requires_action", "failed", "skipped"), (s, r.get("lateFee")))
    ok("job cancelled + late_fee on the request timeline", job(JA1).get("status") == "cancelled" and any(t["kind"] == "late_fee" for t in r["request"]["timeline"]), r["request"]["timeline"][-3:])
    s, lst = http("GET", "/ServiceRequests", None, ATOK)
    ok("A standing warned, 1 offense", lst.get("standing", {}).get("status") == "warned" and lst["standing"]["offenses90d"] == 1, lst.get("standing"))

    # ── 4. A: late reschedule (offense 2) -> mechanic accepts -> job moves ────
    RA2, JA2, info = book(ATOK, "a2", 5)
    ok("A booked a second job (~5 h)", JA2, info)
    old_start = job(JA2).get("startAt")
    NEW_WS, NEW_WE = hours(20), hours(24)
    s, r = svc(ATOK, action="reschedule", requestId=RA2, windowStart=iso(NEW_WS), windowEnd=iso(NEW_WE), slotLabel="Tomorrow AM", reason="Work call")
    prop = r.get("request", {}).get("rescheduleProposal") or {}
    ok("late reschedule -> proposal pending, lateOffense, status reschedule_requested", s == 200 and r.get("lateOffense") and prop.get("status") == "pending" and prop.get("by") == "customer"
       and r["request"]["status"] == "reschedule_requested", (s, r.get("lateOffense"), prop, r.get("request", {}).get("status")))
    s, lst = http("GET", "/ServiceRequests", None, ATOK)
    ok("A standing warned, 2 offenses (no fee for a reschedule)", lst["standing"] == {"status": "warned", "offenses90d": 2} and not reqrow(RA2).get("lateFee"), lst.get("standing"))
    s, mj = mget()
    mjob = next((j for j in mj.get("jobs", []) if j["jobId"] == JA2), {})
    ok("mechanic sees the pending rescheduleProposal on the job", (mjob.get("rescheduleProposal") or {}).get("proposalId") == prop.get("proposalId"), mjob.get("rescheduleProposal"))
    s, r = mjobs(action="accept-reschedule", jobId=JA2, proposalId="rp_wrong")
    ok("accept with a wrong proposalId -> 404 proposal_not_found", s == 404 and r.get("error") == "proposal_not_found", (s, r))
    s, r = mjobs(action="accept-reschedule", jobId=JA2, proposalId=prop["proposalId"])
    j2 = job(JA2)
    ok("mechanic accepts (availability re-checked) -> job moved into the new window", s == 200 and r.get("status") == "rescheduled" and j2["startAt"] != old_start
       and NEW_WS <= pt(j2["startAt"]) <= NEW_WE, (s, r, j2.get("startAt")))
    rr = reqrow(RA2)
    ok("reminders re-armed for the new start (plan keys carry it)", rr.get("reminderPlan") and all(p["key"].endswith(j2["startAt"]) for p in rr["reminderPlan"]) and rr.get("remindPk") == "r", rr.get("reminderPlan"))
    s, d = detail(ATOK, RA2)
    ok("customer: booked again, proposal accepted, window moved", d["request"]["status"] == "booked" and d["request"]["rescheduleProposal"]["status"] == "accepted"
       and d["request"]["windowStart"].startswith(iso(NEW_WS)[:16]), (d["request"]["status"], d["request"].get("rescheduleProposal")))
    s, r = mjobs(action="accept-reschedule", jobId=JA2, proposalId=prop["proposalId"])
    ok("accept again -> idempotent 200", s == 200 and r.get("idempotent"), (s, r))

    # ── 5. A: customer no-show (offense 3) -> BLOCKED; staff lift ─────────────
    RA3, JA3, info = book(ATOK, "a3", 2)
    ok("A booked a third job (~2 h)", JA3, info)
    for stt in ("en_route", "arrived"): s, r = mjobs(action="job-status", jobId=JA3, status=stt)
    s, r = mjobs(action="no-show", jobId=JA3)
    ok("no-show right after arrival -> 409 too_early_for_no_show + availableAt", s == 409 and r.get("error") == "too_early_for_no_show" and r.get("availableAt"), (s, r))
    tbl("CarsidoMechanicJob").update_item(Key={"jobId": JA3}, UpdateExpression="SET arrivedAt = :a", ExpressionAttributeValues={":a": iso(hours(-0.4))})
    s, r = mjobs(action="no-show", jobId=JA3)
    ok("no-show after arrival + 15 min -> job cancelled, late fee", s == 200 and r.get("status") == "cancelled" and (r.get("lateFee") or {})["amount"] == 42.5, (s, r))
    s, r = mjobs(action="no-show", jobId=JA3)
    ok("no-show repeated -> idempotent", s == 200 and r.get("idempotent"), (s, r))
    s, d = detail(ATOK, RA3)
    ok("customer: cancelled, lateFee reason no_show", d["request"]["status"] == "cancelled" and (d["request"].get("lateFee") or {})["reason"] == "no_show", d["request"].get("lateFee"))
    s, lst = http("GET", "/ServiceRequests", None, ATOK)
    ok("3rd offense -> A blocked", lst["standing"]["status"] == "blocked" and lst["standing"]["offenses90d"] == 3, lst.get("standing"))
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-pol-{TS}-blocked", draft=draft(hours(50), hours(54)))
    ok("blocked customer submit -> 403 customer_blocked", s == 403 and r.get("error") == "customer_blocked", (s, r))
    led = tbl("CarsidoServiceOffense").query(KeyConditionExpression=Key("subject").eq(f"customer#{A}"))["Items"]
    kinds = sorted(x["kind"] for x in led if x["entry"].startswith("evt#"))
    ok("ledger (append-only): late_cancel, late_reschedule, no_show, block", kinds == ["block", "late_cancel", "late_reschedule", "no_show"], kinds)
    s, lst = staff("GET", query={"type": "customer"})
    rowA = next((x for x in lst.get("offenders", []) if x["subjectId"] == A), {})
    ok("staff list: A blocked with name + email + events", s == 200 and rowA.get("status") == "blocked" and rowA.get("name") == "Avery Tester" and rowA.get("email") == AEMAIL
       and len(rowA.get("events", [])) == 4, (s, {k: rowA.get(k) for k in ("status", "name", "email")}))
    fee_ev = next((e for e in rowA.get("events", []) if e["kind"] == "late_cancel"), {})
    ok("staff list: the late_cancel event carries lateFee {amount, status}", (fee_ev.get("lateFee") or {}).get("amount") == 42.5 and fee_ev["lateFee"].get("status"), fee_ev)
    s, r = staff("POST", body={"action": "lift", "type": "customer", "subjectId": A})
    ok("staff lift without a note -> 400", s == 400, (s, r))
    s, r = staff("POST", body={"action": "lift", "type": "customer", "subjectId": A, "note": "e2e: reviewed, ok", "by": "staff:forged"})
    ok("staff lift with note -> ok, previous blocked, now ok", s == 200 and r.get("ok") and r["previous"]["status"] == "blocked" and r["standing"]["status"] == "ok", (s, r))
    lift = next((x for x in tbl("CarsidoServiceOffense").query(KeyConditionExpression=Key("subject").eq(f"customer#{A}"))["Items"] if x.get("kind") == "lift"), {})
    ok("lift audited in the ledger: by = staff email from the token (not the body), note kept", lift.get("by") == "staff:e2e-service-policy@e2e.carsido.com" and lift.get("note") == "e2e: reviewed, ok", lift)
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-pol-{TS}-afterlift", draft=draft(hours(60), hours(64)))
    created["requests"].add(r.get("requestId"))
    ok("after the lift A can submit again", s == 201, (s, r))
    if r.get("requestId"): svc(ATOK, action="cancel", requestId=r["requestId"])
    s, r = http("GET", "/service-offenders", None, None, raw_url=STAFF_API + "/service-offenders?type=customer")
    ok("staff gateway route requires a staff token (401)", s == 401, (s, r))

    # ── 6. B: reminders 24 h / 2 h with an injected clock, fired once, re-armed ─
    RB1, JB1, info = book(BTOK, "b1", 40)
    ok("B booked a job ~40 h out", JB1, info)
    S1 = pt(job(JB1)["startAt"])
    rr = reqrow(RB1)
    ok("booking armed the plan: 24 h, 2 h, location, no-show check (sparse ReminderIndex)", [p["kind"] for p in rr.get("reminderPlan", [])] == ["reminder", "reminder", "location", "noshow"]
       and rr.get("remindPk") == "r", rr.get("reminderPlan"))
    t24 = iso(S1 - dt.timedelta(hours=24) + dt.timedelta(seconds=60))
    r1 = invoke({"action": "sweep-reminders", "now": t24, "requestIds": [RB1]})
    acted = (r1.get("reminderResults") or [{}])[0].get("acted", [])
    sent = (acted[0] if acted else {}).get("sent", {})
    ok("injected now = start - 24 h: the 24 h reminder goes out (customer web push 201 + email)", len(acted) == 1 and acted[0]["key"].startswith("rem|1440|")
       and (sent.get("customerPush") or {}).get("sent", 0) >= 1 and (sent.get("customerEmail") or {}).get("sent"), r1)
    r2 = invoke({"action": "sweep-reminders", "now": t24, "requestIds": [RB1]})
    ok("same sweep again -> nothing sent (claimed once)", not (r2.get("reminderResults") or [{}])[0].get("acted") and sum(1 for k in reqrow(RB1)["remindersSent"] if k.startswith("rem|1440")) == 1, r2)
    t2 = iso(S1 - dt.timedelta(hours=2) + dt.timedelta(seconds=60))
    r3 = invoke({"action": "sweep-reminders", "now": t2, "requestIds": [RB1]})
    a3 = (r3.get("reminderResults") or [{}])[0].get("acted", [])
    ok("injected now = start - 2 h: the 2 h reminder goes out once", [x["key"].split("|")[1] for x in a3] == ["120"], r3)
    # reschedule (not late) -> new keys; the old times never fire again
    s, r = svc(BTOK, action="reschedule", requestId=RB1, windowStart=iso(hours(64)), windowEnd=iso(hours(68)), slotLabel="Later")
    pid = (r.get("request", {}).get("rescheduleProposal") or {}).get("proposalId")
    ok("B reschedule > 24 h ahead -> proposal, no offense", s == 200 and not r.get("lateOffense") and pid, (s, r.get("lateOffense")))
    s, r = mjobs(action="accept-reschedule", jobId=JB1, proposalId=pid)
    S1b = pt(job(JB1)["startAt"])
    ok("mechanic accepts -> moved", s == 200 and S1b != S1, (s, r))
    r4 = invoke({"action": "sweep-reminders", "now": t2, "requestIds": [RB1]})
    ok("old 2 h time after the move -> nothing", not (r4.get("reminderResults") or [{}])[0].get("acted"), r4)
    r5 = invoke({"action": "sweep-reminders", "now": iso(S1b - dt.timedelta(hours=24) + dt.timedelta(seconds=60)), "requestIds": [RB1]})
    a5 = (r5.get("reminderResults") or [{}])[0].get("acted", [])
    ok("re-armed: the new start's 24 h reminder goes out once", len(a5) == 1 and a5[0]["key"] == f"rem|1440|{job(JB1)['startAt']}", r5)
    # customer proposes again -> mechanic declines -> original kept, free cancel
    s, r = svc(BTOK, action="reschedule", requestId=RB1, windowStart=iso(hours(70)), windowEnd=iso(hours(74)))
    pid2 = r["request"]["rescheduleProposal"]["proposalId"]
    s, r = mjobs(action="decline-reschedule", jobId=JB1, proposalId=pid2, reason="Booked then")
    s, d = detail(BTOK, RB1)
    ok("mechanic declines -> proposal declined, slot unchanged, status booked", s == 200 and d["request"]["rescheduleProposal"]["status"] == "declined"
       and pt(job(JB1)["startAt"]) == S1b and d["request"]["status"] == "booked", (d["request"].get("rescheduleProposal"), d["request"]["status"]))
    s, r = svc(BTOK, action="cancel", requestId=RB1)
    r6 = invoke({"action": "sweep-reminders", "now": iso(S1b - dt.timedelta(hours=2) + dt.timedelta(seconds=60)), "requestIds": [RB1]})
    ok("cancelled -> disarmed, the next reminder never fires", r["request"]["status"] == "cancelled" and "remindPk" not in reqrow(RB1)
       and not (r6.get("reminderResults") or [{}])[0].get("acted"), (r6, reqrow(RB1).get("remindPk")))

    # ── 7. B: mechanic late proposal (mechanic offense 1) -> B declines -> late cancel is free
    RB2, JB2, info = book(BTOK, "b2", 6)
    ok("B booked a job ~6 h out", JB2, info)
    s, r = mjobs(action="propose-reschedule", jobId=JB2, windowStart=iso(hours(30)), windowEnd=iso(hours(34)))
    ok("propose-reschedule without a reason -> 400", s == 400, (s, r))
    s, r = mjobs(action="propose-reschedule", jobId=JB2, windowStart=iso(hours(30)), windowEnd=iso(hours(34)), reason="Parts delayed")
    ok("mechanic late proposal -> proposal + mechanic offense", s == 200 and r.get("lateOffense") and r["proposal"]["by"] == "mechanic" and r.get("standing") == "warned", (s, r))
    s, d = detail(BTOK, RB2)
    ok("customer sees reschedule_requested with the mechanic's proposal", d["request"]["status"] == "reschedule_requested" and d["request"]["rescheduleProposal"]["by"] == "mechanic", d["request"].get("rescheduleProposal"))
    s, r = svc(BTOK, action="decline-reschedule", requestId=RB2, proposalId=r["proposal"]["proposalId"])
    ok("B declines -> original slot stands, cancel now free (waived)", s == 200 and r["request"]["status"] == "booked" and r["request"]["cancellation"]["waived"], (s, r.get("request", {}).get("cancellation")))
    s, r = svc(BTOK, action="cancel", requestId=RB2)
    ok("late cancel after a declined mechanic proposal -> no preview, no fee, lateFeeWaived", s == 200 and not r.get("preview") and r.get("lateFee") is None and r.get("lateFeeWaived"), (s, r.get("lateFee"), r.get("lateFeeWaived")))

    # ── 8. B: live location only inside the window, only for B ────────────────
    RB3, JB3, info = book(BTOK, "b3", 3)
    ok("B booked a job ~3 h out", JB3, info)
    s, r = loc(BTOK, RB3)
    ok("3 h before: location null, availableAt = start - 20 min", s == 200 and r.get("location") is None and r.get("reason") == "too_early"
       and pt(r["availableAt"]) == pt(job(JB3)["startAt"]) - dt.timedelta(minutes=20), (s, r))
    s, r = mjobs(action="post-location", jobId=JB3, lat=37.77, lng=-122.41)
    ok("mechanic post-location before the window -> 409 not_in_window", s == 409 and r.get("error") == "not_in_window", (s, r))
    s, r = loc(ATOK, RB3)
    ok("another customer asking for B's location -> 404", s == 404, (s, r))
    s, r = mjobs(action="job-status", jobId=JB3, status="en_route")
    s, r = mjobs(action="post-location", jobId=JB3, lat=37.7801, lng=-122.4302, heading=90, speed=11.2)
    ok("On my way -> post-location 204", s == 204, (s, r))
    s, r = loc(BTOK, RB3)
    L = r.get("location") or {}
    ok("customer sees lat/lng/updatedAt + ETA while on the way", s == 200 and L.get("lat") == 37.7801 and L.get("etaMinutes") and L.get("updatedAt"), (s, r))
    s, r = mjobs(action="job-status", jobId=JB3, status="arrived")
    s, r = loc(BTOK, RB3)
    ok("after arrival: location null (reason arrived) and the position is deleted", r.get("location") is None and r.get("reason") == "arrived"
       and not tbl("CarsidoMechanicLocation").get_item(Key={"jobId": JB3}).get("Item"), r)
    RB3b, JB3b, info = book(BTOK, "b3b", 4)
    tbl("CarsidoMechanicJob").update_item(Key={"jobId": JB3b}, UpdateExpression="SET startAt = :s", ExpressionAttributeValues={":s": iso(hours(0.25))})
    s, r = mjobs(action="post-location", jobId=JB3b, lat=37.76, lng=-122.42)
    s2, r2 = loc(BTOK, RB3b)
    ok("inside start - 20 min (still booked) -> visible", s == 204 and (r2.get("location") or {}).get("lat") == 37.76, (s, r, r2))
    ttl = tbl("CarsidoMechanicLocation").get_item(Key={"jobId": JB3b})["Item"]["expiresAt"]
    ok("position row has a TTL ~120 min", 110 * 60 < int(ttl) - time.time() <= 121 * 60, ttl)

    # ── 9. mechanic offenses 2 (late cancel) + 3 (no-show via sweep) -> PAUSED; staff lift
    RB4, JB4, info = book(BTOK, "b4", 8)
    s, r = mjobs(action="cancel-job", jobId=JB4, reason="Sick")
    ok("mechanic late cancel -> offense (standing in the answer) + customer re-dispatched", s == 200 and r.get("standing", {}).get("offenses90d") == 2 and r.get("customerRedispatch"), (s, r))
    ok("the old profile.strikes list is no longer written", (profiles.get_item(Key={"mechanicUserId": ME})["Item"].get("strikes") or []) == (SNAPSHOT.get("strikes") or []))
    RB5, JB5, info = book(BTOK, "b5", 10)
    ok("B booked a job ~10 h out", JB5, info)
    S5 = pt(job(JB5)["startAt"])
    r7 = invoke({"action": "sweep-reminders", "now": iso(S5 + dt.timedelta(minutes=16)), "requestIds": [RB5]})
    j5 = job(JB5)
    ok("sweep at start + 16 min, mechanic never left -> job cancelled (mechanic_no_show)", j5.get("status") == "cancelled" and j5.get("cancelReason") == "mechanic_no_show", (r7, j5.get("status")))
    s, mj = mget()
    ok("3rd mechanic offense -> standing paused", mj.get("standing", {}).get("status") == "paused" and mj["standing"]["offenses90d"] == 3, mj.get("standing"))
    ok("profile.standing paused (the engine gives no offers)", profiles.get_item(Key={"mechanicUserId": ME})["Item"].get("standing") == "paused")
    s, r = mjobs(action="accept-offer", requestId="req_any")
    ok("paused mechanic accept-offer -> 403 mechanic_paused", s == 403 and r.get("error") == "mechanic_paused", (s, r))
    s, d = detail(BTOK, RB5)
    ok("customer re-dispatched after the no-show (no other mechanic -> no_mechanic)", d["request"]["status"] in ("no_mechanic", "matching", "booked"), d["request"]["status"])
    s, lst = staff("GET", query={"type": "mechanic"})
    rowM = next((x for x in lst.get("offenders", []) if x["subjectId"] == ME), {})
    ok("staff list: mechanic paused with 3 offenses + name/shopName fields", rowM.get("status") == "paused" and rowM.get("offenses90d") == 3 and "shopName" in rowM and "name" in rowM,
       {k: rowM.get(k) for k in ("status", "offenses90d", "name", "shopName")})
    s, r = staff("POST", body={"action": "lift", "type": "mechanic", "subjectId": ME, "note": "e2e: reviewed"})
    ok("staff lift mechanic -> ok; profile standing active", s == 200 and r["standing"]["status"] == "ok" and profiles.get_item(Key={"mechanicUserId": ME})["Item"].get("standing") == "active", (s, r))

    # ── 10. diagnostics: needsDiagnosis, credit, findings -> car history ──────
    s, r = svc(BTOK, action="submit", idempotencyKey=f"e2e-pol-{TS}-diag", draft=draft(hours(26), hours(34), mode="guided", serviceTypes=["diagnostics"],
               symptom="Rough idle, check engine light", safetyFlags=["warning_light"], codes=["P0301"]))
    RD = r.get("requestId"); created["requests"].add(RD)
    ok("symptom request -> quote, awaiting_quote", s == 201 and r.get("status") == "awaiting_quote", (s, r))
    SLOT = (iso(hours(27)), iso(hours(28)))
    lines = [{"label": "Diagnosis", "kind": "labor", "amount": 89}, {"label": "Trip fee", "kind": "trip", "amount": 25}]
    s, r = mjobs(action="send-quote", requestId=RD, lines=lines, diagnosticOnly=True, slotStart=SLOT[0], slotEnd=SLOT[1], diagnosticFeeCredit=500)
    ok("diagnosticFeeCredit above the quote total -> 400 invalid_credit", s == 400 and r.get("error") == "invalid_credit", (s, r))
    s, r = mjobs(action="send-quote", requestId=RD, lines=lines, diagnosticOnly=True, slotStart=SLOT[0], slotEnd=SLOT[1], diagnosticFeeCredit=89)
    ok("send-quote with diagnosticFeeCredit 89", s == 200 and r["myQuote"].get("diagnosticFeeCredit") == 89, (s, r))
    s, lst = http("GET", "/ServiceRequests", None, BTOK)
    row = next((x for x in lst.get("requests", []) if x["requestId"] == RD), {})
    ok("list: symptom + needsDiagnosis + safetyFlags + quoteCount + expiresAt", row.get("symptom", "").startswith("Rough idle") and row.get("needsDiagnosis") is True
       and row.get("safetyFlags") == ["warning_light"] and row.get("quoteCount") == 1 and row.get("expiresAt"), row)
    s, d = detail(BTOK, RD)
    ok("quote shows diagnosticFeeCredit to the customer", d["request"]["quote"]["diagnosticFeeCredit"] == 89, d["request"].get("quote"))
    s, r = svc(BTOK, action="accept-quote", requestId=RD, quoteVersion=1)
    JD = reqrow(RD).get("jobId"); created["jobs"].add(JD)
    ok("accept -> booked", s == 200 and r["request"]["status"] == "booked", (s, r.get("error"), r.get("request", {}).get("status")))
    s, r = mjobs(action="record-findings", jobId=JD, notes="x", codes=[])
    ok("record-findings before arrival -> 409 job_not_in_progress", s == 409, (s, r))
    for stt in ("en_route", "arrived"): mjobs(action="job-status", jobId=JD, status=stt)
    s, u = mjobs(action="findings-upload-url", jobId=JD, contentType="image/jpeg")
    ok("findings-upload-url -> presigned PUT under findings/<me>/<job>/", s == 200 and u["fileKey"].startswith(f"findings/{ME}/{JD}/"), (s, u))
    put_req = urllib.request.Request(u["uploadUrl"], method="PUT", data=b"\xff\xd8\xff\xe0e2e-photo\xff\xd9", headers={"Content-Type": "image/jpeg"})
    with urllib.request.urlopen(put_req) as pr: put_ok = pr.status == 200
    created["s3"].append(u["fileKey"])
    s, r = mjobs(action="record-findings", jobId=JD, notes="Misfire on cylinder 1; worn plug and coil.", codes=["P0301", "p0300"], photoKeys=["findings/other/x.jpg"])
    ok("photoKeys from another job/prefix -> 400", s == 400, (s, r))
    s, r = mjobs(action="record-findings", jobId=JD, notes="Misfire on cylinder 1; worn plug and coil.", codes=["P0301", "p0300"], photoKeys=[u["fileKey"]])
    ok("record-findings -> saved + Diagnosis record", put_ok and s == 200 and r["findings"]["codes"] == ["P0301", "P0300"] and (r.get("record") or {}).get("kind") == "diagnosis", (s, r))
    s, r = mjobs(action="record-findings", jobId=JD, notes="Misfire on cylinder 1; plug and coil need replacing.", codes=["P0301"], photoKeys=[u["fileKey"]])
    recs = [x for x in tbl("ZoooomServiceRecord").query(IndexName="vehicleId-index", KeyConditionExpression=Key("vehicleId").eq(VIN))["Items"] if x.get("serviceType") == "Diagnosis"]
    veh = tbl("ZoooomVehicle").get_item(Key={"vin": VIN, "userId": B})["Item"]
    ok("repeat -> still ONE Diagnosis record (latest notes), linked once on the garage car", len(recs) == 1 and "need replacing" in recs[0]["serviceDetails"][0]
       and veh["serviceRecords"].count(recs[0]["serviceId"]) == 1, (len(recs), veh.get("serviceRecords")))
    s, d = detail(BTOK, RD)
    f = d["request"].get("findings") or {}
    photo_ok = False
    if f.get("photos"):
        with urllib.request.urlopen(f["photos"][0]) as g: photo_ok = g.status == 200
    ok("customer sees findings: notes, codes, a working 1 h photo link", f.get("codes") == ["P0301"] and photo_ok and "findings_recorded" in [t["kind"] for t in d["request"]["timeline"]], f)
    s, r = mjobs(action="request-change", jobId=JD, lines=[{"label": "Spark plug + coil, cyl 1", "kind": "parts", "amount": 200}], note="Repair")
    s, r = svc(BTOK, action="approve-change", requestId=RD, changeVersion=1, approve=True)
    p = r.get("request", {}).get("pricing") or {}
    credit = [l for l in p.get("lines", []) if l.get("kind") == "credit"]
    ok("repair approved same visit -> ONE credit line -89, total 114 + 200 - 89 = 225", s == 200 and len(credit) == 1 and credit[0]["amount"] == -89 and p.get("total") == 225, (s, p))

    # ── 11. web push: what actually reached Mozilla's push service ────────────
    time.sleep(3)
    got = asyncio.run(ap_collect(UAID, [CHANS[0][0]], wait=12))
    msgs = []
    for m in got:
        try:
            msgs.append(node(f"import('{WEBPUSH}').then(w=>console.log(w.decryptPayload(Buffer.from('{m['data']}','base64url'), Buffer.from('{UA['priv']}','base64url'), Buffer.from('{UA['auth']}','base64url'))))"))
        except Exception as e:
            msgs.append({"decryptError": str(e)[:100]})
    types = {x.get("data", {}).get("type") for x in msgs}
    ok("REAL delivery: Mozilla push service handed back VAPID-signed aes128gcm messages that decrypt", len(msgs) >= 3 and not any("decryptError" in x for x in msgs), [x.get("title") for x in msgs][:20])
    ok("delivered kinds include booked, reminder, on_the_way, reschedule_proposed, findings, quote_ready", {"booked", "reminder", "on_the_way", "reschedule_proposed", "findings", "quote_ready"} <= types, sorted(t for t in types if t))
    ok("lock-screen text never has the address or a price", all(ADDRESS not in f"{x.get('title')} {x.get('body')}" and "$" not in f"{x.get('title')} {x.get('body')}" for x in msgs))
    subs = tbl("CarsidoWebPushSubscription").query(KeyConditionExpression=Key("customerUserId").eq(B))["Items"]
    ok("the unregistered endpoint (404/410) was pruned; the live one stays", len(subs) == 1 and subs[0]["endpoint"] == CHANS[0][1], [x["endpoint"][-12:] for x in subs])
    s, r = http("POST", "/ServicePush", {"action": "unsubscribe", "endpoint": CHANS[0][1]}, BTOK)
    ok("unsubscribe -> removed", s == 200 and not tbl("CarsidoWebPushSubscription").query(KeyConditionExpression=Key("customerUserId").eq(B))["Items"], (s, r))

    # ── 12. emails landed (SES -> test inbox) ─────────────────────────────────
    time.sleep(6)
    subjects = {AEMAIL: [], BEMAIL: []}
    try:
        objs = s3.list_objects_v2(Bucket="carsido-e2e-inbox", Prefix="mail/").get("Contents", [])
        for o in sorted(objs, key=lambda x: x["LastModified"])[-120:]:
            if o["LastModified"].timestamp() < TS - 60: continue
            raw = s3.get_object(Bucket="carsido-e2e-inbox", Key=o["Key"])["Body"].read().decode("utf-8", "replace")
            for em in subjects:
                if em in raw: subjects[em] += [ln[9:].strip() for ln in raw.splitlines() if ln.startswith("Subject: ")]
    except Exception as e:
        subjects["err"] = str(e)
    ok("emails: A got heads-up warnings + 'Booking is paused'; B got reminders", any("heads-up" in x.lower() for x in subjects[AEMAIL]) and any("paused" in x for x in subjects[AEMAIL])
       and any("Reminder" in x for x in subjects[BEMAIL]), subjects)

finally:
    errs = []
    def safe(f, *a, **k):
        try: f(*a, **k)
        except Exception as e: errs.append(str(e)[:200])
    custs = [x for x in [globals().get("A"), globals().get("B")] if x]
    if FIXTURE:
        for c in custs: safe(invoke, {"action": "payments-dev-fixture", "customerUserId": c, "remove": True})
    reqT, jobT = tbl("CarsidoMechanicRequest"), tbl("CarsidoMechanicJob")
    for c in custs:
        for it in reqT.query(IndexName="CustomerIndex", KeyConditionExpression=Key("customerUserId").eq(c))["Items"]:
            created["requests"].add(it["requestId"])
            if it.get("jobId"): created["jobs"].add(it["jobId"])
    for jid in [x for x in list(created["jobs"]) if x]:
        it = jobT.get_item(Key={"jobId": jid}).get("Item")
        if it and it.get("requestId"): created["requests"].add(it["requestId"])
    for c in custs:  # re-dispatch can create jobs for these requests
        for it in reqT.query(IndexName="CustomerIndex", KeyConditionExpression=Key("customerUserId").eq(c))["Items"]:
            if it.get("jobId"): created["jobs"].add(it["jobId"])
    for rid in [x for x in created["requests"] if x]:
        safe(tbl("CarsidoMechanicQuoteInvite").delete_item, Key={"mechanicUserId": ME, "requestId": rid})
        safe(reqT.delete_item, Key={"requestId": rid})
    for jid in [x for x in created["jobs"] if x]:
        safe(jobT.delete_item, Key={"jobId": jid}); safe(tbl("CarsidoMechanicRating").delete_item, Key={"jobId": jid})
        safe(tbl("CarsidoMechanicLocation").delete_item, Key={"jobId": jid})
    offT = tbl("CarsidoServiceOffense")
    for subj in [f"customer#{c}" for c in custs] + [f"mechanic#{ME}"]:
        for it in offT.query(KeyConditionExpression=Key("subject").eq(subj))["Items"]:
            if subj.startswith("customer#") or it["entry"] == "standing" or it.get("at", "") >= RUN_START:
                safe(offT.delete_item, Key={"subject": subj, "entry": it["entry"]})
    for c in custs:
        safe(tbl("CarsidoMechanicCustomer").delete_item, Key={"customerUserId": c})
        for it in tbl("CarsidoWebPushSubscription").query(KeyConditionExpression=Key("customerUserId").eq(c))["Items"]:
            safe(tbl("CarsidoWebPushSubscription").delete_item, Key={"customerUserId": c, "subId": it["subId"]})
        for it in tbl("CarsidoServiceVoucher").query(KeyConditionExpression=Key("customerUserId").eq(c))["Items"]:
            safe(tbl("CarsidoServiceVoucher").delete_item, Key={"customerUserId": c, "entry": it["entry"]})
    for it in tbl("ZoooomServiceRecord").query(IndexName="vehicleId-index", KeyConditionExpression=Key("vehicleId").eq(VIN))["Items"]:
        safe(tbl("ZoooomServiceRecord").delete_item, Key={"serviceId": it["serviceId"], "vehicleId": it["vehicleId"]})
    bucket = f"carsido-mechanic-credentials-{ENV}-754623618539"
    for k in created["s3"]:
        try:
            for v in s3.list_object_versions(Bucket=bucket, Prefix=k).get("Versions", []):
                s3.delete_object(Bucket=bucket, Key=v["Key"], VersionId=v["VersionId"])
            for m in s3.list_object_versions(Bucket=bucket, Prefix=k).get("DeleteMarkers", []):
                s3.delete_object(Bucket=bucket, Key=m["Key"], VersionId=m["VersionId"])
        except Exception as e: errs.append(str(e)[:200])
    for vin, uid in created["vehicles"]: safe(tbl("ZoooomVehicle").delete_item, Key={"vin": vin, "userId": uid})
    for uid, em in created["userRows"]: safe(tbl("ZoooomUser").delete_item, Key={"IdUser": uid, "email": em})
    for u in created["users"]: safe(cog.admin_delete_user, UserPoolId=CUST_POOL, Username=u)
    if FIXTURE: safe(invoke, {"action": "payments-dev-fixture", "mechanicUserId": ME, "remove": True})
    safe(profiles.put_item, Item=SNAPSHOT)
    cur = invoke({"action": "config-get", "key": "serviceCoverage"})
    if not all_off(cur["value"]):
        offv = json.loads(json.dumps(cur["value"])); offv["consumerEnabled"] = False
        for r in offv["regions"]: r["enabled"] = False
        safe(invoke, {"action": "coverage-put", "value": offv, "expectVersion": cur["version"], "changedBy": "e2e:service-policy", "note": "e2e: restore (all OFF)"})
    restored = invoke({"action": "config-get", "key": "serviceCoverage"})["value"]
    left = [rid for rid in created["requests"] if rid and reqT.get_item(Key={"requestId": rid}).get("Item")]
    offleft = [s for s in [f"customer#{c}" for c in custs] if offT.query(KeyConditionExpression=Key("subject").eq(s))["Items"]]
    ok("cleanup: requests, jobs, offenses, push subs, positions, records, photos, users deleted; mechanic profile restored", not errs and not left and not offleft
       and profiles.get_item(Key={"mechanicUserId": ME})["Item"] == SNAPSHOT, (errs, left, offleft))
    ok("coverage restored: master switch OFF, every region OFF", all_off(restored), restored.get("consumerEnabled"))

passed = sum(1 for _, p in results if p)
print(f"\n{passed}/{len(results)} passed")
sys.exit(0 if passed == len(results) else 1)
