"""E2E for consumer service coverage on DEV or STAGING (E2E_ENV=staging; prod refused).

Public:  GET/POST /ServiceCoverage on the mechanic gateway h7g4lqgvof/dev (CarsidoMechanicEngine:Dev).
Staff:   ZoooomInternalServiceCoverage on the internal API 0ntan6ver9/dev (ZoooomInternalStaffAuth).

The staff SAVE path is driven by invoking ZoooomInternalServiceCoverage:Dev with the same event the
gateway builds after ZoooomInternalStaffAuth (verified claims of a dev staff-pool id token), so no
staff account is needed; the gateway itself is checked for 401 without a token and 200 on OPTIONS.
Set STAFF_ID_TOKEN (a dev staff-pool id token) to also run GET /service-coverage through the gateway.

Leaves coverage exactly as found (restored as a new version, all OFF on a fresh dev) and deletes
its waitlist rows."""
import json, os, subprocess, sys, tempfile, time, urllib.request, uuid

REGION = "us-west-2"
# E2E_ENV=dev (default) | staging. NEVER prod: this test switches regions ON. Prod gets read-only checks only.
ENV = os.environ.get("E2E_ENV", "dev").lower()
ENVS = {
    "dev":     {"alias": "Dev",     "public": "https://h7g4lqgvof.execute-api.us-west-2.amazonaws.com/dev/ServiceCoverage",
                "staff_api": "https://0ntan6ver9.execute-api.us-west-2.amazonaws.com/dev", "pool": "us-west-2_TXqy6UVpM"},
    "staging": {"alias": "Staging", "public": "https://h7g4lqgvof.execute-api.us-west-2.amazonaws.com/staging/ServiceCoverage",
                "staff_api": "https://hmrs6qv2aj.execute-api.us-west-2.amazonaws.com/staging", "pool": "us-west-2_dlLUWVauL"},
}
if ENV not in ENVS:
    sys.exit(f"E2E_ENV must be dev or staging (got {ENV!r}); this test flips coverage ON and must never run against prod")
E = ENVS[ENV]
ALIAS = E["alias"]
PUBLIC = E["public"]
STAFF_API = E["staff_api"]
STAFF_POOL = E["pool"]
STAFF_EMAIL = "e2e-service-coverage@e2e.carsido.com"
WAITLIST = f"CarsidoServiceWaitlist_{ENV}"
OTHER_WAITLISTS = [f"CarsidoServiceWaitlist_{e}" for e in ("dev", "staging", "prod") if e != ENV]
print(f"service coverage e2e against {ENV.upper()}")
results = []

def ok(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {str(detail)[:500]}"))

def aws(*args):
    r = subprocess.run(["aws", *args, "--region", REGION, "--output", "json"], capture_output=True, text=True)
    if r.returncode: raise RuntimeError(r.stderr)
    return json.loads(r.stdout) if r.stdout.strip() else None

def invoke(fn, payload):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f: json.dump(payload, f); pf = f.name
    out = pf + ".out"
    subprocess.run(["aws", "lambda", "invoke", "--region", REGION, "--function-name", fn, "--cli-binary-format", "raw-in-base64-out",
                    "--payload", f"file://{pf}", out], capture_output=True, check=True)
    d = json.load(open(out)); os.remove(pf); os.remove(out); return d

def engine(payload): return invoke(f"CarsidoMechanicEngine:{ALIAS}", payload)

def staff(method, resource, query=None, body=None):
    """The event API Gateway hands the staff lambda after ZoooomInternalStaffAuth verified the token."""
    ev = {"httpMethod": method, "resource": resource, "path": resource, "queryStringParameters": query,
          "body": json.dumps(body) if body is not None else None,
          "requestContext": {"authorizer": {"claims": {"iss": f"https://cognito-idp.{REGION}.amazonaws.com/{STAFF_POOL}",
                                                        "token_use": "id", "email": STAFF_EMAIL, "sub": "e2e-staff"}}}}
    r = invoke(f"ZoooomInternalServiceCoverage:{ALIAS}", ev)
    return r["statusCode"], json.loads(r["body"] or "{}")

def http(method, url, body=None, headers=None):
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read() or b"{}"), dict(r.headers)
    except urllib.error.HTTPError as e:
        raw = e.read() or b"{}"
        try: return e.code, json.loads(raw), dict(e.headers)
        except ValueError: return e.code, {"raw": raw.decode()[:200]}, dict(e.headers)

def check(zip_): return http("GET", f"{PUBLIC}?zip={zip_}")[1]

def until(fn, cond, secs=45):
    """The engine caches config for 30 s per warm container; poll past it."""
    end = time.time() + secs
    while True:
        v = fn()
        if cond(v) or time.time() > end: return v
        time.sleep(3)

ZIPS = ["94107", "90012", "92101", "95814", "93721", "89101", "00000"]

# ── 0. snapshot ─────────────────────────────────────────────────────────────
s, live = staff("GET", "/service-coverage")
ok("staff GET /service-coverage -> value, version, counties, waitlist", s == 200 and live.get("version") and "regions" in live.get("value", {})
   and live["counties"].get("06075") == ["CA", "San Francisco County", "41860"] and isinstance(live.get("waitlist"), dict), (s, str(live)[:300]))
ORIGINAL = live["value"]; V0 = live["version"]
ok("staff GET carries changedBy + changedAt", live.get("changedBy") and live.get("changedAt"), live.get("changedBy"))
all_off = {**ORIGINAL, "consumerEnabled": False, "regions": [{k: v for k, v in r.items() if k not in ("enabledAt", "enabledBy")} | {"enabled": False} for r in ORIGINAL["regions"]]}
if ORIGINAL.get("consumerEnabled") or any(r.get("enabled") for r in ORIGINAL["regions"]):
    s, r = staff("POST", "/service-coverage", body={"action": "save", "value": all_off, "expectVersion": V0, "note": "e2e: start from all OFF"})
    ok("pre-step: switch everything OFF", s == 200, r); V0 = r.get("version", V0)

# ── 1. all OFF ──────────────────────────────────────────────────────────────
s, r, h = http("GET", PUBLIC)
ok("public GET (no zip) -> {launched:false}, cached 60 s", s == 200 and r == {"launched": False} and "max-age=60" in h.get("Cache-Control", h.get("cache-control", "")), (s, r, h))
offs = until(lambda: {z: check(z) for z in ZIPS}, lambda m: all(m[z].get("reason") == "not_launched" for z in ZIPS[:-1]))
for z in ZIPS[:-1]:
    ok(f"all OFF: {z} -> not_launched", offs[z] == {"zip": z, "available": False, "reason": "not_launched"}, offs[z])
ok("00000 -> unknown_zip", offs["00000"] == {"zip": "00000", "available": False, "reason": "unknown_zip"}, offs["00000"])
s, r, _ = http("GET", f"{PUBLIC}?zip=941")
ok("malformed zip -> 400", s == 400, (s, r))
s, _, h = http("OPTIONS", PUBLIC)
ok("public OPTIONS -> 200 + CORS *", s == 200 and (h.get("Access-Control-Allow-Origin") or h.get("access-control-allow-origin")) == "*", (s, h))

# ── 2. staff turns on the master + Bay Area ─────────────────────────────────
bay_on = json.loads(json.dumps(all_off)); bay_on["consumerEnabled"] = True
for reg in bay_on["regions"]:
    if reg["id"] == "ca-bay-area": reg["enabled"] = True
s, r = staff("POST", "/service-coverage", body={"action": "save", "value": bay_on, "expectVersion": V0, "note": "e2e: Bay Area on", "changedBy": "staff:forged"})
ok("staff save (master + ca-bay-area ON) -> new version", s == 200 and r.get("version") == V0 + 1, (s, r))
V1 = r.get("version")
s, g = staff("GET", "/service-coverage")
bay = next((x for x in g["value"]["regions"] if x["id"] == "ca-bay-area"), {})
ok("saved: changedBy = staff email from the token (not the body)", g.get("changedBy") == f"staff:{STAFF_EMAIL}", g.get("changedBy"))
ok("saved: enabledAt/enabledBy stamped by the server", bay.get("enabled") and bay.get("enabledBy") == f"staff:{STAFF_EMAIL}" and bay.get("enabledAt"), bay)

s, r = staff("GET", "/service-coverage/check", query={"zip": "94107"})
ok("staff check 94107 -> available, Bay Area (fresh)", s == 200 and r == {"zip": "94107", "state": "CA", "available": True, "regionId": "ca-bay-area", "regionName": "Bay Area"}, (s, r))
sf = until(lambda: check("94107"), lambda v: v.get("available") is True)
ok("public 94107 (SF) -> available, ca-bay-area", sf == {"zip": "94107", "state": "CA", "available": True, "regionId": "ca-bay-area", "regionName": "Bay Area"}, sf)
expect = {"90012": ("CA", "ca-la-oc"), "92101": ("CA", "ca-san-diego"), "95814": ("CA", "ca-sacramento"), "93721": ("CA", "ca-rest"), "89101": ("NV", "nv")}
for z, (st, rid) in expect.items():
    v = check(z)
    ok(f"public {z} -> not_in_area, {rid}", v.get("available") is False and v.get("reason") == "not_in_area" and v.get("state") == st and v.get("regionId") == rid, v)
ok("public 00000 -> unknown_zip", check("00000").get("reason") == "unknown_zip")
ok("public GET (no zip) -> {launched:true}", until(lambda: http("GET", PUBLIC)[1], lambda v: v.get("launched") is True) == {"launched": True})

# ── 3. guards on save ───────────────────────────────────────────────────────
s, r = staff("POST", "/service-coverage", body={"action": "save", "value": bay_on, "expectVersion": V0, "note": "e2e: stale"})
ok("stale expectVersion -> 409 version_conflict", s == 409 and r.get("error") == "version_conflict", (s, r))
bad = json.loads(json.dumps(bay_on))
next(x for x in bad["regions"] if x["id"] == "ca-la-oc")["counties"].append("06075")
s, r = staff("POST", "/service-coverage", body={"action": "save", "value": bad, "expectVersion": V1})
ok("county in two metros -> 400 {error, details}", s == 400 and r.get("error") == "invalid_config" and any("06075" in d for d in r.get("details", [])), (s, r))
bad2 = json.loads(json.dumps(bay_on)); bad2["regions"].append({"id": "ca", "state": "CA", "type": "state", "name": "California", "enabled": False})
s, r = staff("POST", "/service-coverage", body={"action": "save", "value": bad2, "expectVersion": V1})
ok("state split + whole-state at once -> 400", s == 400 and any(d.startswith("CA:") for d in r.get("details", [])), (s, r))
s, r = staff("POST", "/service-coverage", body={"action": "publish", "value": bay_on, "expectVersion": V1})
ok("unknown staff action -> 400", s == 400, (s, r))

# ── 4. waitlist ─────────────────────────────────────────────────────────────
tag = uuid.uuid4().hex[:8]
email = f"e2e+cov-{tag}@e2e.carsido.com"
s, r, _ = http("POST", PUBLIC, {"zip": "89101", "email": email})
ok("waitlist POST -> {ok:true}", s == 200 and r == {"ok": True}, (s, r))
s, r, _ = http("POST", PUBLIC, {"zip": "89101", "email": email.upper()})
ok("waitlist POST again (same zip+email, any case) -> ok, idempotent", s == 200 and r == {"ok": True}, (s, r))
row = aws("dynamodb", "get-item", "--table-name", WAITLIST, "--key", json.dumps({"zip": {"S": "89101"}, "email": {"S": email}})).get("Item", {})
ok("waitlist row: regionId nv, consent version, createdAt", row.get("regionId", {}).get("S") == "nv" and row.get("consentVersion", {}).get("S") == "notify-v1" and row.get("createdAt"), row)
for other in OTHER_WAITLISTS:  # two-sided: the opt-in landed in THIS env's table and in no other
    try:
        hit = (aws("dynamodb", "get-item", "--table-name", other, "--key", json.dumps({"zip": {"S": "89101"}, "email": {"S": email}})) or {}).get("Item")
    except RuntimeError as e:
        hit = None if "ResourceNotFoundException" in str(e) else str(e)
    ok(f"waitlist row absent from {other}", not hit, hit)
s, r, _ = http("POST", PUBLIC, {"zip": "89101", "email": "not-an-email"})
ok("waitlist bad email -> 400", s == 400, (s, r))
s, r, _ = http("POST", PUBLIC, {"zip": "00000", "email": email})
ok("waitlist unknown zip -> 400", s == 400 and r.get("error") == "unknown_zip", (s, r))
codes = [http("POST", PUBLIC, {"zip": z, "email": email})[0] for z in ["94107", "90012", "92101", "95814", "93721"]]
ok("abuse guard: 5 new sign-ups per email per day, the 6th -> 429", codes[:4] == [200] * 4 and codes[4] == 429, codes)
s, counts = staff("GET", "/service-coverage")
ok("staff waitlist counts by current region (nv, ca-bay-area, ...)", counts["waitlist"].get("nv", 0) >= 1 and counts["waitlist"].get("ca-bay-area", 0) >= 1, counts.get("waitlist"))
wc = engine({"action": "coverage-waitlist-counts"})
ok("engine coverage-waitlist-counts", isinstance(wc, dict) and wc.get("nv", 0) >= 1, wc)

# ── 5. history ──────────────────────────────────────────────────────────────
s, r = staff("GET", "/service-coverage/history", query={"limit": "5"})
hist = r.get("history", [])
ok("history: newest first, with who/when/note/summary", s == 200 and hist and hist[0]["version"] == V1 and hist[0]["changedBy"] == f"staff:{STAFF_EMAIL}"
   and hist[0]["note"] == "e2e: Bay Area on" and "on: Bay Area" in hist[0]["summary"] and len(hist) <= 5, (s, hist[:2]))

# ── 6. restore ──────────────────────────────────────────────────────────────
restore = {k: v for k, v in ORIGINAL.items()}
restore["regions"] = [{k: v for k, v in x.items() if k not in ("enabledAt", "enabledBy")} for x in ORIGINAL["regions"]]
s, r = staff("POST", "/service-coverage", body={"action": "save", "value": restore, "expectVersion": V1, "note": "e2e: restore"})
ok("restore saved", s == 200 and r.get("version") == V1 + 1, (s, r))
s, g = staff("GET", "/service-coverage")
restored_off = not g["value"]["consumerEnabled"] and not any(x["enabled"] for x in g["value"]["regions"])
ok("restored value: master OFF, every region OFF" if not ORIGINAL.get("consumerEnabled") else "restored value equals the original",
   restored_off if not ORIGINAL.get("consumerEnabled") else g["value"]["consumerEnabled"] == ORIGINAL["consumerEnabled"], g["value"].get("consumerEnabled"))
v = until(lambda: check("94107"), lambda x: x.get("reason") == "not_launched")
ok("after restore: public 94107 -> not_launched", v == {"zip": "94107", "available": False, "reason": "not_launched"}, v)
ok("after restore: public GET -> {launched:false}", until(lambda: http("GET", PUBLIC)[1], lambda x: x.get("launched") is False) == {"launched": False})

# ── 7. staff gateway: auth + CORS ───────────────────────────────────────────
for path in ["/service-coverage", "/service-coverage/history", "/service-coverage/check?zip=94107"]:
    s, r, _ = http("GET", STAFF_API + path)
    ok(f"staff GET {path.split('?')[0]} without token -> 401", s == 401, (s, r))
    s, _, h = http("OPTIONS", STAFF_API + path.split("?")[0])
    ok(f"staff OPTIONS {path.split('?')[0]} -> 200", s == 200 and (h.get("Access-Control-Allow-Origin") or h.get("access-control-allow-origin")) == "*", (s, h))
s, r, _ = http("POST", STAFF_API + "/service-coverage", {"action": "save", "value": bay_on, "expectVersion": 1})
ok("staff POST without token -> 401", s == 401, (s, r))
s, r, _ = http("GET", STAFF_API + "/service-coverage", headers={"Authorization": "eyJhbGciOiJub25lIn0.e30.x"})
ok("staff GET with a forged token -> 401", s == 401, (s, r))
if os.environ.get("STAFF_ID_TOKEN"):
    s, r, _ = http("GET", STAFF_API + "/service-coverage", headers={"Authorization": os.environ["STAFF_ID_TOKEN"]})
    ok("staff GET with a real staff token -> 200", s == 200 and "value" in r, (s, str(r)[:200]))

# ── cleanup: this run's waitlist rows + day counter ─────────────────────────
items = aws("dynamodb", "scan", "--table-name", WAITLIST, "--filter-expression", "email = :e OR zip = :r",
            "--expression-attribute-values", json.dumps({":e": {"S": email}, ":r": {"S": f"rate#{email}"}}))["Items"]
for it in items:
    aws("dynamodb", "delete-item", "--table-name", WAITLIST, "--key", json.dumps({"zip": it["zip"], "email": it["email"]}))
left = aws("dynamodb", "scan", "--table-name", WAITLIST, "--filter-expression", "email = :e OR zip = :r",
           "--expression-attribute-values", json.dumps({":e": {"S": email}, ":r": {"S": f"rate#{email}"}}))["Items"]
ok(f"cleanup: removed {len(items)} waitlist rows", not left, left)

passed = sum(1 for _, p in results if p)
print(f"\n{passed}/{len(results)} passed")
sys.exit(0 if passed == len(results) else 1)
