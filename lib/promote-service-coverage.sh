#!/usr/bin/env bash
#
# promote-service-coverage.sh <staging|prod> [--with-public-route]
#
# Promotes ONLY consumer service coverage (Dec 24 2026) from dev to staging or prod, all OFF:
#
#   1. tables      CarsidoMechanicConfig_{env} + CarsidoServiceWaitlist_{env} (PITR; TTL on the waitlist).
#                  The other engine tables (profile/job/request/...) are NOT created: nothing that uses
#                  them is reachable in staging/prod.
#   2. engine      CarsidoMechanicEngine alias Staging|Prod via lib/promote.sh. The engine picks its tables
#                  from the alias name (no table env vars), so the only env var is DEPLOY_ENV
#                  (informational; it also gives every env its OWN published version).
#   3. config      seeds ONLY the serviceCoverage key from defaults.mjs (consumerEnabled false, every
#                  region off) if it is missing, then checks it is all OFF. Other keys (plans, activation,
#                  ...) are NOT seeded, so the rest of the engine stays unconfigured there.
#   4. staff       ZoooomInternalServiceCoverage alias Staging|Prod via lib/promote.sh with that env's staff
#                  pool; its role may invoke CarsidoMechanicEngine:<alias>; /service-coverage routes on that
#                  env's internal API (own gateway per env) behind its ZoooomInternalStaffAuth; deploys that
#                  stage after checking the gateway has NO other undeployed change.
#   5. public      (--with-public-route only) GET/POST /ServiceCoverage on the shared mechanic gateway
#                  h7g4lqgvof. A stage deployment publishes EVERY resource of that API, so this refuses
#                  unless the only undeployed operations are the known engine set, and grants the engine
#                  alias to API Gateway for /ServiceCoverage ONLY: the other engine routes that ride along
#                  (MechanicPlans/Settings/Jobs/Calendar) then fail closed (API Gateway 500, no invoke).
#                  Refused for prod: deploying the prod stage would publish those routes on prod.
#
# Idempotent. Never touches dev resources except $LATEST's DEPLOY_ENV=dev (restored by promote.sh).
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; export AWS_REGION="$REGION" AWS_PAGER=""
ACCT=754623618539; ENGINE=CarsidoMechanicEngine; STAFF_FN=ZoooomInternalServiceCoverage
STAFF_ROLE=ZoooomInternalServiceCoverageRole; MECH_API=h7g4lqgvof
ENV="${1:?usage: promote-service-coverage.sh <staging|prod> [--with-public-route]}"; shift
PUBLIC=""; for a in "$@"; do case "$a" in --with-public-route) PUBLIC=1;; *) echo "unknown arg $a"; exit 1;; esac; done
case "$ENV" in
  staging) ALIAS=Staging; INT_API=hmrs6qv2aj; INT_STAGE=staging; STAFF_POOL=us-west-2_dlLUWVauL ;;
  prod)    ALIAS=Prod;    INT_API=8w93j9fb1c; INT_STAGE=prod;    STAFF_POOL=us-west-2_ZmxFpOQGW ;;
  *) echo "env must be staging or prod"; exit 1 ;;
esac
if [ -n "$PUBLIC" ] && [ "$ENV" = prod ]; then
  echo "REFUSED: the prod stage of $MECH_API would also publish MechanicPlans/Settings/Jobs/Calendar. Decide that separately."; exit 1
fi
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/.." && pwd)"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

# ── gateway guard: operations on the API that its stage does NOT serve yet ─────
# prints "METHOD /path" for every op whose method/auth/integration differs from the stage export.
pending_ops() { # api stage
  aws apigateway get-export --rest-api-id "$1" --stage-name "$2" --export-type swagger \
    --parameters extensions=integrations "$TMP/export.json" >/dev/null
  aws apigateway get-resources --rest-api-id "$1" --embed methods --limit 500 --output json > "$TMP/res.json"
  python3 - "$TMP/export.json" "$TMP/res.json" <<'PY'
import json,sys
ex=json.load(open(sys.argv[1])); res=json.load(open(sys.argv[2]))["items"]
dep={}
for p,v in ex["paths"].items():
    for m,o in v.items():
        i=o.get("x-amazon-apigateway-integration",{})
        dep[(m.upper(),p)]=(i.get("type","").upper(), i.get("uri",""), bool(o.get("security")))
cur={}
for r in res:
    for m,o in (r.get("resourceMethods") or {}).items():
        i=o.get("methodIntegration") or {}
        cur[(m.upper(),r["path"])]=(i.get("type","").upper(), i.get("uri",""), o.get("authorizationType","NONE")!="NONE")
for k in sorted(set(cur)|set(dep)):
    a,b=cur.get(k),dep.get(k)
    if a is None: print(f"REMOVED {k[0]} {k[1]}")
    elif b is None: print(f"{k[0]} {k[1]}")
    elif (a[0],a[1],a[2])!=(b[0].replace("AWS_PROXY","AWS_PROXY"),b[1],b[2]): print(f"CHANGED {k[0]} {k[1]}")
PY
}

deploy_stage() { # api stage description
  for attempt in 1 2 3 4 5 6; do
    if ID=$(aws apigateway create-deployment --rest-api-id "$1" --stage-name "$2" --description "$3" --query id --output text 2>/dev/null); then
      echo "  ✓ $1/$2 -> deployment $ID"; return 0; fi
    sleep 12
  done
  echo "  ✗ deployment of $1/$2 FAILED"; exit 1
}

# ── 1. tables ─────────────────────────────────────────────────────────────────
echo "── 1. tables ($ENV)"
T="CarsidoMechanicConfig_${ENV}"
if aws dynamodb describe-table --table-name "$T" >/dev/null 2>&1; then echo "  ✓ $T exists"; else
  aws dynamodb create-table --table-name "$T" \
    --attribute-definitions AttributeName=configKey,AttributeType=S AttributeName=version,AttributeType=N \
    --key-schema AttributeName=configKey,KeyType=HASH AttributeName=version,KeyType=RANGE \
    --billing-mode PAY_PER_REQUEST --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV \
    --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$T"; echo "  ✓ created $T"
fi
aws dynamodb update-continuous-backups --table-name "$T" --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true >/dev/null && echo "  PITR on $T"
T="CarsidoServiceWaitlist_${ENV}"
if aws dynamodb describe-table --table-name "$T" >/dev/null 2>&1; then echo "  ✓ $T exists"; else
  aws dynamodb create-table --table-name "$T" \
    --attribute-definitions AttributeName=zip,AttributeType=S AttributeName=email,AttributeType=S \
    --key-schema AttributeName=zip,KeyType=HASH AttributeName=email,KeyType=RANGE \
    --billing-mode PAY_PER_REQUEST --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV \
    --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$T"; echo "  ✓ created $T"
fi
aws dynamodb update-time-to-live --table-name "$T" --time-to-live-specification Enabled=true,AttributeName=expiresAt >/dev/null 2>&1 && echo "  TTL expiresAt on $T" || echo "  · TTL already on $T"
aws dynamodb update-continuous-backups --table-name "$T" --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true >/dev/null && echo "  PITR on $T"

# ── 2. engine alias ───────────────────────────────────────────────────────────
echo "── 2. $ENGINE:$ALIAS"
CUR=$(aws lambda get-function-configuration --function-name $ENGINE --query 'Environment.Variables' --output json)
if [ "$(echo "$CUR" | python3 -c 'import json,sys; d=json.load(sys.stdin) or {}; print(d.get("DEPLOY_ENV",""))')" != dev ]; then
  NEW=$(echo "$CUR" | python3 -c 'import json,sys; d=json.load(sys.stdin) or {}; d["DEPLOY_ENV"]="dev"; print(json.dumps({"Variables":d}))')
  aws lambda update-function-configuration --function-name $ENGINE --environment "$NEW" >/dev/null
  aws lambda wait function-updated --function-name $ENGINE; echo "  \$LATEST (Dev) env DEPLOY_ENV=dev"
fi
aws lambda get-alias --function-name $ENGINE --name $ALIAS >/dev/null 2>&1 \
  || { aws lambda create-alias --function-name $ENGINE --name $ALIAS --function-version '$LATEST' >/dev/null; echo "  alias $ALIAS created (moved to a published version next)"; }
bash "$HERE/promote.sh" $ENGINE $ALIAS --yes --set DEPLOY_ENV=$ENV

# ── 3. seed serviceCoverage only, verify all OFF ──────────────────────────────
echo "── 3. serviceCoverage config ($ENV)"
inv() { aws lambda invoke --function-name "$1" --cli-binary-format raw-in-base64-out --payload "file://$2" "$3" >/dev/null; }
echo '{"action":"config-get","key":"serviceCoverage"}' > "$TMP/get.json"
inv $ENGINE:$ALIAS "$TMP/get.json" "$TMP/got.json"
if python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("error")=="config_missing" else 1)' "$TMP/got.json"; then
  WHO=$(aws sts get-caller-identity --query Arn --output text | awk -F/ '{print $NF}')
  ( cd "$ROOT/functions/$ENGINE" && node -e '
    import("./defaults.mjs").then(m => process.stdout.write(JSON.stringify({ action: "config-put", key: "serviceCoverage",
      value: m.DEFAULT_CONFIG.serviceCoverage, expectVersion: 0, changedBy: "seed:" + process.argv[1],
      note: "seed from defaults.mjs at promotion: all OFF" })))' "$WHO" ) > "$TMP/seed.json"
  inv $ENGINE:$ALIAS "$TMP/seed.json" "$TMP/seeded.json"; echo "  seeded: $(cat "$TMP/seeded.json")"
  inv $ENGINE:$ALIAS "$TMP/get.json" "$TMP/got.json"
else
  echo "  · serviceCoverage already present (untouched)"
fi
python3 - "$TMP/got.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); v=d.get("value") or {}
on=[r["id"] for r in v.get("regions",[]) if r.get("enabled")]
print(f"  version {d.get('version')}: consumerEnabled={v.get('consumerEnabled')}, regions={len(v.get('regions',[]))}, on={on}")
if v.get("consumerEnabled") is not False or on: print("  ✗ NOT all OFF"); sys.exit(1)
print("  ✓ all OFF")
PY

# ── 4. staff lambda + internal API routes ─────────────────────────────────────
echo "── 4. $STAFF_FN:$ALIAS on $INT_API/$INT_STAGE"
aws iam put-role-policy --role-name $STAFF_ROLE --policy-name "ServiceCoverage${ALIAS}" --policy-document "{
  \"Version\":\"2012-10-17\",
  \"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"arn:aws:lambda:${REGION}:${ACCT}:function:${ENGINE}:${ALIAS}\"}]}"
echo "  ✓ $STAFF_ROLE may invoke $ENGINE:$ALIAS"
aws lambda get-alias --function-name $STAFF_FN --name $ALIAS >/dev/null 2>&1 \
  || { aws lambda create-alias --function-name $STAFF_FN --name $ALIAS --function-version '$LATEST' >/dev/null; echo "  alias $ALIAS created (moved to a published version next)"; }
bash "$HERE/promote.sh" $STAFF_FN $ALIAS --yes --set STAFF_POOL_ID=$STAFF_POOL
GOT_POOL=$(aws lambda get-function-configuration --function-name $STAFF_FN:$ALIAS --query Environment.Variables.STAFF_POOL_ID --output text)
[ "$GOT_POOL" = "$STAFF_POOL" ] || { echo "  ✗ $STAFF_FN:$ALIAS STAFF_POOL_ID=$GOT_POOL, want $STAFF_POOL"; exit 1; }

PRE=$(pending_ops $INT_API $INT_STAGE | grep -v '/service-coverage' || true)
[ -z "$PRE" ] || { echo "  ✗ $INT_API has undeployed changes that are not ours; refusing to deploy $INT_STAGE:"; echo "$PRE"; exit 1; }
ROOT_ID=$(aws apigateway get-resources --rest-api-id $INT_API --query "items[?path=='/'].id" --output text)
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $INT_API --query "items[?name=='ZoooomInternalStaffAuth'].id" --output text)
AUTH_POOL=$(aws apigateway get-authorizer --rest-api-id $INT_API --authorizer-id "$AUTH_ID" --query 'providerARNs[0]' --output text)
case "$AUTH_POOL" in *"/$STAFF_POOL") ;; *) echo "  ✗ authorizer pool $AUTH_POOL is not $STAFF_POOL"; exit 1;; esac
ensure() { local id; id=$(aws apigateway get-resources --rest-api-id $INT_API --limit 500 --query "items[?path=='$3'].id" --output text)
  if [ -z "$id" ] || [ "$id" = "None" ]; then id=$(aws apigateway create-resource --rest-api-id $INT_API --parent-id "$1" --path-part "$2" --query id --output text); fi
  echo "$id"; }
URI="arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${STAFF_FN}:${ALIAS}/invocations"
wire() { local rid="$1" path="$2" allow="$4"
  for M in $3; do
    aws apigateway put-method --rest-api-id $INT_API --resource-id "$rid" --http-method $M \
      --authorization-type COGNITO_USER_POOLS --authorizer-id "$AUTH_ID" >/dev/null 2>&1 || true
    aws apigateway put-integration --rest-api-id $INT_API --resource-id "$rid" --http-method $M \
      --type AWS_PROXY --integration-http-method POST --uri "$URI" >/dev/null
    echo "  ✓ $M $path -> $STAFF_FN:$ALIAS auth=$(aws apigateway get-method --rest-api-id $INT_API --resource-id "$rid" --http-method $M --query authorizationType --output text)"
  done
  aws apigateway put-method --rest-api-id $INT_API --resource-id "$rid" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $INT_API --resource-id "$rid" --http-method OPTIONS --type MOCK \
    --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
  aws apigateway put-method-response --rest-api-id $INT_API --resource-id "$rid" --http-method OPTIONS --status-code 200 \
    --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
  aws apigateway put-integration-response --rest-api-id $INT_API --resource-id "$rid" --http-method OPTIONS --status-code 200 \
    --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'${allow}'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
  echo "  ✓ OPTIONS $path (MOCK)"; }
RID=$(ensure "$ROOT_ID" service-coverage /service-coverage); wire "$RID" /service-coverage "GET POST" "GET,POST,OPTIONS"
HID=$(ensure "$RID" history /service-coverage/history);       wire "$HID" /service-coverage/history GET "GET,OPTIONS"
CID=$(ensure "$RID" check /service-coverage/check);           wire "$CID" /service-coverage/check GET "GET,OPTIONS"
for PAIR in "root:service-coverage" "sub:service-coverage/*"; do
  SID="apigw-${INT_API}-${ALIAS}-${PAIR%%:*}"; SRC="${PAIR#*:}"
  aws lambda add-permission --function-name "$STAFF_FN:$ALIAS" --statement-id "$SID" --action lambda:InvokeFunction \
    --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${INT_API}/*/*/${SRC}" >/dev/null 2>&1 \
    && echo "  ✓ grant $STAFF_FN:$ALIAS for /$SRC" || echo "  · grant for /$SRC already present"
done
POST=$(pending_ops $INT_API $INT_STAGE | grep -v '/service-coverage' || true)
[ -z "$POST" ] || { echo "  ✗ unexpected pending ops on $INT_API:"; echo "$POST"; exit 1; }
deploy_stage $INT_API $INT_STAGE "service-coverage staff routes ($ENV)"

# ── 5. public route on the shared mechanic gateway (staging only) ─────────────
if [ -n "$PUBLIC" ]; then
  echo "── 5. public /ServiceCoverage on $MECH_API/$ENV"
  EXPECT="GET /MechanicCalendar
GET /MechanicJobs
GET /MechanicPlans
GET /MechanicSettings
GET /ServiceCoverage
POST /MechanicJobs
POST /MechanicSettings
POST /ServiceCoverage"
  GOT=$(pending_ops $MECH_API $ENV | grep -v '^OPTIONS ' | sort || true)
  if [ "$GOT" != "$EXPECT" ]; then
    echo "  ✗ undeployed operations on $MECH_API/$ENV are not the known engine set; refusing:"; echo "$GOT"; exit 1; fi
  echo "  undeployed ops that ride along (fail closed, no invoke grant): MechanicPlans/Settings/Jobs/Calendar"
  aws lambda add-permission --function-name "$ENGINE:$ALIAS" --statement-id "apigw-${MECH_API}-${ALIAS}-ServiceCoverage" \
    --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
    --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${MECH_API}/${ENV}/*/ServiceCoverage" >/dev/null 2>&1 \
    && echo "  ✓ grant $ENGINE:$ALIAS for $ENV/*/ServiceCoverage only" || echo "  · grant already present"
  deploy_stage $MECH_API $ENV "ServiceCoverage public route ($ENV); other engine routes have no invoke grant"
else
  echo "── 5. public route: skipped (the $MECH_API/$ENV stage is NOT redeployed)"
fi
bash "$HERE/audit-env.sh" $ENGINE $STAFF_FN 2>/dev/null || bash "$HERE/audit-env.sh"
echo "✓ service coverage promoted to $ENV (all OFF)"
