#!/usr/bin/env bash
#
# wire-mechanic-engine-routes.sh [stage...]   (default: dev)
#
# /MechanicPlans + /MechanicCalendar (public GET; the feed checks its own token), /MechanicSettings + /MechanicJobs (Cognito GET+POST) on the
# mechanic gateway h7g4lqgvof -> CarsidoMechanicEngine:${stageVariables.lambdaAlias}.
# Idempotent. Deploys ONLY the stages named (default dev), so staging/prod keep
# their current route set until the engine is promoted there.
#
# Matching, config changes and staff capability verification have NO route on
# purpose: they are IAM direct-invoke only (lib/mechanic-config.sh).
#
# Same rules as wire-mechanic-reward-routes.sh: stage-variable alias, MOCK OPTIONS
# (never authorized: a preflight carries no Authorization header), one invoke
# grant per alias, retried CreateDeployment.
set -euo pipefail
API=h7g4lqgvof
REGION="${AWS_REGION:-us-west-2}"
ACCT=754623618539
FN=CarsidoMechanicEngine
STAGES=("$@"); [ ${#STAGES[@]} -eq 0 ] && STAGES=(dev)

ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --query "items[?path=='/'].id" --output text)
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='CognitoMechanicAuthorizer'].id" --output text)
[ -n "$AUTH_ID" ] && [ "$AUTH_ID" != "None" ] || { echo "ABORT: CognitoMechanicAuthorizer missing (run wire-mechanic-authorizer.sh)"; exit 1; }

resource_id() { aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/$1'].id" --output text; }
ensure_resource() {
  local id; id=$(resource_id "$1")
  if [ -n "$id" ] && [ "$id" != "None" ]; then echo "$id"; return; fi
  aws apigateway create-resource --rest-api-id $API --region $REGION --parent-id "$ROOT_ID" --path-part "$1" --query id --output text
}
method() { # rid METHOD NONE|COGNITO
  local rid="$1" m="$2" auth="$3"
  if [ "$auth" = COGNITO ]; then
    aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$rid" --http-method "$m" \
      --authorization-type COGNITO_USER_POOLS --authorizer-id "$AUTH_ID" >/dev/null 2>&1 || true
  else
    aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$rid" --http-method "$m" \
      --authorization-type NONE >/dev/null 2>&1 || true
  fi
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$rid" --http-method "$m" \
    --type AWS_PROXY --integration-http-method POST \
    --uri "arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:\${stageVariables.lambdaAlias}/invocations" >/dev/null
  local got; got=$(aws apigateway get-method --rest-api-id $API --region $REGION --resource-id "$rid" --http-method "$m" --query authorizationType --output text)
  echo "  ✓ $m -> $FN:\${stageVariables.lambdaAlias}  auth=$got"
}
options() {
  local rid="$1" allow="$2"
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$rid" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$rid" --http-method OPTIONS --type MOCK \
    --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
  aws apigateway put-method-response --rest-api-id $API --region $REGION --resource-id "$rid" --http-method OPTIONS --status-code 200 \
    --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
  aws apigateway put-integration-response --rest-api-id $API --region $REGION --resource-id "$rid" --http-method OPTIONS --status-code 200 \
    --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'${allow}'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
  echo "  ✓ OPTIONS (MOCK) $allow"
}

echo "── /MechanicPlans (public) ──"
RID=$(ensure_resource MechanicPlans); method "$RID" GET NONE; options "$RID" "GET,OPTIONS"
echo "── /MechanicCalendar (public; the lambda checks the feed token) ──"
RID=$(ensure_resource MechanicCalendar); method "$RID" GET NONE; options "$RID" "GET,OPTIONS"
echo "── /MechanicSettings (Cognito) ──"
RID=$(ensure_resource MechanicSettings); method "$RID" GET COGNITO; method "$RID" POST COGNITO; options "$RID" "GET,POST,OPTIONS"
echo "── /MechanicJobs (Cognito) ──"
RID=$(ensure_resource MechanicJobs); method "$RID" GET COGNITO; method "$RID" POST COGNITO; options "$RID" "GET,POST,OPTIONS"

echo "── invoke grants (aliases that exist) ──"
for ALIAS in Dev Staging Prod; do
  aws lambda get-alias --function-name $FN --name $ALIAS --region $REGION >/dev/null 2>&1 || { echo "  · $ALIAS alias not created yet"; continue; }
  aws lambda add-permission --function-name "$FN:$ALIAS" --statement-id "apigw-${API}-${ALIAS}" \
    --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
    --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${API}/*/*/*" --region $REGION >/dev/null 2>&1 \
    && echo "  ✓ grant $FN:$ALIAS" || echo "  · grant $FN:$ALIAS already present"
done

echo "── deploy stages: ${STAGES[*]} ──"
for S in "${STAGES[@]}"; do
  for attempt in 1 2 3 4 5 6; do
    if ID=$(aws apigateway create-deployment --rest-api-id $API --region $REGION --stage-name "$S" \
        --description "CarsidoMechanicEngine routes" --query id --output text 2>/dev/null); then
      echo "  ✓ $S -> $ID"; break
    fi
    [ "$attempt" = 6 ] && { echo "  ✗ $S FAILED"; exit 1; }
    sleep 12
  done
done
