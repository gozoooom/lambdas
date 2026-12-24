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
ME = "b8714360-5041-7033-6065-fa65b922d0a8"
KEY = json.dumps({"mechanicUserId": {"S": ME}})
bak = json.loads(subprocess.run(["aws","dynamodb","get-item","--table-name",f"CarsidoMechanicProfile_{ENV}","--key",KEY,"--region","us-west-2","--output","json"],capture_output=True,text=True).stdout)["Item"]
try:
    aws("dynamodb","update-item","--table-name",f"CarsidoMechanicProfile_{ENV}","--key",KEY,"--update-expression","REMOVE kyc, kycSkippedAt")
    s,r = post("kyc-start"); vid = r.get("verificationId"); print("start", s, bool(vid))
    s,r = post("kyc-liveness", verificationId=vid); print("liveness opened", s, bool(r.get("livenessSessionId")))
    s,r = post("kyc-run", verificationId=vid); print("run with unfinished face check ->", s, r)
    s,r = post("onboarding"); print("kyc status after:", r["onboarding"]["kyc"]["status"])
finally:
    aws("dynamodb","put-item","--table-name",f"CarsidoMechanicProfile_{ENV}","--item",json.dumps(bak))
    print("profile restored")
