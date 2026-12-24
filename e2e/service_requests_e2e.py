"""E2E for customer service requests (hybrid pricing) + the $25 voucher on DEV ONLY.

Gateway h7g4lqgvof/dev -> CarsidoMechanicEngine:Dev. Customers: two throwaway users in the
customer dev pool (us-west-2_YbCcOFoOH, @e2e.carsido.com so emails land in the test inbox).
Mechanic: the dev test mechanic (authz-mech, shop master-authz-test); its profile is
snapshotted first and restored byte-for-byte at the end. Coverage: ca-bay-area is switched
ON for the run and the previous value (all OFF) is restored and checked at the end.
Every row the run creates is deleted. Needs boto3 + the default AWS profile.

  python3 e2e/service_requests_e2e.py
"""
import base64, datetime as dt, json, sys, time, urllib.error, urllib.request, uuid
from decimal import Decimal
from zoneinfo import ZoneInfo
import boto3
from boto3.dynamodb.conditions import Key

REGION = "us-west-2"; ENV = "dev"
BASE = "https://h7g4lqgvof.execute-api.us-west-2.amazonaws.com/dev"
CORE = "https://4mtzppkye5.execute-api.us-west-2.amazonaws.com/dev"
CUST_POOL = "us-west-2_YbCcOFoOH"; CUST_CLIENT = "27obdesaqia89r76l4ui9ae912"
MECH_CLIENT = "6g5tk0ac7jn2b6pm2dknp134ol"; MECH_USER = "authz-mech-1794984312@e2e.carsido.com"; MECH_PW = "Test1234!"; SHOP = "master-authz-test"
ZIP = "94107"; ADDRESS = "500 E2E Test Street Apt 9"
LA = ZoneInfo("America/Los_Angeles")

ddb = boto3.resource("dynamodb", region_name=REGION)
cog = boto3.client("cognito-idp", region_name=REGION)
lam = boto3.client("lambda", region_name=REGION)
s3 = boto3.client("s3", region_name=REGION)
tbl = lambda n: ddb.Table(f"{n}_{ENV}")
results = []

def ok(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {str(detail)[:500]}"))

def invoke(payload):
    r = lam.invoke(FunctionName="CarsidoMechanicEngine:Dev", Payload=json.dumps(payload).encode())
    return json.loads(r["Payload"].read())

def http(method, path, body=None, tok=None):
    req = urllib.request.Request(BASE + path if path.startswith("/") else path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", **({"Authorization": tok} if tok else {})})
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        raw = e.read() or b"{}"
        try: return e.code, json.loads(raw)
        except Exception: return e.code, {"raw": raw.decode()[:200]}

def at_local(days, hhmm):
    d = (dt.datetime.now(LA) + dt.timedelta(days=days)).date()
    h, m = map(int, hhmm.split(":"))
    return dt.datetime(d.year, d.month, d.day, h, m, tzinfo=LA).astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")

def sub_of(tok): return json.loads(base64.urlsafe_b64decode(tok.split(".")[1] + "=="))["sub"]

TS = int(time.time())
created = {"users": [], "requests": set(), "jobs": set(), "records": set(), "vehicles": [], "userRows": []}
VIN = ("1E2ESVC" + uuid.uuid4().hex.upper())[:17]

def make_customer(tag, first):
    email = f"e2e-svc-{tag}-{TS}@e2e.carsido.com"; pw = "Svc-e2e-" + uuid.uuid4().hex[:8] + "A1!"
    cog.admin_create_user(UserPoolId=CUST_POOL, Username=email, MessageAction="SUPPRESS",
                          UserAttributes=[{"Name": "email", "Value": email}, {"Name": "email_verified", "Value": "true"},
                                          {"Name": "given_name", "Value": first}, {"Name": "family_name", "Value": "Tester"}])
    created["users"].append(email)
    cog.admin_set_user_password(UserPoolId=CUST_POOL, Username=email, Password=pw, Permanent=True)
    r = cog.initiate_auth(ClientId=CUST_CLIENT, AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": email, "PASSWORD": pw})
    return email, r["AuthenticationResult"]["IdToken"]

def svc(tok, **body): return http("POST", "/ServiceRequests", body, tok)
def detail(tok, rid): return http("GET", f"/ServiceRequests?requestId={rid}", None, tok)
def mjobs(**body): return http("POST", "/MechanicJobs", {"masterMechanicId": SHOP, **body}, MTOK)
def mget(): return http("GET", f"/MechanicJobs?masterMechanicId={SHOP}&from={at_local(-1, '00:00')}&to={at_local(10, '00:00')}", None, MTOK)

def draft(**over):
    d = {"vehicle": {"garageVehicleId": VIN, "year": 2019, "make": "Honda", "model": "Civic", "mileage": 42000},
         "mode": "expert", "serviceTypes": ["oil_change"], "when": ["weekday_morning"], "parts": "mechanic", "safetyFlags": [],
         "zip": ZIP, "address": ADDRESS, "addressNotes": "Gate code 1234", "windowStart": at_local(2, "10:00"),
         "windowEnd": at_local(2, "14:00"), "slotLabel": "Morning", "consentVersion": "svc-terms-v1", "useVoucher": True, "source": "e2e"}
    d.update(over); return d

# ── setup ───────────────────────────────────────────────────────────────────
mtok = cog.initiate_auth(ClientId=MECH_CLIENT, AuthFlow="USER_AUTH", AuthParameters={"USERNAME": MECH_USER, "PREFERRED_CHALLENGE": "PASSWORD", "PASSWORD": MECH_PW})
MTOK = mtok["AuthenticationResult"]["IdToken"]; ME = sub_of(MTOK)
profiles = tbl("CarsidoMechanicProfile")
def all_off(v): return not v["consumerEnabled"] and not any(r["enabled"] for r in v["regions"])
# Other suites share this mechanic and the coverage switch: wait until none is mid-run.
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
    tbl("ZoooomVehicle").put_item(Item={"vin": VIN, "userId": A, "make": "Honda", "model": "Civic", "year": "2019", "mileage": 41000, "serviceRecords": []}); created["vehicles"].append((VIN, A))

    # Test mechanic: confirm mode (so the instant path shows offer -> accept), open all day, eligible.
    caps = dict(SNAPSHOT.get("capabilities") or {})
    for c, st in (("basic_maintenance", "claimed"), ("brakes", "verified"), ("diagnostics", "verified"), ("electrical", "verified")):
        caps[c] = {"status": st, "since": "2026-12-24T00:00:00Z", "by": "staff:e2e"}
    allday = {d: [["00:00", "23:30"]] for d in ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]}
    profiles.update_item(Key={"mechanicUserId": ME},
        UpdateExpression="SET bookingMode = :c, takingJobs = :t, standing = :a, eligibleClasses = :e, capabilities = :caps, weeklyHours = :w, dailyJobLimit = :d, homeBase = :h, serviceRadiusMiles = :r, #tz = :tz, locationSharing = :ls REMOVE lastLocation",
        ExpressionAttributeNames={"#tz": "timeZone"},
        ExpressionAttributeValues={":c": "confirm", ":t": True, ":a": "active", ":e": ["tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery", "repair", "ac"],
                                   ":caps": caps, ":w": allday, ":d": 20, ":h": {"lat": Decimal("37.7749"), "lng": Decimal("-122.4194")},
                                   ":r": 20, ":tz": "America/Los_Angeles",
                                   ":ls": {"enabled": True, "consentVersion": "e2e-location-v1", "at": "2026-12-24T00:00:00Z"}})  # Round 3: required to take jobs

    # Backend A's payment gates (card to book, Connect to accept): test card + fixture Connect account.
    fx = invoke({"action": "payments-dev-fixture", "mechanicUserId": ME, "customerUserId": A, "card": "visa"})
    if not fx.get("error"):
        FIXTURE = True
        invoke({"action": "payments-dev-fixture", "customerUserId": B, "card": "visa"})
    print("payments fixture:", "used" if FIXTURE else f"not available ({fx.get('error')})")

    # Coverage ON for the Bay Area for this run only.
    on = json.loads(json.dumps(COV_VALUE0)); on["consumerEnabled"] = True
    for r in on["regions"]:
        if r["id"] == "ca-bay-area": r["enabled"] = True
    put = invoke({"action": "coverage-put", "value": on, "expectVersion": COV_VER0, "changedBy": "e2e:service-requests", "note": "e2e: Bay Area on for the run"})
    ok("coverage: Bay Area switched on for the run", put.get("version"), put)
    time.sleep(31)  # the engine caches config for 30 s

    # ── 1. voucher ─────────────────────────────────────────────────────────────
    s, v = http("GET", "/ServiceVoucher", None, ATOK)
    ok("voucher GET: enabled on dev, none claimed yet, $25 / $50 min", s == 200 and v["enabled"] and v["status"] == "none" and v["amount"] == 25 and v["minSpend"] == 50, v)
    s, v = http("POST", "/ServiceVoucher", {"action": "claim", "source": "e2e"}, ATOK)
    exp_days = (dt.datetime.fromisoformat(v.get("expiresAt", "2000-01-01T00:00:00+00:00").replace("Z", "+00:00")) - dt.datetime.now(dt.timezone.utc)).days
    ok("voucher claim -> available, expires in ~180 days", s == 200 and v["status"] == "available" and 178 <= exp_days <= 180, v)
    s, v2 = http("POST", "/ServiceVoucher", {"action": "claim"}, ATOK)
    ok("second claim is idempotent (one per customer ever)", s == 200 and v2["claimedAt"] == v["claimedAt"], v2)
    s, r = http("GET", "/ServiceVoucher", None, None)
    ok("voucher needs a customer token (401)", s == 401, (s, r))
    s, r = http("GET", "/ServiceVoucher", None, MTOK)
    ok("a mechanic-pool token is refused on customer routes", s in (401, 403), (s, r))

    # ── 2. price preview ───────────────────────────────────────────────────────
    s, p = svc(ATOK, action="price-preview", serviceTypes=["oil_change"], zip=ZIP)
    ok("preview oil change SF: instant, $60 labor + $25 trip, voucher applies -> $60", s == 200 and p["mode"] == "instant" and p["subtotal"] == 85 and p["total"] == 60 and p["voucher"]["applies"], p)
    s, p = svc(ATOK, action="price-preview", serviceTypes=["diagnostics"], zip=ZIP)
    ok("preview diagnostics -> quote", s == 200 and p["mode"] == "quote", p)
    s, p = http("POST", "/ServicePricePreview", {"serviceTypes": ["tow"], "zip": ZIP})
    ok("tow is never offered to customers (400)", s == 400, (s, p))

    # ── 3. instant request -> mechanic accept -> in progress -> completed ──────
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-{TS}-inst-a", draft=draft(zip="89101", address="1 Fremont St"))
    ok("submit outside coverage -> 409 no_coverage", s == 409 and r.get("error") == "no_coverage", (s, r))
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-{TS}-inst-a", draft=draft())
    RID1 = r.get("requestId"); created["requests"].add(RID1)
    ok("instant submit -> matching (offered to the confirm-mode mechanic), server price $60 after voucher", s == 201 and r["mode"] == "instant" and r["status"] == "matching" and r["pricing"]["total"] == 60, (s, r))
    s, r2 = svc(ATOK, action="submit", idempotencyKey=f"e2e-{TS}-inst-a", draft=draft())
    ok("same idempotencyKey -> same request, no second row", s == 200 and r2["requestId"] == RID1 and r2.get("idempotent"), r2)
    s, mj = mget()
    offer = next((o for o in mj.get("offers", []) if o["requestId"] == RID1), None)
    ok("mechanic sees the offer with ZIP + city", offer and offer["zip"] == ZIP and offer.get("city"), offer)
    blob = json.dumps(mj)
    ok("no address / name / customer id in the mechanic's view before booking", offer and ADDRESS not in blob and "Gate code" not in blob and "Avery" not in blob and A not in blob and "location" not in offer and "addressLabel" not in offer, offer)
    s, r = mjobs(action="accept-offer", requestId=RID1)
    JOB1 = (r.get("job") or {}).get("jobId"); created["jobs"].add(JOB1)
    ok("mechanic accepts -> booked", s == 200 and r.get("status") == "booked", (s, r))
    s, d = detail(ATOK, RID1)
    rq = d.get("request", {})
    ok("customer sees booked + mechanic first name + appointment, voucher reserved", rq.get("status") == "booked" and rq.get("mechanic", {}).get("firstName") and rq.get("appointment") and rq.get("voucher", {}).get("status") == "reserved", rq)
    s, mj = mget()
    job = next((j for j in mj.get("jobs", []) if j["jobId"] == JOB1), {})
    ok("booked job shows the exact address + customer first name + vehicle to the assigned mechanic", job.get("address") == ADDRESS and job.get("customerFirstName") == "Avery" and job.get("vehicle", {}).get("make") == "Honda" and "customerUserId" not in job, job)
    ok("mechanic's price is the full amount (voucher is Carsido-funded)", job.get("pricing", {}).get("subtotal") == 85 and all(l["kind"] != "voucher" for l in job["pricing"]["lines"]), job.get("pricing"))
    for st in ("en_route", "arrived", "in_progress"):
        s, r = mjobs(action="job-status", jobId=JOB1, status=st)
    ok("job -> in_progress", s == 200, r)
    s, d = detail(ATOK, RID1); ok("customer status in_progress", d["request"]["status"] == "in_progress", d["request"]["status"])
    s, r = mjobs(action="request-change", jobId=JOB1, lines=[{"label": "Wiper blades", "kind": "parts", "amount": 30}], note="Wipers torn")
    ok("mechanic request-change -> pending v1", s == 200 and r["pendingChange"]["status"] == "pending" and r["pendingChange"]["version"] == 1, r)
    s, r = mjobs(action="request-change", jobId=JOB1, lines=[{"label": "More", "kind": "parts", "amount": 5}], note="x")
    ok("a second change while one is pending -> change_pending", s == 409 and r.get("error") == "change_pending", (s, r))
    s, d = detail(ATOK, RID1); ok("customer sees change_requested", d["request"]["status"] == "change_requested" and d["request"]["pendingChange"]["total"] == 30, d["request"].get("pendingChange"))
    s, r = svc(ATOK, action="approve-change", requestId=RID1, changeVersion=1, approve=True)
    ok("customer approves -> total $60 + $30 = $90 (voucher kept)", s == 200 and r["request"]["pricing"]["total"] == 90 and r["request"]["status"] == "in_progress", (s, r.get("request", {}).get("pricing")))
    s, r = svc(ATOK, action="approve-change", requestId=RID1, changeVersion=1, approve=True)
    ok("approve again -> idempotent 200", s == 200 and r.get("idempotent"), (s, r))
    s, r = mjobs(action="job-status", jobId=JOB1, status="completed")
    ok("job completed", s == 200 and r.get("status") == "completed", (s, r))
    time.sleep(2)
    s, d = detail(ATOK, RID1); rq = d["request"]
    recs = tbl("ZoooomServiceRecord").query(IndexName="vehicleId-index", KeyConditionExpression=Key("vehicleId").eq(VIN))["Items"]
    for x in recs: created["records"].add((x["serviceId"], x["vehicleId"]))
    ok("completed: EXACTLY one service record for the car, linked on the request", rq["status"] == "completed" and len(recs) == 1 and rq.get("record", {}).get("serviceRecordId") == recs[0]["serviceId"], (rq.get("status"), rq.get("record"), len(recs)))
    ok("record shape matches existing rows (vehicleId=VIN, date, mileage, serviceDetails, serviceType, mechanicId)", recs and all(k in recs[0] for k in ("serviceId", "vehicleId", "date", "mileage", "serviceDetails", "serviceType", "mechanicId")) and recs[0]["mechanicId"] == SHOP and "Wiper blades" in recs[0]["serviceDetails"], recs[:1])
    ok("voucher redeemed on completion", rq.get("voucher", {}).get("status") == "redeemed" and http("GET", "/ServiceVoucher", None, ATOK)[1]["status"] == "redeemed", rq.get("voucher"))
    s, r = mjobs(action="job-status", jobId=JOB1, status="completed")
    recs2 = tbl("ZoooomServiceRecord").query(IndexName="vehicleId-index", KeyConditionExpression=Key("vehicleId").eq(VIN))["Items"]
    veh = tbl("ZoooomVehicle").get_item(Key={"vin": VIN, "userId": A})["Item"]
    ok("repeated completion -> 200 idempotent, still ONE record, linked once on the garage car", s == 200 and r.get("idempotent") and len(recs2) == 1 and veh["serviceRecords"].count(recs2[0]["serviceId"]) == 1, (s, r, len(recs2), veh.get("serviceRecords")))
    ledger = tbl("CarsidoServiceVoucher").query(KeyConditionExpression=Key("customerUserId").eq(A))["Items"]
    ok("voucher ledger: claimed, reserved, redeemed (once each)", sorted(x.get("kind") for x in ledger if x["entry"] != "voucher") == ["claimed", "redeemed", "reserved"], [x.get("kind") for x in ledger])

    # ── 4. another customer can't read or act on it ────────────────────────────
    s, r = detail(BTOK, RID1)
    ok("customer B reading A's request -> 404", s == 404, (s, r))
    s, r = svc(BTOK, action="cancel", requestId=RID1)
    ok("customer B cancelling A's request -> 404", s == 404, (s, r))
    s, lst = http("GET", "/ServiceRequests", None, BTOK)
    ok("B's list does not include A's request", s == 200 and all(x["requestId"] != RID1 for x in lst["requests"]), lst)
    s, lst = http("GET", "/ServiceRequests", None, ATOK)
    ok("A's list has it, newest first", s == 200 and lst["requests"] and lst["requests"][0]["requestId"] == RID1, lst)

    # ── 5. quote request -> send-quote -> re-quote -> accept -> booked ─────────
    qd = draft(mode="guided", serviceTypes=["diagnostics"], symptom="Check engine light on, rough idle", codes=["P0301"],
               windowStart=at_local(3, "09:00"), windowEnd=at_local(3, "17:00"), useVoucher=True)
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-{TS}-quote-a", draft=qd)
    RID2 = r.get("requestId"); created["requests"].add(RID2)
    ok("guided symptom request -> quote mode, awaiting_quote", s == 201 and r["mode"] == "quote" and r["status"] == "awaiting_quote", (s, r))
    s, mj = mget()
    qr = next((x for x in mj.get("quoteRequests", []) if x["requestId"] == RID2), None)
    ok("mechanic sees the quote request: ZIP + city + intake, status open", qr and qr["zip"] == ZIP and qr["city"] and qr["status"] == "open" and qr["intake"]["codes"] == ["P0301"], qr)
    ok("quote request carries no address / name / customer id", qr and ADDRESS not in json.dumps(mj.get("quoteRequests")) and "Avery" not in json.dumps(mj.get("quoteRequests")) and A not in json.dumps(mj.get("quoteRequests")), qr)
    s, r = mjobs(action="send-quote", requestId=RID2, lines=[{"label": "Diagnosis", "kind": "labor", "amount": 89}], diagnosticOnly=True,
                 slotStart=at_local(3, "18:00"), slotEnd=at_local(3, "19:00"))
    ok("quote slot outside the customer's window -> slot_outside_window", s == 409 and r.get("error") == "slot_outside_window", (s, r))
    SLOT = (at_local(3, "10:00"), at_local(3, "11:00"))
    s, r = mjobs(action="send-quote", requestId=RID2, lines=[{"label": "Diagnosis", "kind": "labor", "amount": 89}, {"label": "Trip fee", "kind": "trip", "amount": 25}],
                 diagnosticOnly=True, slotStart=SLOT[0], slotEnd=SLOT[1], note="Scan + road test", idempotencyKey=f"e2e-{TS}-q1")
    ok("send-quote -> v1, total computed by the server ($114)", s == 200 and r["myQuote"]["version"] == 1 and r["myQuote"]["total"] == 114, (s, r))
    s, r = mjobs(action="send-quote", requestId=RID2, lines=[{"label": "Diagnosis", "kind": "labor", "amount": 89}, {"label": "Trip fee", "kind": "trip", "amount": 25}],
                 diagnosticOnly=True, slotStart=SLOT[0], slotEnd=SLOT[1], idempotencyKey=f"e2e-{TS}-q1")
    ok("same send-quote retried (same idempotencyKey) -> no new version", s == 200 and r.get("idempotent"), (s, r))
    s, d = detail(ATOK, RID2); q = d["request"].get("quote") or {}
    ok("customer: quote_ready with quote v1 + mechanic first name", d["request"]["status"] == "quote_ready" and q.get("version") == 1 and q.get("mechanic", {}).get("firstName"), d["request"].get("status"))
    s, r = mjobs(action="send-quote", requestId=RID2, lines=[{"label": "Diagnosis (re-quote)", "kind": "labor", "amount": 74}, {"label": "Trip fee", "kind": "trip", "amount": 25}],
                 diagnosticOnly=True, slotStart=SLOT[0], slotEnd=SLOT[1])
    ok("re-quote -> v2 ($99)", s == 200 and r["myQuote"]["version"] == 2 and r["myQuote"]["total"] == 99, (s, r))
    s, r = svc(ATOK, action="accept-quote", requestId=RID2, quoteVersion=1)
    ok("accepting the stale v1 -> 409 quote_changed", s == 409 and r.get("error") == "quote_changed", (s, r))
    s, r = svc(ATOK, action="accept-quote", requestId=RID2, quoteVersion=2)
    rq = r.get("request", {})
    ok("accept v2 -> booked in the quoted slot, $99", s == 200 and rq.get("status") == "booked" and rq["pricing"]["total"] == 99 and rq["appointment"]["start"] >= SLOT[0].replace("Z", ".000Z")[:16], (s, rq.get("status"), rq.get("pricing"), rq.get("appointment")))
    ok("A's voucher was already used -> not applied on the quote", rq.get("voucher", {}).get("status") == "not_applied" and rq["voucher"].get("reason") == "already_used", rq.get("voucher"))
    j2 = tbl("CarsidoMechanicRequest").get_item(Key={"requestId": RID2})["Item"].get("jobId"); created["jobs"].add(j2)
    s, r = svc(ATOK, action="accept-quote", requestId=RID2, quoteVersion=2)
    ok("accept again -> idempotent 200, no second job", s == 200 and r.get("idempotent"), (s, r))
    s, mj = mget()
    qr = next((x for x in mj.get("quoteRequests", []) if x["requestId"] == RID2), {})
    ok("mechanic: myQuote.status accepted, job has the address now", (qr.get("myQuote") or {}).get("status") == "accepted"
       and any(j["jobId"] == j2 and j.get("address") == ADDRESS for j in mj.get("jobs", [])), qr.get("myQuote"))

    # ── 6. ask-question / answer, then decline ────────────────────────────────
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-{TS}-quote-decline", draft=draft(mode="expert", serviceTypes=["electrical"], symptom="Battery light flickers",
               windowStart=at_local(4, "09:00"), windowEnd=at_local(4, "17:00")))
    RID3 = r.get("requestId"); created["requests"].add(RID3)
    ok("electrical (quote service) in expert mode -> quote", s == 201 and r["mode"] == "quote" and r["status"] == "awaiting_quote", (s, r))
    s, r = mjobs(action="ask-question", requestId=RID3, text="Does the light come on at idle or only while driving?")
    s2, d = detail(ATOK, RID3)
    ok("mechanic asks -> needs_clarification, question visible to the customer", s == 200 and d["request"]["status"] == "needs_clarification" and d["request"]["questions"][0]["from"] == "mechanic", d["request"].get("questions"))
    s, r = svc(ATOK, action="answer", requestId=RID3, text="Only while driving", idempotencyKey=f"e2e-{TS}-ans")
    ok("customer answers -> awaiting_quote", s == 200 and r["request"]["status"] == "awaiting_quote", (s, r.get("request", {}).get("status")))
    s, r = mjobs(action="decline-request", requestId=RID3, reason="No time this week")
    s2, d = detail(ATOK, RID3)
    ok("the only invited mechanic declines -> declined", s == 200 and d["request"]["status"] == "declined", d["request"]["status"])
    s, r = mjobs(action="send-quote", requestId=RID3, lines=[{"label": "x", "kind": "labor", "amount": 10}], slotStart=at_local(4, "10:00"), slotEnd=at_local(4, "11:00"))
    ok("quoting a closed request -> request_closed", s == 409 and r.get("error") == "request_closed", (s, r))

    # ── 6b. reschedule before booking + quote expiry through the existing sweep ─
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-{TS}-quote-expire", draft=draft(mode="guided", serviceTypes=["other"], symptom="Odd smell",
               windowStart=at_local(6, "09:00"), windowEnd=at_local(6, "17:00")))
    RID6 = r.get("requestId"); created["requests"].add(RID6)
    s, r = svc(ATOK, action="reschedule", requestId=RID6, windowStart=at_local(7, "09:00"), windowEnd=at_local(7, "17:00"), slotLabel="Next day")
    ok("reschedule before booking moves the window", s == 200 and r["request"]["windowStart"].startswith(at_local(7, "09:00")[:13]), (s, r.get("request", {}).get("windowStart")))
    tbl("CarsidoMechanicRequest").update_item(Key={"requestId": RID6}, UpdateExpression="SET offerExpiresAt = :p",
                                              ExpressionAttributeValues={":p": "2026-01-01T00:00:00.000Z"})
    time.sleep(2)
    sw = invoke({"action": "sweep-offers"})
    s, d = detail(ATOK, RID6)
    ok("no quote by the deadline -> the every-minute sweep marks it expired", d["request"]["status"] == "expired" and any(x["requestId"] == RID6 for x in sw.get("quoteResults", [])), (d["request"]["status"], sw))
    s, r = mjobs(action="send-quote", requestId=RID6, lines=[{"label": "x", "kind": "labor", "amount": 10}], slotStart=at_local(7, "10:00"), slotEnd=at_local(7, "11:00"))
    ok("quoting an expired request -> request_expired", s == 409 and r.get("error") == "request_expired", (s, r))

    # ── 7. customer B: cancel releases the voucher; below $50 never applies ────
    http("POST", "/ServiceVoucher", {"action": "claim", "source": "e2e"}, BTOK)
    s, r = svc(BTOK, action="submit", idempotencyKey=f"e2e-{TS}-inst-b", draft=draft(vehicle={"year": 2018, "make": "Toyota", "model": "Camry"},
               windowStart=at_local(2, "15:00"), windowEnd=at_local(2, "19:00")))
    RID4 = r.get("requestId"); created["requests"].add(RID4)
    s, r = mjobs(action="accept-offer", requestId=RID4); created["jobs"].add((r.get("job") or {}).get("jobId"))
    ok("B booked with the voucher reserved", http("GET", "/ServiceVoucher", None, BTOK)[1]["status"] == "reserved", r)
    s, r = svc(BTOK, action="cancel", requestId=RID4, reason="Plans changed")
    ok("B cancels -> cancelled", s == 200 and r["request"]["status"] == "cancelled", (s, r.get("request", {}).get("status")))
    ok("cancel released the voucher (available again)", http("GET", "/ServiceVoucher", None, BTOK)[1]["status"] == "available")
    s, r = svc(BTOK, action="cancel", requestId=RID4)
    ok("cancel again -> idempotent 200", s == 200 and r.get("idempotent"), (s, r))
    s, mj = mget()
    ok("the mechanic's job for it is cancelled", any(j["requestId"] == RID4 and j["status"] == "cancelled" for j in mj.get("jobs", [])))
    s, r = svc(BTOK, action="submit", idempotencyKey=f"e2e-{TS}-quote-b", draft=draft(mode="guided", serviceTypes=["diagnostics"], symptom="Squeak",
               vehicle={"year": 2018, "make": "Toyota", "model": "Camry"}, windowStart=at_local(5, "09:00"), windowEnd=at_local(5, "17:00")))
    RID5 = r.get("requestId"); created["requests"].add(RID5)
    s, r = mjobs(action="send-quote", requestId=RID5, lines=[{"label": "Quick look", "kind": "labor", "amount": 40}], diagnosticOnly=True,
                 slotStart=at_local(5, "13:00"), slotEnd=at_local(5, "14:00"))
    s, r = svc(BTOK, action="accept-quote", requestId=RID5, quoteVersion=1)
    rq = r.get("request", {})
    j5 = tbl("CarsidoMechanicRequest").get_item(Key={"requestId": RID5})["Item"].get("jobId"); created["jobs"].add(j5)
    ok("$40 quote accepted: voucher NOT applied (min spend $50), total stays $40", s == 200 and rq.get("status") == "booked" and rq["voucher"]["status"] == "not_applied"
       and rq["voucher"]["reason"] == "min_spend" and rq["pricing"]["total"] == 40, (s, rq.get("voucher"), rq.get("pricing")))
    ok("B's voucher still available after the small job", http("GET", "/ServiceVoucher", None, BTOK)[1]["status"] == "available")
    svc(BTOK, action="cancel", requestId=RID5)

    # ── 8. onboarding interest 'service' ──────────────────────────────────────
    # Invoked the way the 4mtzppkye5 mapping template calls them ({__viaGateway, authSub, body}).
    # NOTE Dec 24 2026: the dev STAGE of 4mtzppkye5 still runs a deployment from before the
    # user_intention mapping template, so /user/user_intention answers "Bad request" through the
    # gateway for everyone on dev until that stage is redeployed (not done here: it would publish
    # every other pending change on that API).
    def li(fn, body):
        out = json.loads(lam.invoke(FunctionName=f"{fn}:Dev", Payload=json.dumps({"__viaGateway": True, "authSub": A, "body": body}).encode())["Payload"].read())
        return out.get("statusCode"), json.loads(out.get("body") or "{}")
    s, body = li("ZoooomUpdateUserIntention", {"interests": ["service", "own", "bogus"]})
    ok("ZoooomUpdateUserIntention:Dev accepts 'service' (unknown values still dropped)", s == 200 and body.get("interests") == ["service", "own"], (s, body))
    s, body = li("ZoooomGetUserDashboard", {})
    ok("ZoooomGetUserDashboard:Dev returns interests with 'service'", s == 200 and body.get("interests") == ["service", "own"], (s, body.get("interests")))
    s, r = http("POST", CORE + "/user/get_user_dashboard", {}, ATOK)
    body = json.loads(r.get("body", "{}")) if isinstance(r.get("body"), str) else r
    ok("...and through the dev gateway /user/get_user_dashboard", s == 200 and body.get("interests") == ["service", "own"], (s, str(r)[:200]))

    # ── 9. emails landed (SES -> test inbox) ──────────────────────────────────
    time.sleep(8)
    subjects = []
    try:
        objs = s3.list_objects_v2(Bucket="carsido-e2e-inbox", Prefix="mail/").get("Contents", [])
        for o in sorted(objs, key=lambda x: x["LastModified"])[-60:]:
            if o["LastModified"].timestamp() < TS - 60: continue
            raw = s3.get_object(Bucket="carsido-e2e-inbox", Key=o["Key"])["Body"].read().decode("utf-8", "replace")
            if AEMAIL in raw:
                subjects += [ln[9:].strip() for ln in raw.splitlines() if ln.startswith("Subject: ")]
    except Exception as e:
        subjects = [f"inbox unreadable: {e}"]
    ok("customer emails: quote ready, booked, completed (Carsido, from noreply@zoooom.app)",
       any("quote is ready" in x for x in subjects) and any("booked" in x for x in subjects) and any("done" in x for x in subjects), subjects)

finally:
    # ── cleanup: every row this run created, the mechanic profile, coverage ────
    errs = []
    def safe(f, *a, **k):
        try: f(*a, **k)
        except Exception as e: errs.append(str(e)[:200])
    custs = [x for x in [globals().get("A"), globals().get("B")] if x]
    reqT, jobT = tbl("CarsidoMechanicRequest"), tbl("CarsidoMechanicJob")
    for c in custs:
        for it in reqT.query(IndexName="CustomerIndex", KeyConditionExpression=Key("customerUserId").eq(c))["Items"]:
            created["requests"].add(it["requestId"])
            if it.get("jobId"): created["jobs"].add(it["jobId"])
    for rid in [x for x in created["requests"] if x]:
        safe(tbl("CarsidoMechanicQuoteInvite").delete_item, Key={"mechanicUserId": ME, "requestId": rid})
        safe(reqT.delete_item, Key={"requestId": rid})
    for jid in [x for x in created["jobs"] if x]:
        safe(jobT.delete_item, Key={"jobId": jid}); safe(tbl("CarsidoMechanicRating").delete_item, Key={"jobId": jid})
    for c in custs:
        safe(tbl("CarsidoMechanicCustomer").delete_item, Key={"customerUserId": c})
        for it in tbl("CarsidoServiceVoucher").query(KeyConditionExpression=Key("customerUserId").eq(c))["Items"]:
            safe(tbl("CarsidoServiceVoucher").delete_item, Key={"customerUserId": c, "entry": it["entry"]})
    for it in tbl("ZoooomServiceRecord").query(IndexName="vehicleId-index", KeyConditionExpression=Key("vehicleId").eq(VIN))["Items"]:
        safe(tbl("ZoooomServiceRecord").delete_item, Key={"serviceId": it["serviceId"], "vehicleId": it["vehicleId"]})
    for vin, uid in created["vehicles"]: safe(tbl("ZoooomVehicle").delete_item, Key={"vin": vin, "userId": uid})
    for uid, em in created["userRows"]: safe(tbl("ZoooomUser").delete_item, Key={"IdUser": uid, "email": em})
    for u in created["users"]: safe(cog.admin_delete_user, UserPoolId=CUST_POOL, Username=u)
    if FIXTURE:
        for c in custs: safe(invoke, {"action": "payments-dev-fixture", "customerUserId": c, "remove": True})
        safe(invoke, {"action": "payments-dev-fixture", "mechanicUserId": ME, "remove": True})
    safe(profiles.put_item, Item=SNAPSHOT)
    cur = invoke({"action": "config-get", "key": "serviceCoverage"})
    if not all_off(cur["value"]):
        offv = json.loads(json.dumps(cur["value"])); offv["consumerEnabled"] = False
        for r in offv["regions"]: r["enabled"] = False
        safe(invoke, {"action": "coverage-put", "value": offv, "expectVersion": cur["version"], "changedBy": "e2e:service-requests", "note": "e2e: restore (all OFF)"})
    restored = invoke({"action": "config-get", "key": "serviceCoverage"})["value"]
    left = [rid for rid in created["requests"] if rid and reqT.get_item(Key={"requestId": rid}).get("Item")]
    ok("cleanup: requests, jobs, vouchers, records, garage car, users, customers deleted; mechanic profile restored", not errs and not left
       and profiles.get_item(Key={"mechanicUserId": ME})["Item"] == SNAPSHOT, (errs, left))
    ok("coverage restored: master switch OFF, every region OFF", all_off(restored), restored.get("consumerEnabled"))

passed = sum(1 for _, p in results if p)
print(f"\n{passed}/{len(results)} passed")
sys.exit(0 if passed == len(results) else 1)
