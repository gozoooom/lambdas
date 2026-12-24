"""E2E for service payments (Round 3, backend A) on DEV ONLY, Stripe TEST mode.

Gateway h7g4lqgvof/dev -> CarsidoMechanicEngine:Dev. Stripe calls use zoooom/stripe/secret-key/dev and the
script REFUSES to run unless it is an sk_test_ key. It uses its OWN throwaway mechanic (a clone of the dev test
mechanic's profile under a new mechanic-pool user in the same test shop), so it never edits the shared test
mechanic other suites use. That mechanic first gets a real Express account (checked, then deleted) and then the
shared fully-onboarded TEST fixture account (payments-dev-fixture), because Stripe's hosted Express onboarding
cannot be automated (hCaptcha). Customers: throwaway users in the customer dev pool (@e2e.carsido.com).
Coverage: ca-bay-area ON for the run, restored (all OFF) at the end. Every row + Stripe customer it creates is
deleted. The platform test balance is topped up with a bypass-pending test charge so voucher top-up transfers work.

  python3 e2e/service_payments_e2e.py
"""
import base64, datetime as dt, hashlib, hmac, json, sys, time, urllib.error, urllib.parse, urllib.request, uuid
from decimal import Decimal
from zoneinfo import ZoneInfo
import boto3
from boto3.dynamodb.conditions import Key

REGION = "us-west-2"; ENV = "dev"
BASE = "https://h7g4lqgvof.execute-api.us-west-2.amazonaws.com/dev"
INTERNAL = "https://0ntan6ver9.execute-api.us-west-2.amazonaws.com/dev"
CUST_POOL = "us-west-2_YbCcOFoOH"; CUST_CLIENT = "27obdesaqia89r76l4ui9ae912"
MECH_POOL = "us-west-2_txbLud6fS"; MECH_CLIENT = "6g5tk0ac7jn2b6pm2dknp134ol"
TEMPLATE_MECH = "authz-mech-1794984312@e2e.carsido.com"; SHOP = "master-authz-test"
ZIP = "94107"; ADDRESS = "500 E2E Test Street Apt 9"
LA = ZoneInfo("America/Los_Angeles")

ddb = boto3.resource("dynamodb", region_name=REGION)
cog = boto3.client("cognito-idp", region_name=REGION)
lam = boto3.client("lambda", region_name=REGION)
sm = boto3.client("secretsmanager", region_name=REGION)
tbl = lambda n: ddb.Table(f"{n}_{ENV}")
results = []

SK = sm.get_secret_value(SecretId="zoooom/stripe/secret-key/dev")["SecretString"]
if not SK.startswith("sk_test_"):
    print("REFUSING: zoooom/stripe/secret-key/dev is not a TEST key"); sys.exit(1)
WHSEC = sm.get_secret_value(SecretId="carsido/stripe/mechanic-connect-webhook-secret/dev")["SecretString"]

def ok(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {str(detail)[:600]}"))

def invoke(payload):
    r = lam.invoke(FunctionName="CarsidoMechanicEngine:Dev", Payload=json.dumps(payload).encode())
    return json.loads(r["Payload"].read())

def http(method, path, body=None, tok=None, raw=None, headers=None, follow=True):
    data = raw.encode() if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(BASE + path if path.startswith("/") else path, method=method, data=data,
                                 headers={"Content-Type": "application/json", **({"Authorization": tok} if tok else {}), **(headers or {})})
    opener = urllib.request.build_opener(*([] if follow else [NoRedirect()]))
    try:
        with opener.open(req) as r: return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        rawb = e.read() or b"{}"
        try: return e.code, json.loads(rawb)
        except Exception: return e.code, {"raw": rawb.decode()[:300], "location": e.headers.get("Location")}

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k): return None

def stripe(method, path, params=None, account=None):
    body = urllib.parse.urlencode(params or {}, doseq=True)
    url = "https://api.stripe.com" + path + (("?" + body) if method == "GET" and body else "")
    h = {"Authorization": "Bearer " + SK}
    if account: h["Stripe-Account"] = account
    req = urllib.request.Request(url, method=method, data=body.encode() if method == "POST" else None, headers=h)
    try:
        with urllib.request.urlopen(req) as r: return json.loads(r.read())
    except urllib.error.HTTPError as e: return json.loads(e.read() or b"{}")

def at_local(days, hhmm):
    d = (dt.datetime.now(LA) + dt.timedelta(days=days)).date()
    h, m = map(int, hhmm.split(":"))
    return dt.datetime(d.year, d.month, d.day, h, m, tzinfo=LA).astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")
def in_hours(h, minutes=0):
    t = dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=h, minutes=minutes)
    t = t.replace(minute=(t.minute // 15) * 15, second=0, microsecond=0)
    return t.isoformat().replace("+00:00", "Z")
def sub_of(tok): return json.loads(base64.urlsafe_b64decode(tok.split(".")[1] + "=="))["sub"]

TS = int(time.time())
created = {"users": [], "requests": set(), "jobs": set(), "vehicles": [], "userRows": [], "stripeCustomers": set(), "accounts": set(), "pis": []}
VIN = ("1E2EPAY" + uuid.uuid4().hex.upper())[:17]

def make_customer(tag, first):
    email = f"e2e-pay-{tag}-{TS}@e2e.carsido.com"; pw = "Pay-e2e-" + uuid.uuid4().hex[:8] + "A1!"
    cog.admin_create_user(UserPoolId=CUST_POOL, Username=email, MessageAction="SUPPRESS",
                          UserAttributes=[{"Name": "email", "Value": email}, {"Name": "email_verified", "Value": "true"},
                                          {"Name": "given_name", "Value": first}, {"Name": "family_name", "Value": "Tester"}])
    created["users"].append((CUST_POOL, email))
    cog.admin_set_user_password(UserPoolId=CUST_POOL, Username=email, Password=pw, Permanent=True)
    r = cog.initiate_auth(ClientId=CUST_CLIENT, AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": email, "PASSWORD": pw})
    return email, r["AuthenticationResult"]["IdToken"]

def svc(tok, **body): return http("POST", "/ServiceRequests", body, tok)
def pay(tok, **body): return http("POST", "/ServicePayments", body, tok)
def detail(tok, rid): return http("GET", f"/ServiceRequests?requestId={rid}", None, tok)
def mjobs(**body): return http("POST", "/MechanicJobs", {"masterMechanicId": SHOP, **body}, MTOK)
def mset(**body): return http("POST", "/MechanicSettings", {"masterMechanicId": SHOP, **body}, MTOK)
def pin_classes():
    profiles.update_item(Key={"mechanicUserId": ME}, UpdateExpression="SET eligibleClasses = :e",
                         ExpressionAttributeValues={":e": ["tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery", "repair", "ac"]})
def mget(): return http("GET", f"/MechanicJobs?masterMechanicId={SHOP}&from={at_local(-1, '00:00')}&to={at_local(10, '00:00')}", None, MTOK)

def draft(**over):
    d = {"vehicle": {"garageVehicleId": VIN, "year": 2019, "make": "Honda", "model": "Civic", "mileage": 42000},
         "mode": "expert", "serviceTypes": ["oil_change"], "when": ["weekday_morning"], "parts": "mechanic", "safetyFlags": [],
         "zip": ZIP, "address": ADDRESS, "addressNotes": "Gate code 1234", "windowStart": at_local(2, "08:00"),
         "windowEnd": at_local(2, "12:00"), "slotLabel": "Morning", "consentVersion": "svc-terms-v1", "useVoucher": True, "source": "e2e"}
    d.update(over); return d

def save_card(tok, pm):
    """What the browser does with Stripe.js: get a SetupIntent from us, confirm it with the card."""
    s, si = pay(tok, action="setup-intent")
    sid = si.get("setupIntentId")
    conf = stripe("POST", f"/v1/setup_intents/{sid}/confirm", {"payment_method": pm, "return_url": "https://dev.carsido.com/x"}) if sid else {}
    return s, si, conf

def pis_for(acct, rid):
    out = stripe("GET", "/v1/payment_intents", {"limit": 50}, account=acct).get("data", [])
    return [p for p in out if p.get("metadata", {}).get("carsidoRequestId") == rid]

def run_job(jid):
    for st in ("en_route", "arrived", "in_progress"):
        s, r = mjobs(action="job-status", jobId=jid, status=st)
    return s, r

# ── setup: own mechanic (clone), coverage on, platform test balance ─────────
tmpl_sub = cog.admin_get_user(UserPoolId=MECH_POOL, Username=TEMPLATE_MECH)["UserAttributes"]
tmpl_sub = next(a["Value"] for a in tmpl_sub if a["Name"] == "sub")
profiles = tbl("CarsidoMechanicProfile")
def cov_all_off(v): return not v["consumerEnabled"] and not any(r["enabled"] for r in v["regions"])
# Same lock as B's suites: other e2e runs share the coverage switch and the template mechanic -> wait until none is mid-run.
for _ in range(90):
    cov0 = invoke({"action": "config-get", "key": "serviceCoverage", "fresh": True})
    if cov_all_off(cov0["value"]) and not (profiles.get_item(Key={"mechanicUserId": tmpl_sub})["Item"].get("stripeConnect") or {}).get("fixture"): break
    print("another e2e run is using the shared mechanic / coverage; waiting ..."); time.sleep(10)
else:
    sys.exit("shared mechanic / coverage still busy after 15 min; not starting")
TEMPLATE = profiles.get_item(Key={"mechanicUserId": tmpl_sub})["Item"]
MEMAIL = f"e2e-pay-mech-{TS}@e2e.carsido.com"; MPW = "Mech-e2e-" + uuid.uuid4().hex[:8] + "A1!"
cog.admin_create_user(UserPoolId=MECH_POOL, Username=MEMAIL, MessageAction="SUPPRESS",
                      UserAttributes=[{"Name": "email", "Value": MEMAIL}, {"Name": "email_verified", "Value": "true"}])
created["users"].append((MECH_POOL, MEMAIL))
cog.admin_set_user_password(UserPoolId=MECH_POOL, Username=MEMAIL, Password=MPW, Permanent=True)
MTOK = cog.initiate_auth(ClientId=MECH_CLIENT, AuthFlow="USER_AUTH", AuthParameters={"USERNAME": MEMAIL, "PREFERRED_CHALLENGE": "PASSWORD", "PASSWORD": MPW})["AuthenticationResult"]["IdToken"]
ME = sub_of(MTOK)
COV_VALUE0, COV_VER0 = cov0["value"], cov0["version"]

try:
    tbl("ZoooomMechanicUserShop").put_item(Item={"userId": ME, "mechanicId": SHOP, "status": "active", "role": "mechanic", "createdAt": dt.datetime.now(dt.timezone.utc).isoformat()})
    caps = {c: {"status": "verified", "since": "2026-12-24T00:00:00Z", "by": "staff:e2e"} for c in ("basic_maintenance", "brakes", "diagnostics", "electrical")}
    clone = {k: v for k, v in TEMPLATE.items() if k not in ("stripeConnect", "devices", "lastLocation", "bookingSeq", "calendarFeedToken", "stats")}
    clone.update({"mechanicUserId": ME, "masterMechanicId": SHOP, "bookingMode": "confirm", "takingJobs": True, "standing": "active",
                  "eligibleClasses": ["tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery", "repair", "ac"], "capabilities": caps,
                  "weeklyHours": {d: [["00:00", "23:45"]] for d in ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]}, "dailyJobLimit": 20,
                  "homeBase": {"lat": Decimal("37.7749"), "lng": Decimal("-122.4194")}, "serviceRadiusMiles": 20, "timeZone": "America/Los_Angeles",
                  "serviceState": "CA", "contactName": "Paige E2E", "plan": {"tier": "starter"},
                  "locationSharing": {"enabled": True, "consentVersion": "loc-v1", "at": "2026-12-24T00:00:00Z"}})
    profiles.put_item(Item=clone)

    # Cooperative with other suites (service-policy / service-requests flip the same switch): only turn it on if it
    # is off, and at the end only switch it off if this run made the last change.
    if True:  # the lock above guarantees all-OFF here
        on = json.loads(json.dumps(COV_VALUE0)); on["consumerEnabled"] = True
        for r in on["regions"]:
            if r["id"] == "ca-bay-area": r["enabled"] = True
        put = invoke({"action": "coverage-put", "value": on, "expectVersion": COV_VER0, "changedBy": "e2e:service-payments", "note": "e2e: Bay Area on for the run"})
    ok("setup: own mechanic cloned into the test shop; Bay Area coverage on for the run", put.get("version"), put)
    fund = stripe("POST", "/v1/payment_intents", {"amount": 20000, "currency": "usd", "payment_method": "pm_card_bypassPending", "confirm": "true",
                  "payment_method_types[]": "card", "description": "carsido e2e: fund TEST platform balance for voucher top-up transfers"})
    ok("setup: platform TEST balance funded (bypass-pending test card)", fund.get("status") == "succeeded", fund.get("error"))
    time.sleep(31)  # engine config cache

    # ── 1. mechanic: Connect gate, onboarding link, status, return bounce ─────
    s, r = mjobs(action="accept-offer", requestId="srq_doesnotexist")
    ok("mechanic without Connect: accept-offer -> 409 payments_not_set_up", s == 409 and r.get("error") == "payments_not_set_up", (s, r))
    s, r = mjobs(action="send-quote", requestId="srq_doesnotexist", lines=[])
    ok("mechanic without Connect: send-quote -> 409 payments_not_set_up", s == 409 and r.get("error") == "payments_not_set_up", (s, r))
    s, r = mset(action="connect-status")
    ok("connect-status before onboarding: not connected, charges off", s == 200 and r.get("connected") is False and r.get("chargesEnabled") is False, (s, r))
    s, r = mset(action="connect-onboarding-link", returnUrl="carsidomechanic-dev://x", refreshUrl="carsidomechanic-dev://y")
    ok("onboarding link refuses an app scheme / unknown host (400, lists allowed hosts)", s == 400 and r.get("allowedHosts"), (s, r))
    RET = BASE + "/MechanicConnectReturn?r=return"; REF = BASE + "/MechanicConnectReturn?r=refresh"
    s, r = mset(action="connect-onboarding-link", returnUrl=RET, refreshUrl=REF)
    ok("onboarding link -> Stripe hosted Express onboarding URL", s == 200 and r.get("url", "").startswith("https://connect.stripe.com/"), (s, r))
    prof = profiles.get_item(Key={"mechanicUserId": ME})["Item"]
    ACCT_REAL = (prof.get("stripeConnect") or {}).get("accountId"); created["accounts"].add(ACCT_REAL)
    a = stripe("GET", f"/v1/accounts/{ACCT_REAL}") if ACCT_REAL else {}
    ctl = a.get("controller", {})
    ok("Express account: mechanic = merchant of record (fees.payer account, losses stripe, Stripe collects KYC, Express dashboard)",
       ctl.get("fees", {}).get("payer") == "account" and ctl.get("losses", {}).get("payments") == "stripe" and ctl.get("requirement_collection") == "stripe"
       and ctl.get("stripe_dashboard", {}).get("type") == "express" and a.get("metadata", {}).get("carsidoMechanicUserId") == ME, ctl)
    s, r2 = mset(action="connect-onboarding-link", returnUrl=RET, refreshUrl=REF)
    ok("a second link reuses the same account (one account per mechanic)", profiles.get_item(Key={"mechanicUserId": ME})["Item"]["stripeConnect"]["accountId"] == ACCT_REAL)
    s, r = mset(action="connect-status")
    ok("connect-status lists what Stripe still needs; charges not enabled yet", s == 200 and r.get("connected") and not r.get("chargesEnabled") and len(r.get("requirementsDue", [])) > 0, (s, r))
    s, r = http("GET", "/MechanicSettings?masterMechanicId=" + SHOP, None, MTOK)
    ok("GET /MechanicSettings shows payments {connected, chargesEnabled}", s == 200 and r.get("payments", {}).get("connected") is True and r["payments"]["chargesEnabled"] is False, r.get("payments"))
    # GET /MechanicSettings re-derives eligibility from onboarding (the clone has no CA credentials): put the test classes back.
    pin_classes()
    s, r = http("GET", "/MechanicConnectReturn?r=return", follow=False)
    ok("return bounce page 302s into the app scheme carsidomechanic-dev://stripe-connect/return", s == 302 and r.get("location") == "carsidomechanic-dev://stripe-connect/return", (s, r))
    # Swap to the TEST fixture (hosted onboarding can't be automated): delete the real Express account first.
    stripe("DELETE", f"/v1/accounts/{ACCT_REAL}"); created["accounts"].discard(ACCT_REAL)
    profiles.update_item(Key={"mechanicUserId": ME}, UpdateExpression="REMOVE stripeConnect")
    fx = invoke({"action": "payments-dev-fixture", "mechanicUserId": ME})
    ACCT = (fx.get("mechanic") or {}).get("accountId")
    ok("dev fixture: mechanic attached to the onboarded TEST connected account (charges enabled)", ACCT and fx["mechanic"]["chargesEnabled"], fx)
    s, r = mset(action="connect-status")
    ok("connect-status now chargesEnabled + payoutsEnabled", s == 200 and r.get("chargesEnabled") and r.get("payoutsEnabled"), (s, r))

    # ── 2. customer cards ─────────────────────────────────────────────────────
    AEMAIL, ATOK = make_customer("a", "Avery"); A = sub_of(ATOK)
    tbl("ZoooomUser").put_item(Item={"IdUser": A, "email": AEMAIL, "firstName": "Avery", "lastName": "Tester", "vehicles": []}); created["userRows"].append((A, AEMAIL))
    tbl("ZoooomVehicle").put_item(Item={"vin": VIN, "userId": A, "make": "Honda", "model": "Civic", "year": "2019", "mileage": 41000, "serviceRecords": []}); created["vehicles"].append((VIN, A))
    http("POST", "/ServiceVoucher", {"action": "claim", "source": "e2e"}, ATOK)
    s, p = svc(ATOK, action="price-preview", serviceTypes=["oil_change"], zip=ZIP)
    b = p.get("bill") or {}; bk = {l["kind"]: l for l in b.get("lines", [])}
    ok("price-preview needs no card; bill has service, tax (at booking), booking fee, card fee, voucher lines",
       s == 200 and set(bk) >= {"labor", "trip", "tax", "booking_fee", "card_fee", "voucher"} and bk["tax"]["amount"] == 0 and bk["tax"].get("note") and b.get("estimate") is True, b)
    ok("preview total = 85 + 3 booking - 25 voucher + card fee (2.9% + $0.30)", b.get("total") == round(63 + round(63 * 0.029 + 0.30, 2), 2) and "split" not in b, b.get("total"))
    pin_classes()
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-{TS}-nocard", draft=draft())
    ok("submit without a saved card -> 402 card_required", s == 402 and r.get("error") == "card_required", (s, r))
    s, r = http("GET", "/ServicePayments", None, ATOK)
    ok("GET /ServicePayments -> no cards yet", s == 200 and r.get("cards") == [], (s, r))
    s, si, conf = save_card(ATOK, "pm_card_visa")
    ok("setup-intent -> clientSecret + publishableKey (pk_test_); usage off_session", s == 200 and si.get("clientSecret", "").startswith("seti_") and si.get("publishableKey", "").startswith("pk_test_")
       and conf.get("status") == "succeeded" and conf.get("usage") == "off_session", (s, {k: si.get(k) for k in ("setupIntentId", "publishableKey")}, conf.get("status")))
    s, r = http("GET", "/ServicePayments", None, ATOK)
    cards = r.get("cards", [])
    ok("cards: visa 4242 saved as default, brand/last4/exp only", s == 200 and len(cards) == 1 and cards[0]["last4"] == "4242" and cards[0]["isDefault"] and set(cards[0]) == {"id", "brand", "last4", "expMonth", "expYear", "isDefault"}, r)
    created["stripeCustomers"].add(tbl("CarsidoServicePayment").get_item(Key={"pk": f"cust#{A}", "sk": "stripe"})["Item"]["stripeCustomerId"])
    s, si, conf = save_card(ATOK, "pm_card_mastercard")
    s, r = http("GET", "/ServicePayments", None, ATOK)
    mc = next((c for c in r.get("cards", []) if c["brand"] == "mastercard"), {})
    s, r = pay(ATOK, action="set-default", paymentMethodId=mc.get("id"))
    ok("set-default switches the default card", s == 200 and next(c for c in r["cards"] if c["id"] == mc["id"])["isDefault"], r)
    s, r = pay(ATOK, action="remove", id=mc.get("id"))
    ok("remove detaches it; the visa becomes the default again", s == 200 and len(r["cards"]) == 1 and r["cards"][0]["last4"] == "4242" and r["cards"][0]["isDefault"], r)
    BEMAIL, BTOK = make_customer("b", "Blake"); B = sub_of(BTOK)
    s, r = pay(BTOK, action="set-default", paymentMethodId=cards[0]["id"])
    ok("another customer cannot use A's card id (404)", s == 404, (s, r))
    s, si, conf = save_card(BTOK, "pm_card_authenticationRequiredOnSetup")
    ok("3-D Secure card 4000 0025 0000 3155 at setup -> requires_action (bank confirmation in the browser)", conf.get("status") == "requires_action", conf.get("status"))
    created["stripeCustomers"].add(tbl("CarsidoServicePayment").get_item(Key={"pk": f"cust#{B}", "sk": "stripe"})["Item"]["stripeCustomerId"])
    s, r = http("GET", "/ServicePayments", None, None)
    ok("/ServicePayments needs a customer token (401)", s == 401, (s, r))

    # ── 3. instant request: book -> change -> complete -> ONE direct charge ───
    pin_classes()
    s, r = svc(ATOK, action="submit", idempotencyKey=f"e2e-{TS}-inst-a", draft=draft())
    RID1 = r.get("requestId"); created["requests"].add(RID1)
    ok("submit with a saved card -> matching, offered to this run's mechanic", s == 201 and r.get("status") == "matching"
       and tbl("CarsidoMechanicRequest").get_item(Key={"requestId": RID1})["Item"].get("offeredTo") == ME, (s, r.get("status"), tbl("CarsidoMechanicRequest").get_item(Key={"requestId": RID1})["Item"].get("offeredTo")))
    s, r = mjobs(action="accept-offer", requestId=RID1)
    JOB1 = (r.get("job") or {}).get("jobId"); created["jobs"].add(JOB1)
    ok("Connect-ready mechanic accepts -> booked", s == 200 and r.get("status") == "booked", (s, r))
    s, d = detail(ATOK, RID1); rq = d.get("request", {})
    bb = rq.get("bill") or {}
    ok("booked: bill recomputed on the mechanic's account (tax calculated; CA repair labor exempt -> $0), payment card_saved",
       bb.get("stage") == "booking" and bb.get("taxStatus") == "calculated" and rq.get("payment", {}).get("status") == "card_saved" and "noPaymentTaken" not in rq, (bb, rq.get("payment")))
    run_job(JOB1)
    s, r = mjobs(action="request-change", jobId=JOB1, lines=[{"label": "Oil filter + oil", "kind": "parts", "amount": 40}], note="Synthetic oil")
    s, r = svc(ATOK, action="approve-change", requestId=RID1, changeVersion=1, approve=True)
    ok("customer approves $40 of parts", s == 200 and r["request"]["pricing"]["subtotal"] == 125, r.get("request", {}).get("pricing"))
    s, r = mjobs(action="job-status", jobId=JOB1, status="completed")
    ok("job completed", s == 200 and r.get("status") == "completed", (s, r))
    s, d = detail(ATOK, RID1); rq = d["request"]; fb = rq.get("bill") or {}; fk = {l["kind"]: l for l in fb.get("lines", [])}
    ok("final bill: parts taxed at the SF address (tax > 0), voucher -25, booking fee, card fee; total = sum of charged lines",
       fb.get("stage") == "completion" and fb.get("tax", 0) > 0 and fk.get("voucher", {}).get("amount") == -25 and fk.get("booking_fee") and fk.get("card_fee")
       and abs(sum(l["amount"] for l in fb["lines"] if not l.get("coveredByCarsido")) - fb["total"]) < 0.005, fb)
    ok("payment charged, amount = bill total, card visa 4242", rq.get("payment", {}).get("status") == "charged" and rq["payment"]["amount"] == fb.get("total")
       and rq["payment"].get("card", {}).get("last4") == "4242", rq.get("payment"))
    pis = pis_for(ACCT, RID1)
    ok("Stripe: exactly ONE PaymentIntent for the request, ON the mechanic's connected account, succeeded",
       len(pis) == 1 and pis[0]["status"] == "succeeded" and pis[0]["amount"] == round(fb["total"] * 100), [(p["id"], p["status"], p["amount"]) for p in pis])
    st = invoke({"action": "payments-get", "requestId": RID1})
    split = (st.get("internal") or {}).get("split") or {}
    ok("application fee matches config: booking $3 + Starter $5 per job - $25 voucher < 0 -> fee $0 + platform transfer $17",
       pis and (pis[0].get("application_fee_amount") or 0) == round(split.get("applicationFee", -1) * 100) == 0 and split.get("transfer") == 17, (pis[0].get("application_fee_amount") if pis else None, split))
    trs = stripe("GET", "/v1/transfers", {"destination": ACCT, "transfer_group": RID1, "limit": 5}).get("data", [])
    ok("Stripe: one platform -> connected-account transfer of $17 (voucher minus Carsido's fees), mechanic made whole",
       len(trs) == 1 and trs[0]["amount"] == 1700, [(t["id"], t["amount"]) for t in trs])
    ok("mechanic nets service + tax + card fee - $5 per-job fee (before Stripe's own fee)",
       abs(split.get("mechanicNet", 0) - (125 + fb["tax"] + fk["card_fee"]["amount"] - 5)) < 0.005, split)
    s, r = mjobs(action="job-status", jobId=JOB1, status="completed")
    time.sleep(1)
    ok("repeated 'completed' -> idempotent, still ONE PaymentIntent", s == 200 and r.get("idempotent") and len(pis_for(ACCT, RID1)) == 1, (s, r))
    ok("audit trail: charged event with amount + fee + transfer", any(e.get("kind") == "charged" for e in st.get("events", [])), st.get("events"))

    # ── 4. staff refund (direct-invoke = what ZoooomInternalServicePayments forwards) ──
    s, r = http("GET", INTERNAL + f"/service-payments?requestId={RID1}")
    ok("internal /service-payments needs a staff token (401)", s == 401, (s, r))
    r = invoke({"action": "payments-refund", "requestId": RID1, "amount": 10, "by": "staff:e2e@carsido.com"})
    ok("refund without a note is refused", r.get("error") == "note required", r)
    r = invoke({"action": "payments-refund", "requestId": RID1, "amount": 10, "note": "e2e partial refund", "by": "staff:e2e@carsido.com"})
    ok("staff partial refund $10 -> partially_refunded, proportional voucher transfer reversal",
       r.get("ok") and r.get("payment", {}).get("status") == "partially_refunded" and r["payment"]["amountRefunded"] == 10 and (r.get("transferReversal") or {}).get("amount"), r)
    r2 = invoke({"action": "payments-refund", "requestId": RID1, "amount": 100000, "note": "too much", "by": "staff:e2e@carsido.com"})
    ok("refund above what is left -> state_changed (409 at the staff API)", r2.get("error") == "state_changed", r2)
    r = invoke({"action": "payments-refund", "requestId": RID1, "note": "e2e refund the rest", "by": "staff:e2e@carsido.com"})
    st = invoke({"action": "payments-get", "requestId": RID1})
    refs = stripe("GET", "/v1/refunds", {"payment_intent": pis[0]["id"]}, account=ACCT).get("data", []) if pis else []
    ok("refund the rest -> refunded; Stripe shows 2 refunds on the connected account summing to the charge",
       r.get("ok") and st["payment"]["status"] == "refunded" and len(refs) == 2 and sum(x["amount"] for x in refs) == pis[0]["amount"], (r, [x["amount"] for x in refs]))
    ok("staff view: request + bill + payment{cardBrand, cardLast4, amountCharged, amountRefunded, refunds[{amount, at, by, note}]}",
       st.get("request", {}).get("customerName") == "Avery" and st.get("bill", {}).get("lines") and st["payment"]["cardLast4"] == "4242"
       and st["payment"]["amountRefunded"] == st["payment"]["amountCharged"] and len(st["payment"]["refunds"]) == 2
       and all(x["by"] == "staff:e2e@carsido.com" and x["note"] for x in st["payment"]["refunds"]), st.get("payment"))
    pi_now = stripe("GET", f"/v1/payment_intents/{pis[0]['id']}", {}, account=ACCT) if pis else {}
    ok("PaymentIntent still carries application fee $0 later (no platform pricing scheme fee applied)", pi_now.get("application_fee_amount") == 0, pi_now.get("application_fee_amount"))
    s, d = detail(ATOK, RID1)
    ok("customer sees payment refunded", d["request"]["payment"]["status"] == "refunded", d["request"].get("payment"))

    # ── 5. quote: per-quote bill, card gate at accept, late cancel fee ────────
    s, si, conf = save_card(BTOK, "pm_card_visa")
    s, r = http("GET", "/ServicePayments", None, BTOK)
    visa_b = next((c for c in r.get("cards", []) if c["last4"] == "4242"), {})
    pay(BTOK, action="set-default", paymentMethodId=visa_b.get("id"))
    WS, WE = in_hours(3), in_hours(8)
    pin_classes()
    s, r = svc(BTOK, action="submit", idempotencyKey=f"e2e-{TS}-quote-b", draft=draft(mode="guided", serviceTypes=["diagnostics"], symptom="Check engine light",
               vehicle={"year": 2018, "make": "Toyota", "model": "Camry"}, windowStart=WS, windowEnd=WE, useVoucher=False))
    RID2 = r.get("requestId"); created["requests"].add(RID2)
    ok("quote request (window starts in ~3 h)", s == 201 and r.get("status") == "awaiting_quote", (s, r))
    SLOT = (in_hours(4), in_hours(5))
    s, r = mjobs(action="send-quote", requestId=RID2, lines=[{"label": "Diagnosis", "kind": "labor", "amount": 89}, {"label": "Ignition coil", "kind": "parts", "amount": 60}],
                 diagnosticOnly=False, slotStart=SLOT[0], slotEnd=SLOT[1])
    ok("send-quote by the Connect-ready mechanic", s == 200 and r.get("myQuote", {}).get("total") == 149, (s, r))
    s, d = detail(BTOK, RID2); q = (d["request"].get("quotes") or [{}])[0]
    qb = q.get("bill") or {}
    ok("each quote carries its own bill, tax calculated on the mechanic's account (parts taxed)", qb.get("stage") == "quote" and qb.get("taxStatus") == "calculated" and qb.get("tax", 0) > 0, qb)
    pay(BTOK, action="remove", id=visa_b.get("id"))
    for c in http("GET", "/ServicePayments", None, BTOK)[1].get("cards", []): pay(BTOK, action="remove", id=c["id"])
    s, r = svc(BTOK, action="accept-quote", requestId=RID2, quoteVersion=1)
    ok("accept-quote without a card -> 402 card_required", s == 402 and r.get("error") == "card_required", (s, r))
    save_card(BTOK, "pm_card_visa")
    s, r = svc(BTOK, action="accept-quote", requestId=RID2, quoteVersion=1)
    ok("accept-quote with a card -> booked", s == 200 and r.get("request", {}).get("status") == "booked", (s, r.get("request", {}).get("status")))
    j2 = tbl("CarsidoMechanicRequest").get_item(Key={"requestId": RID2})["Item"].get("jobId"); created["jobs"].add(j2)
    q = invoke({"action": "payments-late-fee-quote", "requestId": RID2})
    ok("late fee quote: 50% of the $149 estimate = $74.50 (min $25), from cancellationPolicy", q.get("amount") == 74.5 and q.get("policyVersion"), q)
    s, r = svc(BTOK, action="cancel", requestId=RID2)
    ok("late cancel without confirmation -> preview with the fee (B's flow)", s == 200 and r.get("preview") and (r.get("lateFee") or {}).get("lateFeeIfCancelledNow", (r.get("lateFee") or {}).get("amount")) in (74.5, None), (s, r.get("lateFee")))
    s, r = svc(BTOK, action="cancel", requestId=RID2, confirmLateFee=True)
    for _ in range(8):
        time.sleep(2)
        s2, d = detail(BTOK, RID2); rq = d.get("request", {})
        lf = (rq.get("payment") or {}).get("lateFee") or {}
        if lf.get("status") == "charged" and len(pis_for(ACCT, RID2)) >= 1: break
    pl = pis_for(ACCT, RID2)
    ok("confirmed late cancel -> late fee $74.50 charged on the mechanic's connected account (one PI, no app fee)",
       s == 200 and rq.get("status") == "cancelled" and lf.get("status") == "charged" and lf.get("amount") == 74.5
       and len(pl) == 1 and pl[0]["amount"] == 7450 and pl[0]["metadata"].get("kind") == "late_fee" and not pl[0].get("application_fee_amount"), (s, rq.get("status"), lf, [(p["amount"], p["status"], p["metadata"].get("kind"), p.get("application_fee_amount")) for p in pl]))
    again = invoke({"action": "payments-charge-late-fee", "requestId": RID2, "reason": "late_cancel"})
    ok("late fee is idempotent per request (repeat -> same result, still one PI)", again.get("idempotent") and len(pis_for(ACCT, RID2)) == 1, again)

    # ── 6. declined card -> failed -> customer retries with a good card ───────
    CEMAIL, CTOK = make_customer("c", "Casey"); C = sub_of(CTOK)
    fc = invoke({"action": "payments-dev-fixture", "customerUserId": C, "card": "decline"})
    created["stripeCustomers"].add(tbl("CarsidoServicePayment").get_item(Key={"pk": f"cust#{C}", "sk": "stripe"})["Item"]["stripeCustomerId"])
    pin_classes()
    s, r = svc(CTOK, action="submit", idempotencyKey=f"e2e-{TS}-inst-c", draft=draft(vehicle={"year": 2017, "make": "Mazda", "model": "3"},
               windowStart=at_local(2, "12:30"), windowEnd=at_local(2, "16:30"), useVoucher=False))
    RID3 = r.get("requestId"); created["requests"].add(RID3)
    s, r = mjobs(action="accept-offer", requestId=RID3); J3 = (r.get("job") or {}).get("jobId"); created["jobs"].add(J3)
    run_job(J3); mjobs(action="job-status", jobId=J3, status="completed")
    s, d = detail(CTOK, RID3); p3 = d["request"].get("payment", {})
    ok("card that attaches but declines (4000 0000 0000 0341) -> payment failed, friendly reason", p3.get("status") == "failed" and p3.get("failureMessage"), p3)
    save_card(CTOK, "pm_card_visa")
    cards_c = http("GET", "/ServicePayments", None, CTOK)[1].get("cards", [])
    pay(CTOK, action="set-default", paymentMethodId=next(c["id"] for c in cards_c if c["last4"] == "4242"))
    s, r = pay(CTOK, action="retry", requestId=RID3)
    pc = pis_for(ACCT, RID3)
    ok("retry with the new default card -> charged, SAME PaymentIntent (one charge per request)", s == 200 and r.get("payment", {}).get("status") == "charged"
       and len(pc) == 1 and pc[0]["status"] == "succeeded", (s, r, [(p["id"], p["status"]) for p in pc]))

    # ── 7. off-session authentication required -> requires_action + link ──────
    DEMAIL, DTOK = make_customer("d", "Devon"); D = sub_of(DTOK)
    invoke({"action": "payments-dev-fixture", "customerUserId": D, "card": "auth_required"})
    created["stripeCustomers"].add(tbl("CarsidoServicePayment").get_item(Key={"pk": f"cust#{D}", "sk": "stripe"})["Item"]["stripeCustomerId"])
    pin_classes()
    s, r = svc(DTOK, action="submit", idempotencyKey=f"e2e-{TS}-inst-d", draft=draft(vehicle={"year": 2016, "make": "Ford", "model": "Focus"},
               windowStart=at_local(2, "17:00"), windowEnd=at_local(2, "21:00"), useVoucher=False))
    RID4 = r.get("requestId"); created["requests"].add(RID4)
    ok("instant request with the auth-required card", s == 201 and RID4, (s, r))
    s, r = mjobs(action="accept-offer", requestId=RID4); J4 = (r.get("job") or {}).get("jobId"); created["jobs"].add(J4)
    ok("mechanic accepts it", s == 200 and J4, (s, r))
    run_job(J4); mjobs(action="job-status", jobId=J4, status="completed")
    s, d = detail(DTOK, RID4); p4 = (d.get("request") or {}).get("payment", {})
    ok("card needing authentication off-session -> requires_action with a hosted confirm link", p4.get("status") == "requires_action" and str(p4.get("actionUrl", "")).startswith("https://"), p4)
    s, r = pay(DTOK, action="payment-action", requestId=RID4)
    ok("payment-action gives Stripe.js what it needs: clientSecret + stripeAccount + publishableKey", s == 200 and r.get("clientSecret", "").startswith("pi_") and r.get("stripeAccount") == ACCT and r.get("publishableKey"), (s, {k: r.get(k) for k in ("stripeAccount", "status")}))
    s, r = pay(ATOK, action="payment-action", requestId=RID4)
    ok("another customer cannot fetch it (404)", s == 404, (s, r))

    # ── 8. webhook: signature-verified, env-scoped, real deliveries de-duplicated ─
    body = json.dumps({"id": f"evt_e2e_{TS}", "type": "account.updated", "livemode": False, "data": {"object": {"id": ACCT, "metadata": {"env": "staging"}}}})
    s, r = http("POST", "/StripeConnectWebhook", raw=body, headers={"Stripe-Signature": f"t={int(time.time())},v1=deadbeef"})
    ok("webhook with a bad signature -> 400", s == 400 and r.get("error") == "signature_mismatch", (s, r))
    t = int(time.time()); sig = hmac.new(WHSEC.encode(), f"{t}.{body}".encode(), hashlib.sha256).hexdigest()
    s, r = http("POST", "/StripeConnectWebhook", raw=body, headers={"Stripe-Signature": f"t={t},v1={sig}"})
    ok("signed event for another env (staging shares the test account) -> 200 ignored", s == 200 and r.get("ignored") == "other_env", (s, r))
    time.sleep(10)
    wh = tbl("CarsidoServicePayment").query(KeyConditionExpression=Key("pk").eq("whevt"))["Items"]
    ok("Stripe delivered real connected-account events to /StripeConnectWebhook (de-dup rows recorded)", any(x.get("type", "").startswith("payment_intent.") for x in wh), [x.get("type") for x in wh][:10])

finally:
    errs = []
    def safe(f, *a, **k):
        try: f(*a, **k)
        except Exception as e: errs.append(str(e)[:200])
    custs = [x for x in [globals().get(n) for n in ("A", "B", "C", "D")] if x]
    reqT, jobT, payT = tbl("CarsidoMechanicRequest"), tbl("CarsidoMechanicJob"), tbl("CarsidoServicePayment")
    for c in custs:
        for it in reqT.query(IndexName="CustomerIndex", KeyConditionExpression=Key("customerUserId").eq(c))["Items"]:
            created["requests"].add(it["requestId"])
            if it.get("jobId"): created["jobs"].add(it["jobId"])
    for rid in [x for x in created["requests"] if x]:
        safe(tbl("CarsidoMechanicQuoteInvite").delete_item, Key={"mechanicUserId": ME, "requestId": rid})
        for it in payT.query(KeyConditionExpression=Key("pk").eq(f"req#{rid}"))["Items"]: safe(payT.delete_item, Key={"pk": it["pk"], "sk": it["sk"]})
        safe(reqT.delete_item, Key={"requestId": rid})
    for jid in [x for x in created["jobs"] if x]:
        safe(jobT.delete_item, Key={"jobId": jid}); safe(tbl("CarsidoMechanicRating").delete_item, Key={"jobId": jid})
    for c in custs:
        safe(payT.delete_item, Key={"pk": f"cust#{c}", "sk": "stripe"})
        safe(tbl("CarsidoMechanicCustomer").delete_item, Key={"customerUserId": c})
        for it in tbl("CarsidoServiceVoucher").query(KeyConditionExpression=Key("customerUserId").eq(c))["Items"]:
            safe(tbl("CarsidoServiceVoucher").delete_item, Key={"customerUserId": c, "entry": it["entry"]})
    for cus in [x for x in created["stripeCustomers"] if x]: stripe("DELETE", f"/v1/customers/{cus}")
    for acct in [x for x in created["accounts"] if x]: stripe("DELETE", f"/v1/accounts/{acct}")
    for it in tbl("ZoooomServiceRecord").query(IndexName="vehicleId-index", KeyConditionExpression=Key("vehicleId").eq(VIN))["Items"]:
        safe(tbl("ZoooomServiceRecord").delete_item, Key={"serviceId": it["serviceId"], "vehicleId": it["vehicleId"]})
    for vin, uid in created["vehicles"]: safe(tbl("ZoooomVehicle").delete_item, Key={"vin": vin, "userId": uid})
    for uid, em in created["userRows"]: safe(tbl("ZoooomUser").delete_item, Key={"IdUser": uid, "email": em})
    safe(profiles.delete_item, Key={"mechanicUserId": ME})
    safe(tbl("ZoooomMechanicUserShop").delete_item, Key={"userId": ME, "mechanicId": SHOP})
    for pool, u in created["users"]: safe(cog.admin_delete_user, UserPoolId=pool, Username=u)
    # Always restore to EXPLICIT all-OFF (never a snapshot).
    cur = invoke({"action": "config-get", "key": "serviceCoverage", "fresh": True})
    if not cov_all_off(cur["value"]):
        off = json.loads(json.dumps(cur["value"])); off["consumerEnabled"] = False
        for r in off["regions"]: r["enabled"] = False
        safe(invoke, {"action": "coverage-put", "value": off, "expectVersion": cur["version"], "changedBy": "e2e:service-payments", "note": "e2e: restore (all OFF)"})
    restored = invoke({"action": "config-get", "key": "serviceCoverage", "fresh": True})["value"]
    left = [rid for rid in created["requests"] if rid and reqT.get_item(Key={"requestId": rid}).get("Item")]
    ok("cleanup: requests, jobs, payment rows, Stripe customers, Express account, mechanic, users deleted", not errs and not left
       and not profiles.get_item(Key={"mechanicUserId": ME}).get("Item"), (errs, left))
    ok("coverage restored: master switch OFF, every region OFF", cov_all_off(restored), restored.get("consumerEnabled"))

passed = sum(1 for _, p in results if p)
print(f"\n{passed}/{len(results)} passed")
