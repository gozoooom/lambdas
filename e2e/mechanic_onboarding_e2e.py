"""E2E for mobile-mechanic onboarding on DEV (CarsidoMechanicEngine:Dev + gateway h7g4lqgvof/dev).
Signed-in steps use the dev test mechanic; forfeit / first-job paths use throwaway profiles
written straight to DynamoDB and deleted at the end."""
import json, subprocess, sys, time, urllib.request, uuid, tempfile, os

REGION = "us-west-2"; POOL = "us-west-2_txbLud6fS"; CLIENT = "6g5tk0ac7jn2b6pm2dknp134ol"
BASE = "https://h7g4lqgvof.execute-api.us-west-2.amazonaws.com/dev"
USER = "authz-mech-1794984312@e2e.carsido.com"; PW = "Test1234!"; SHOP = "master-authz-test"
ENV = "dev"
results = []

def ok(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {str(detail)[:400]}"))

def aws(*args):
    r = subprocess.run(["aws", *args, "--region", REGION, "--output", "json"], capture_output=True, text=True)
    if r.returncode: raise RuntimeError(r.stderr)
    return json.loads(r.stdout) if r.stdout.strip() else None

def invoke(payload):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f: json.dump(payload, f); pf = f.name
    out = pf + ".out"
    subprocess.run(["aws", "lambda", "invoke", "--region", REGION, "--function-name", "CarsidoMechanicEngine:Dev",
                    "--cli-binary-format", "raw-in-base64-out", "--payload", f"file://{pf}", out], capture_output=True, check=True)
    d = json.load(open(out)); os.remove(pf); os.remove(out); return d

def token():
    r = aws("cognito-idp", "initiate-auth", "--client-id", CLIENT, "--auth-flow", "USER_AUTH",
            "--auth-parameters", f"USERNAME={USER},PREFERRED_CHALLENGE=PASSWORD,PASSWORD={PW}")
    return r["AuthenticationResult"]["IdToken"]

TOK = token()
def http(method, path, body=None, auth=True):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", **({"Authorization": TOK} if auth else {})})
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

def post(action, **kw): return http("POST", "/MechanicSettings", {"action": action, "masterMechanicId": SHOP, **kw})

def ddb_get(table, key):
    r = aws("dynamodb", "get-item", "--table-name", table, "--key", json.dumps(key))
    return r.get("Item") if r else None

# ── 0. reset the test mechanic's onboarding so the run is repeatable ─────────
claims = json.loads(__import__("base64").urlsafe_b64decode(TOK.split(".")[1] + "=="))
ME = claims["sub"]
prev = ddb_get(f"CarsidoMechanicProfile_{ENV}", {"mechanicUserId": {"S": ME}})
if prev and "activation" in prev:
    act = prev["activation"]["M"]
    if act.get("status", {}).get("S") in ("reserved", "earned"):
        aws("dynamodb", "update-item", "--table-name", f"CarsidoMechanicCounter_{ENV}", "--key", json.dumps({"counterKey": {"S": "activation#mobile-2027"}}),
            "--update-expression", "ADD held :m", "--expression-attribute-values", json.dumps({":m": {"N": "-1"}}))
    aws("dynamodb", "delete-item", "--table-name", f"ZoooomMechanicReward_{ENV}", "--key", json.dumps({"rewardId": {"S": f"mobile_activation#{ME}"}}))
aws("dynamodb", "update-item", "--table-name", f"CarsidoMechanicProfile_{ENV}", "--key", json.dumps({"mechanicUserId": {"S": ME}}),
    "--update-expression", "SET joinedAt = :now REMOVE kyc, kycSkippedAt, profilePhoto, photoOffer, verificationPhotoKey, activation, backgroundCheck, serviceState, serviceCountyFips, serviceCountyName, credentialsSkippedAt, complaints, lowestMechanicStars, hourlyRate",
    "--expression-attribute-values", json.dumps({":now": {"S": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()}}))  # simulate a fresh sign-up
creds = aws("dynamodb", "query", "--table-name", f"CarsidoMechanicCredential_{ENV}", "--key-condition-expression", "mechanicUserId = :m",
            "--expression-attribute-values", json.dumps({":m": {"S": ME}}))["Items"]
for c in creds:
    aws("dynamodb", "delete-item", "--table-name", f"CarsidoMechanicCredential_{ENV}", "--key", json.dumps({"mechanicUserId": c["mechanicUserId"], "credentialId": c["credentialId"]}))

# ── 1. public offer for the website counter ─────────────────────────────────
s, plans = http("GET", "/MechanicPlans", auth=False)
offer = plans.get("activationOffer")
ok("public /MechanicPlans has the $20 activation offer + spots left", s == 200 and offer and offer["amountUsd"] == 20 and offer["spotLimit"] == 50, plans)
spots0 = offer["spotsLeft"] if offer else None

# ── 2. guards ───────────────────────────────────────────────────────────────
s, r = http("POST", "/MechanicSettings", {"action": "set-service-area", "masterMechanicId": SHOP, "state": "CA"}, auth=False)
ok("no token -> 401", s == 401, (s, r))
s, r = http("POST", "/MechanicSettings", {"action": "set-service-area", "masterMechanicId": "someone-elses-shop", "state": "CA"})
ok("another shop -> 403", s == 403, (s, r))
s, r = post("set-service-area", state="ZZ")
ok("bad state -> 400", s == 400, (s, r))
s, r = post("set-service-area", state="CA", countyFips="48201")
ok("county not in state (Harris TX for CA) -> 400", s == 400, (s, r))

# ── 3. first step: service area -> profile + reserved spot ──────────────────
s, r = post("set-service-area", state="CA", countyFips="06075")
ob = r.get("onboarding", {})
ok("set-service-area CA / San Francisco -> 200", s == 200 and ob.get("serviceState") == "CA" and ob["serviceCounty"]["name"].startswith("San Francisco"), r)
ok("no ID check yet -> NO bonus spot reserved", ob.get("activation") is None and ob["kyc"]["status"] == "not_started", (ob.get("activation"), ob.get("kyc")))
ok("no ID check yet -> no job classes open (identity_check)", ob.get("eligibleClasses") == [] and ob["blocked"]["tow"]["reason"] == "identity_check", ob.get("blocked"))

# ── identity check through the shared KYC engine ──
s_, r = post("photo-upload-url", contentType="image/jpeg")
ok("profile photo refused before the ID check", s_ == 409 and r.get("error") == "identity_not_verified", r)
s_, r = post("kyc-start")
ok("kyc-start creates a real KYC session (ZoooomKycStart)", s_ == 200 and r.get("verificationId"), r)
VID = r.get("verificationId")
s_, r = post("kyc-upload", verificationId="not-mine", type="DL_FRONT", dataBase64="x" * 2000)
ok("upload to someone else's session refused", s_ == 409, r)
s_, r = post("kyc-run", verificationId=VID)
ok("kyc-run with nothing uploaded -> missing steps (ZoooomKycRun reached)", s_ == 400 and r.get("error") == "missing_steps", r)
s_, r = post("kyc-liveness", verificationId=VID)
ok("liveness session opens (Rekognition, via ZoooomKycRun)", s_ == 200 and r.get("livenessSessionId"), r)
s_, r = post("kyc-skip")
ok("skip is allowed; view says skipped", s_ == 200 and r["onboarding"]["kyc"]["status"] in ("skipped", "started"), r.get("onboarding", {}).get("kyc"))
# A live face scan cannot be automated: record the VERIFIED result the way kyc-run does.
aws("dynamodb", "update-item", "--table-name", f"CarsidoMechanicProfile_{ENV}", "--key", json.dumps({"mechanicUserId": {"S": ME}}),
    "--update-expression", "SET kyc = :k", "--expression-attribute-values", json.dumps({":k": {"M": {"status": {"S": "VERIFIED"}, "verificationId": {"S": VID},
    "name": {"M": {"first": {"S": "E2E"}, "last": {"S": "MECHANIC"}}}, "verifiedAt": {"S": "2026-12-24T00:00:00Z"}}}}))
s_, r = post("onboarding")
ob = r["onboarding"]
ok("ID verified -> $20 spot RESERVED (license state: earned at verified license)", (ob.get("activation") or {}).get("status") == "reserved"
   and ob["activation"]["howToEarn"] == "license_verified", ob.get("activation"))
ok("ID verified, no background check -> still no job classes", ob.get("eligibleClasses") == [] and ob["blocked"]["tow"]["reason"] == "background_check", ob.get("blocked"))
ok("badges: 'Not ASE certified yet' shown", any(b["id"] == "not_ase_yet" for b in ob.get("badges", [])), ob.get("badges"))
ok("level New", ob.get("level", {}).get("id") == "new", ob.get("level"))
rw = ddb_get(f"ZoooomMechanicReward_{ENV}", {"rewardId": {"S": f"mobile_activation#{ME}"}})
ok("reward row HELD (no Slack yet), $20, keyed to the mechanic", rw and rw["status"]["S"] == "HELD" and rw["amountUsd"]["N"] == "20", rw)
s, plans = http("GET", "/MechanicPlans", auth=False)
ok("website counter dropped by one", plans["activationOffer"]["spotsLeft"] == spots0 - 1, (spots0, plans["activationOffer"]))
s, r = post("onboarding")
s, plans = http("GET", "/MechanicPlans", auth=False)
ok("calling set-service-area again does not take a second spot", plans["activationOffer"]["spotsLeft"] == spots0 - 1, plans["activationOffer"])

# ── 4. local-average pricing (mechanic only) ────────────────────────────────
s, r = post("local-pricing")
ok("local average SF = $120 (BLS model), range shown", s == 200 and r["localAverage"]["hourlyRate"] == 120 and r["localAverage"]["typicalLow"] < 120 < r["localAverage"]["typicalHigh"], r)
ok("brakes default = 1.5h x $120 + $25 trip", r["services"]["brakes"]["totalBeforePartsUsd"] == 205.0, r["services"]["brakes"])
ok("jump start = flat $65, travel included", r["services"]["jump_start"]["kind"] == "flat" and r["services"]["jump_start"]["totalBeforePartsUsd"] == 65, r["services"]["jump_start"])
s, r = post("set-hourly-rate", hourlyRate=130)
ok("own rate $130 -> 8% above local average", s == 200 and r["compareToLocal"] == {"pct": 8, "direction": "above"}, r)
s, r = post("set-hourly-rate", hourlyRate=5)
ok("silly rate refused", s == 400, r)
s, r = post("local-pricing", state="CA", countyFips=None)
s, r = http("POST", "/MechanicSettings", {"action": "local-pricing", "masterMechanicId": SHOP, "state": "CA"})
ok("county list for CA = 58 counties with rates", s == 200 and len(r.get("counties", [])) == 58, (s, str(r)[:200]))
s, r = post("local-pricing", countyFips="36061")
ok("Manhattan = $115 (NYC override)", r["localAverage"]["hourlyRate"] == 115 and r["localAverage"]["adjustment"]["kind"] == "metro_override", r["localAverage"])

# ── 5. credential upload ────────────────────────────────────────────────────
s, up = post("credential-upload-url", contentType="application/pdf")
ok("presigned upload URL for a PDF", s == 200 and up["uploadUrl"].startswith("https://") and up["fileKey"].startswith(f"cred/{ME}/"), up)
s, bad = post("credential-upload-url", contentType="text/html")
ok("HTML upload refused", s == 400, bad)
pdf = b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"
req = urllib.request.Request(up["uploadUrl"], data=pdf, method="PUT", headers={"Content-Type": "application/pdf"})
with urllib.request.urlopen(req) as rr: ok("PUT the file to the private bucket", rr.status == 200)
s, r = post("add-credential", type="state_repair_registration", number="ARD-E2E-123", expiresAt="2028-06-30", fileKeys=[f"cred/someone-else/{uuid.uuid4()}.pdf"])
ok("someone else's file key refused", s == 400, r)
s, r = post("add-credential", type="state_repair_registration", number="ARD-E2E-123", expiresAt="2028-06-30")
ok("license without a file refused", s == 400, r)
s, r = post("add-credential", type="teleporter_license")
ok("unknown credential type refused", s == 400, r)
s, r = post("add-credential", type="state_repair_registration", number="ARD-E2E-123", expiresAt="2028-06-30", holderName="E2E Mechanic", fileKeys=[up["fileKey"]])
ok("BAR ARD added -> SUBMITTED (not counted until staff verify)", s == 201 and r["credential"]["status"] == "submitted", r)
cred_id = r.get("credential", {}).get("credentialId")
ob = r.get("onboarding", {})
ok("submitted license opens nothing", "repair" not in ob.get("eligibleClasses", []), ob.get("eligibleClasses"))
s, r = post("add-credential", type="ase", number="ASE-E2E", expiresAt="2029-01-01", aseAreas=["A5", "A8", "ZZ"], holderName="E. Mechanic", fileKeys=[up["fileKey"]])
ok("ASE added with areas (unknown area dropped); 'E. Mechanic' matches the ID by initial", s == 201 and r["credential"]["aseAreas"] == ["A5", "A8"] and r["credential"]["nameMatch"] is True, r)
ase_id = r.get("credential", {}).get("credentialId")
s, r = post("add-credential", type="epa609", number="EPA-E2E", holderName="John Doe", fileKeys=[up["fileKey"]])
ok("credential in someone else's name is flagged (nameMatch false)", s == 201 and r["credential"]["nameMatch"] is False, r)
other_id = r.get("credential", {}).get("credentialId")
s, r = post("add-credential", type="tow_license", number="T1", fileKeys=[up["fileKey"]])
ok("holder name is required", s == 400 and "holderName" in json.dumps(r), r)

# ── 6. background check (FCRA consent, staff/vendor result) ─────────────────
s, r = post("background-consent", signedName="E2E Mechanic", disclosureVersion="fcra-2026-12", agree=False)
ok("consent without agreeing refused", s == 400, r)
s, r = post("background-consent", signedName="E2E Mechanic", disclosureVersion="fcra-2026-12", agree=True)
ok("FCRA consent recorded", s == 200 and r["backgroundCheck"]["status"] == "consented", r)
r = invoke({"action": "staff-set-background", "mechanicUserId": ME, "status": "failed", "by": "staff:e2e"})
ok("cannot jump straight to failed (pre-adverse notice first)", "error" in r, r)
r = invoke({"action": "staff-set-background", "mechanicUserId": ME, "status": "clear", "by": "staff:e2e", "vendorRef": "e2e-report-1"})
ok("background clear -> tow, detailing, all roadside open; repair still closed", r.get("ok") and set(r["eligibleClasses"]) == {"tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery"}, r)
ok("activation still reserved, waiting for the verified license", (r.get("activation") or {}).get("waiting") == "license_verified", r.get("activation"))

# ── 7. staff review ─────────────────────────────────────────────────────────
q = invoke({"action": "staff-credential-queue"})
ok("all three credentials in the staff review queue", sum(1 for c in q.get("pending", []) if c["mechanicUserId"] == ME) == 3, q)
fu = invoke({"action": "staff-credential-file-url", "fileKey": up["fileKey"]})
with urllib.request.urlopen(fu["url"]) as rr: ok("staff can open the file by 5-minute link", rr.status == 200 and rr.read().startswith(b"%PDF"))
try:
    urllib.request.urlopen(f"https://carsido-mechanic-credentials-dev-754623618539.s3.us-west-2.amazonaws.com/{up['fileKey']}")
    ok("file is NOT public", False)
except urllib.error.HTTPError as e:
    ok("file is NOT public (403 without a signed link)", e.code == 403, e.code)
r = invoke({"action": "staff-review-credential", "mechanicUserId": ME, "credentialId": other_id, "decision": "verified", "by": "staff:e2e"})
ok("staff cannot verify a credential whose name does not match the ID", r.get("error") == "name_mismatch", r)
r = invoke({"action": "staff-review-credential", "mechanicUserId": ME, "credentialId": other_id, "decision": "verified", "by": "staff:e2e", "overrideNameMatch": True, "note": "e2e: legal name change on file"})
ok("...unless they override with a note", r.get("ok") is True, r)
q2 = invoke({"action": "staff-credential-queue"})
mine_q = [c for c in q2.get("pending", []) if c["mechanicUserId"] == ME]
ok("staff queue shows the verified ID name next to each credential", mine_q and mine_q[0]["owner"]["idName"] == {"first": "E2E", "last": "MECHANIC"}, mine_q[:1])
s_, r_ = post("remove-credential", credentialId=other_id)
ok("mechanic can remove a credential (keeps the A/C check below honest)", s_ == 200, r_)
r = invoke({"action": "staff-review-credential", "mechanicUserId": ME, "credentialId": ase_id, "decision": "rejected", "by": "staff:e2e"})
ok("reject without a reason refused", "error" in r, r)
r = invoke({"action": "staff-review-credential", "mechanicUserId": ME, "credentialId": ase_id, "decision": "verified", "by": "staff:e2e", "lookupChecked": "https://www.ase.com/"})
ok("ASE verified -> brakes + diagnostics capabilities verified", r.get("ok") and set(r["capabilitiesVerified"]) == {"brakes", "diagnostics"}, r)
ok("CA: ASE alone still does not open repair", "repair" not in (r.get("eligibleClasses") or []), r.get("eligibleClasses"))
r = invoke({"action": "staff-review-credential", "mechanicUserId": ME, "credentialId": cred_id, "decision": "verified", "by": "staff:e2e", "lookupChecked": "https://search.dca.ca.gov/"})
ok("BAR ARD verified -> repair open", r.get("ok") and "repair" in r["eligibleClasses"], r)
ok("activation EARNED at once (license_verified)", (r.get("activation") or {}).get("earned") is True and r["activation"]["trigger"] == "license_verified", r.get("activation"))
rw = ddb_get(f"ZoooomMechanicReward_{ENV}", {"rewardId": {"S": f"mobile_activation#{ME}"}})
ok("reward row -> PENDING_ISSUE (this is what posts 'issue the Tremendous card' to Slack)", rw and rw["status"]["S"] == "PENDING_ISSUE" and "Send right away" in rw["reason"]["S"], rw)
ok("level Verified", r.get("level") == "verified", r)

s, g = http("GET", f"/MechanicSettings?masterMechanicId={SHOP}")
ob = g.get("onboarding") or {}
ids = [b["id"] for b in ob.get("badges", [])]
ok("GET settings: badges ASE (A5,A8) + BAR registered + background checked; no 'not ASE yet'",
   "ase" in ids and "state_repair_registration" in ids and "background_checked" in ids and "not_ase_yet" not in ids, ob.get("badges"))
ok("GET settings: activation earned, profile carries level + classes", (ob.get("activation") or {}).get("status") == "earned" and g["profile"]["level"] == "verified" and "repair" in g["profile"]["eligibleClasses"], (ob.get("activation"), g.get("profile", {}).get("level")))
ok("mechanic view never exposes file keys", "fileKeys" not in json.dumps(ob.get("credentials")), ob.get("credentials"))

# ── 7b. profile photo: checked against the ID face ──────────────────────────
import struct, zlib
def png(w=64, h=64):
    raw = b"".join(b"\x00" + b"\x80\x90\xa0" * w for _ in range(h))
    ch = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + ch(b"IDAT", zlib.compress(raw)) + ch(b"IEND", b"")
s, pu = post("photo-upload-url", contentType="image/png")
ok("photo upload URL after the ID check", s == 200 and pu["fileKey"].startswith(f"photo/{ME}/"), pu)
with urllib.request.urlopen(urllib.request.Request(pu["uploadUrl"], data=png(), method="PUT", headers={"Content-Type": "image/png"})) as rr: pass
s, r = post("photo-submit", fileKey=pu["fileKey"], source="upload")
ok("a photo with no face is refused (Rekognition checked it)", s == 200 and r["profilePhoto"] == {"status": "rejected", "reason": "no_face"}, r)
s, r = post("photo-submit", fileKey=f"photo/someone-else/x.png", source="upload")
ok("someone else's photo key refused", s == 400, r)
s, r = post("photo-use-verification", accept=True)
ok("no verification photo kept (no real liveness in e2e) -> clear 409", s == 409 and r.get("error") == "no_verification_photo", r)

# ── 8. matching respects the state-law gate ─────────────────────────────────
from datetime import datetime, timedelta, timezone
start = (datetime.now(timezone.utc) + timedelta(days=1)).replace(hour=18, minute=0, second=0, microsecond=0)
def match(service):
    return invoke({"action": "match", "request": {"serviceType": service, "location": {"lat": 37.7599, "lng": -122.4148},
                   "windowStart": start.isoformat(), "windowEnd": (start + timedelta(hours=3)).isoformat()}})
m = match("ac_recharge")
rej = [x for x in m.get("rejected", []) if x["mechanicUserId"] == ME]
ok("A/C job: rejected for this mechanic as not_eligible_in_state (no EPA 609)", rej and rej[0]["reason"] == "not_eligible_in_state", m)
m = match("brakes")
rej = [x for x in m.get("rejected", []) if x["mechanicUserId"] == ME]
ok("brakes job: NOT blocked by the state gate any more", not rej or rej[0]["reason"] != "not_eligible_in_state", rej)

# ── 9. throwaway profiles: forfeit + first-paid-job paths ───────────────────
def fake(id_, state, extra=None):
    item = {"mechanicUserId": {"S": id_}, "masterMechanicId": {"S": "e2e-fake-shop"}, "joinedAt": {"S": datetime.now(timezone.utc).isoformat()},
            "standing": {"S": "active"}, "takingJobs": {"BOOL": False}, "serviceState": {"S": state}, "contactName": {"S": "E2E Fake"},
            "kyc": {"M": {"status": {"S": "VERIFIED"}, "name": {"M": {"first": {"S": "E2E"}, "last": {"S": "FAKE"}}}}}}
    item.update(extra or {})
    aws("dynamodb", "put-item", "--table-name", f"CarsidoMechanicProfile_{ENV}", "--item", json.dumps(item))
F1, F2 = f"e2e-onb-forfeit-{uuid.uuid4().hex[:6]}", f"e2e-onb-firstjob-{uuid.uuid4().hex[:6]}"
fake(F1, "OH")
v = invoke({"action": "onboarding-view", "mechanicUserId": F1})
ok("Ohio sign-up reserves a spot, earned at first paid job", v.get("activation", {}).get("status") == "reserved" and v["activation"]["howToEarn"] == "first_paid_job", v.get("activation"))
s, plans = http("GET", "/MechanicPlans", auth=False); left_before = plans["activationOffer"]["spotsLeft"]
r = invoke({"action": "staff-flag-complaint", "mechanicUserId": F1, "kind": "fraud", "by": "staff:e2e", "note": "e2e"})
ok("fraud complaint -> reserved bonus FORFEITED", (r.get("activation") or {}).get("forfeited") is True, r)
rw = ddb_get(f"ZoooomMechanicReward_{ENV}", {"rewardId": {"S": f"mobile_activation#{F1}"}})
ok("forfeited reward row -> VOID", rw and rw["status"]["S"] == "VOID", rw)
s, plans = http("GET", "/MechanicPlans", auth=False)
ok("forfeited spot goes back to the pool", plans["activationOffer"]["spotsLeft"] == left_before + 1, (left_before, plans["activationOffer"]))

fake(F2, "OH", {"backgroundCheck": {"M": {"status": {"S": "clear"}, "consentAt": {"S": "2026-12-23T00:00:00Z"}}}})
v = invoke({"action": "onboarding-view", "mechanicUserId": F2})
ok("Ohio, background clear, no job yet: reserved, waiting first_paid_job", v["activation"]["status"] == "reserved" and v["activation"]["waitingFor"] == "first_paid_job", v["activation"])
ok("Ohio, no credentials: roadside/tow/detailing only", set(v["eligibleClasses"]) == {"tow", "detailing", "roadside_basic", "roadside_tire", "roadside_battery"}, v["eligibleClasses"])
aws("dynamodb", "update-item", "--table-name", f"CarsidoMechanicProfile_{ENV}", "--key", json.dumps({"mechanicUserId": {"S": F2}}),
    "--update-expression", "SET statCompleted = :one", "--expression-attribute-values", json.dumps({":one": {"N": "1"}}))
v = invoke({"action": "onboarding-view", "mechanicUserId": F2})
ok("first paid job completed -> EARNED", v["activation"]["status"] == "earned", v["activation"])
rw = ddb_get(f"ZoooomMechanicReward_{ENV}", {"rewardId": {"S": f"mobile_activation#{F2}"}})
ok("reward PENDING_ISSUE with first-job reason", rw and rw["status"]["S"] == "PENDING_ISSUE" and "first paid job" in rw["reason"]["S"], rw)

# ── 10. spot limit + config guard ───────────────────────────────────────────
cur = invoke({"action": "config-get", "key": "activation"})
counter = ddb_get(f"CarsidoMechanicCounter_{ENV}", {"counterKey": {"S": "activation#mobile-2027"}})
held = int(counter["held"]["N"])
lim = invoke({"action": "config-put", "key": "activation", "value": {**cur["value"], "spotLimit": held}, "changedBy": "e2e", "note": "e2e: full", "expectVersion": cur["version"]})
F3 = f"e2e-onb-full-{uuid.uuid4().hex[:6]}"; fake(F3, "OH")
time.sleep(31)  # config cache is 30 s
v = invoke({"action": "onboarding-view", "mechanicUserId": F3})
ok("no spots left -> not reserved (first 50 rule)", (v.get("activation") or {}).get("status") == "not_eligible", v.get("activation"))
back = invoke({"action": "config-put", "key": "activation", "value": cur["value"], "changedBy": "e2e", "note": "e2e: restore", "expectVersion": lim["version"]})
ok("config restored", back.get("version") == lim["version"] + 1, back)
bad = invoke({"action": "config-put", "key": "stateRules", "value": {"defaultRule": {}, "backgroundCheckRequiredFor": [], "states": {"CA": {"group": "B", "licenseState": True, "classes": {"repair": {}}}}}, "changedBy": "e2e"})
ok("broken state rule refused (license state without a license rule)", bad.get("error") == "invalid_config", bad)

# ── cleanup throwaways ──────────────────────────────────────────────────────
for f in (F1, F2, F3):
    aws("dynamodb", "delete-item", "--table-name", f"CarsidoMechanicProfile_{ENV}", "--key", json.dumps({"mechanicUserId": {"S": f}}))
    aws("dynamodb", "delete-item", "--table-name", f"ZoooomMechanicReward_{ENV}", "--key", json.dumps({"rewardId": {"S": f"mobile_activation#{f}"}}))
# F2 earned a spot; give it back so dev's counter only counts the test mechanic.
aws("dynamodb", "update-item", "--table-name", f"CarsidoMechanicCounter_{ENV}", "--key", json.dumps({"counterKey": {"S": "activation#mobile-2027"}}),
    "--update-expression", "ADD held :m", "--expression-attribute-values", json.dumps({":m": {"N": "-1"}}))

p = sum(1 for _, x in results if x); print(f"\n{p}/{len(results)} passed")
sys.exit(0 if p == len(results) else 1)
