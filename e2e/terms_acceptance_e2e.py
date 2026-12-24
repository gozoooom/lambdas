"""E2E for versioned terms acceptance (CarsidoTermsAcceptance) on DEV ONLY.

Gateway h7g4lqgvof/dev:  GET /TermsStatus, POST /TermsAccept (customer authorizer)
                         GET /MechanicTermsStatus, POST /MechanicTermsAccept (mechanic authorizer)
Customer: a throwaway user in the customer dev pool (us-west-2_YbCcOFoOH, @e2e.carsido.com).
Mechanic: the dev test mechanic (authz-mech); only rows this run writes are removed.

Covers: 401 without a token, cross-pool tokens refused, status before/after, the exact log row
(version, documentType, ISO UTC acceptedAt, ip, userAgent, appSurface, locale, source), idempotent
repeat, stale version refused, a config version bump forcing re-acceptance, and the mechanic side.

Clean-up: deletes the throwaway user, every acceptance row it wrote, and the config versions it
added (so the newest config is the one found at the start). Needs boto3 + the default AWS profile.

  python3 e2e/terms_acceptance_e2e.py
"""
import base64, json, re, sys, time, urllib.error, urllib.request, uuid
import boto3
from boto3.dynamodb.conditions import Key

REGION = "us-west-2"; ENV = "dev"
BASE = "https://h7g4lqgvof.execute-api.us-west-2.amazonaws.com/dev"
CUST_POOL = "us-west-2_YbCcOFoOH"; CUST_CLIENT = "27obdesaqia89r76l4ui9ae912"
MECH_CLIENT = "6g5tk0ac7jn2b6pm2dknp134ol"; MECH_USER = "authz-mech-1794984312@e2e.carsido.com"; MECH_PW = "Test1234!"
TABLE = f"CarsidoTermsAcceptance_{ENV}"
CONFIG_WAIT = 35  # the lambda caches config for 30 s per container

ddb = boto3.resource("dynamodb", region_name=REGION).Table(TABLE)
cog = boto3.client("cognito-idp", region_name=REGION)
results = []

def ok(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {str(detail)[:600]}"))

def http(method, path, body=None, tok=None, headers=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", **({"Authorization": tok} if tok else {}), **(headers or {})})
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        raw = e.read() or b"{}"
        try: return e.code, json.loads(raw)
        except Exception: return e.code, {"raw": raw.decode()[:200]}

def sub_of(tok): return json.loads(base64.urlsafe_b64decode(tok.split(".")[1] + "=="))["sub"]

def rows(subject):
    return ddb.query(KeyConditionExpression=Key("subject").eq(subject), ScanIndexForward=False).get("Items", [])

def config_rows():
    return ddb.query(KeyConditionExpression=Key("subject").eq("config#terms") & Key("sk").begins_with("v#"), ScanIndexForward=False).get("Items", [])

def put_config(value, note):
    cur = config_rows()[0]
    v = int(cur["version"]) + 1
    ddb.put_item(Item={"subject": "config#terms", "sk": f"v#{v:010d}", "version": v, "value": value,
                       "changedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()), "changedBy": "staff:e2e-terms", "note": note},
                 ConditionExpression="attribute_not_exists(subject)")
    return v

TS = int(time.time())
email = f"e2e-terms-{TS}@e2e.carsido.com"
user_made = False
config_before = config_rows()
added_config = []
mech_sub = None
mech_rows_before = set()

try:
    ok("config seeded", bool(config_before), "run lib/terms-config.py seed first")
    CFG0 = json.loads(json.dumps(config_before[0]["value"], default=str))
    CV = CFG0["customer"][0]["version"]; MV = CFG0["mechanic"][0]["version"]

    pw = "Terms-e2e-" + uuid.uuid4().hex[:8] + "A1!"
    cog.admin_create_user(UserPoolId=CUST_POOL, Username=email, MessageAction="SUPPRESS",
                          UserAttributes=[{"Name": "email", "Value": email}, {"Name": "email_verified", "Value": "true"},
                                          {"Name": "given_name", "Value": "Terry"}, {"Name": "family_name", "Value": "Tester"}])
    user_made = True
    cog.admin_set_user_password(UserPoolId=CUST_POOL, Username=email, Password=pw, Permanent=True)
    CTOK = cog.initiate_auth(ClientId=CUST_CLIENT, AuthFlow="USER_PASSWORD_AUTH", AuthParameters={"USERNAME": email, "PASSWORD": pw})["AuthenticationResult"]["IdToken"]
    C = sub_of(CTOK)
    MTOK = cog.initiate_auth(ClientId=MECH_CLIENT, AuthFlow="USER_AUTH", AuthParameters={"USERNAME": MECH_USER, "PREFERRED_CHALLENGE": "PASSWORD", "PASSWORD": MECH_PW})["AuthenticationResult"]["IdToken"]
    mech_sub = sub_of(MTOK)
    mech_rows_before = {r["sk"] for r in rows(f"mechanic#{mech_sub}")}

    # ── auth ────────────────────────────────────────────────────────────────
    s, _ = http("GET", "/TermsStatus"); ok("customer status needs a token (401)", s == 401, s)
    s, _ = http("POST", "/MechanicTermsAccept", {}); ok("mechanic accept needs a token (401)", s == 401, s)
    s, r = http("GET", "/TermsStatus", tok=MTOK); ok("mechanic token refused on customer route", s in (401, 403), (s, r))
    s, r = http("GET", "/MechanicTermsStatus", tok=CTOK); ok("customer token refused on mechanic route", s in (401, 403), (s, r))

    # ── customer: before ────────────────────────────────────────────────────
    s, r = http("GET", "/TermsStatus", tok=CTOK)
    ok("status before: 200, not accepted", s == 200 and r.get("accepted") is False, (s, r))
    req = (r.get("required") or [{}])[0]
    ok("status lists customer-terms at the configured version + url", req.get("documentType") == "customer-terms" and req.get("version") == CV and req.get("url", "").startswith("https://"), r)
    ok("status marks the document as a draft", req.get("draft") is True, req)
    ok("status before: no acceptances", r.get("acceptances") == [], r)

    # ── customer: accept ────────────────────────────────────────────────────
    s, r = http("POST", "/TermsAccept", {"documentType": "customer-terms", "version": "1999-old"}, CTOK)
    ok("stale version refused (409 version_not_current)", s == 409 and r.get("currentVersion") == CV, (s, r))
    s, r = http("POST", "/TermsAccept", {"documentType": "privacy", "version": CV}, CTOK)
    ok("unknown document refused (400)", s == 400 and r.get("error") == "unknown_document_type", (s, r))
    t0 = time.time()
    s, r = http("POST", "/TermsAccept", {"documentType": "customer-terms", "version": CV, "appSurface": "web", "locale": "en-US",
                                         "acceptedAt": "1999-01-01T00:00:00Z", "userSub": "someone-else"}, CTOK,
                {"User-Agent": "terms-e2e/1.0"})
    ok("accept: 201 and status accepted", s == 201 and r.get("status", {}).get("accepted") is True, (s, r))
    log = rows(f"customer#{C}")
    ok("exactly one log row", len(log) == 1, log)
    row = log[0] if log else {}
    ok("row: documentType + version", row.get("documentType") == "customer-terms" and row.get("version") == CV, row)
    ok("row: acceptedAt is server ISO UTC (not the body's)", bool(re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$", row.get("acceptedAt", ""))) and not row.get("acceptedAt", "").startswith("1999"), row.get("acceptedAt"))
    ok("row: sk = acceptedAt#doc@version", row.get("sk") == f"{row.get('acceptedAt')}#customer-terms@{CV}", row.get("sk"))
    ok("row: who = the token's sub, not the body", row.get("userSub") == C and row.get("email") == email, row)
    ok("row: ip from requestContext", bool(re.match(r"^[0-9a-fA-F.:]+$", str(row.get("ip") or ""))) and row.get("ipReportedBy") == "gateway", row)
    ok("row: userAgent", row.get("userAgent") == "terms-e2e/1.0", row.get("userAgent"))
    ok("row: appSurface/locale/source/env", (row.get("appSurface"), row.get("locale"), row.get("source"), row.get("env")) == ("web", "en-US", "gate", "dev"), row)
    s, r = http("GET", "/TermsStatus", tok=CTOK)
    ok("status after: accepted, acceptance listed", s == 200 and r.get("accepted") is True and r.get("acceptances", [{}])[0].get("version") == CV, r)
    s, r = http("POST", "/TermsAccept", {"documentType": "customer-terms", "version": CV}, CTOK)
    ok("repeat accept is idempotent (200, no new row)", s == 200 and r.get("idempotent") is True and len(rows(f"customer#{C}")) == 1, (s, r))

    # ── version bump forces re-accept ───────────────────────────────────────
    bumped = json.loads(json.dumps(CFG0)); NEWV = f"e2e-{TS}"
    bumped["customer"][0]["version"] = NEWV
    added_config.append(put_config(bumped, "e2e: bump customer-terms"))
    time.sleep(CONFIG_WAIT)
    s, r = http("GET", "/TermsStatus", tok=CTOK)
    ok("after bump: not accepted, new version required", s == 200 and r.get("accepted") is False and r["required"][0]["version"] == NEWV, r)
    ok("after bump: old acceptance still shown", r.get("acceptances", [{}])[0].get("version") == CV, r)
    s, r = http("POST", "/TermsAccept", {"documentType": "customer-terms", "version": CV}, CTOK)
    ok("after bump: old version refused", s == 409 and r.get("currentVersion") == NEWV, (s, r))
    s, r = http("POST", "/TermsAccept", {"documentType": "customer-terms", "version": NEWV, "source": "gate"}, CTOK)
    ok("after bump: new version accepted", s == 201 and r["status"]["accepted"] is True, (s, r))
    log = rows(f"customer#{C}")
    ok("log now has 2 rows, newest = new version", len(log) == 2 and log[0]["version"] == NEWV and log[1]["version"] == CV, [(x["sk"]) for x in log])

    # ── mechanic side ───────────────────────────────────────────────────────
    s, r = http("GET", "/MechanicTermsStatus", tok=MTOK)
    already = r.get("accepted") is True
    ok("mechanic status: mechanic-terms required", s == 200 and r["required"][0]["documentType"] == "mechanic-terms" and r["required"][0]["version"] == MV, r)
    s, r = http("POST", "/MechanicTermsAccept", {"documentType": "customer-terms", "version": NEWV}, MTOK)
    ok("mechanic cannot accept the customer document", s == 400, (s, r))
    s, r = http("POST", "/MechanicTermsAccept", {"documentType": "mechanic-terms", "version": MV, "appSurface": "ios", "locale": "en"}, MTOK)
    ok("mechanic accept (201, or 200 if already accepted)", (s == 201) or (already and s == 200), (s, r))
    s, r = http("GET", "/MechanicTermsStatus", tok=MTOK)
    ok("mechanic status after: accepted", r.get("accepted") is True, r)
    new_mech = [x for x in rows(f"mechanic#{mech_sub}") if x["sk"] not in mech_rows_before]
    if not already:
        ok("mechanic row: ios surface, mechanic side", len(new_mech) == 1 and new_mech[0]["appSurface"] == "ios" and new_mech[0]["side"] == "mechanic", new_mech)
    s, r = http("GET", "/TermsStatus", tok=CTOK)
    ok("customer status unaffected by mechanic acceptance", r.get("accepted") is True, r)
finally:
    # ── clean up ────────────────────────────────────────────────────────────
    try:
        for v in added_config:
            ddb.delete_item(Key={"subject": "config#terms", "sk": f"v#{v:010d}"})
        top = config_rows()[0]
        ok("clean-up: newest config is the one found at start", int(top["version"]) == int(config_before[0]["version"]), top.get("version"))
    except Exception as e:
        ok("clean-up config", False, e)
    try:
        if user_made:
            C2 = None
            try: C2 = C
            except NameError: pass
            if C2:
                for x in rows(f"customer#{C2}"): ddb.delete_item(Key={"subject": x["subject"], "sk": x["sk"]})
            cog.admin_delete_user(UserPoolId=CUST_POOL, Username=email)
        if mech_sub:
            for x in rows(f"mechanic#{mech_sub}"):
                if x["sk"] not in mech_rows_before: ddb.delete_item(Key={"subject": x["subject"], "sk": x["sk"]})
        ok("clean-up: throwaway user + its rows removed; mechanic rows back to start",
           (not mech_sub or {r["sk"] for r in rows(f"mechanic#{mech_sub}")} == mech_rows_before))
    except Exception as e:
        ok("clean-up rows", False, e)

passed = sum(1 for _, p in results if p)
print(f"\n{passed}/{len(results)} passed")
sys.exit(0 if passed == len(results) else 1)
