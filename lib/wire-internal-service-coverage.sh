#!/usr/bin/env bash
#
# wire-internal-service-coverage.sh   (DEV ONLY)
#
# Staff screen for consumer service coverage (where customers see mobile-mechanic service):
#   ZoooomInternalServiceCoverage (alias Dev = $LATEST)
#   GET|POST /service-coverage, GET /service-coverage/history, GET /service-coverage/check
#   on the internal staff API, dev gateway 0ntan6ver9, Cognito authorizer ZoooomInternalStaffAuth;
#   OPTIONS = MOCK (a preflight has no token).
#   Own role ZoooomInternalServiceCoverageRole: invoke CarsidoMechanicEngine:Dev, nothing else.
#
# Copied from wire-internal-mechanic-onboarding.sh. Idempotent. Touches ONLY the dev gateway and
# the Dev alias. Staging/prod need their own gateway (hmrs6qv2aj / 8w93j9fb1c), alias, STAFF_POOL_ID
# and engine-alias grant when promoted.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"
ACCT=754623618539
API=0ntan6ver9
STAGE=dev
FN=ZoooomInternalServiceCoverage
ROLE=ZoooomInternalServiceCoverageRole
STAFF_POOL_ID=us-west-2_TXqy6UVpM
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "── role $ROLE (least privilege) ──"
aws iam get-role --role-name $ROLE >/dev/null 2>&1 || {
  aws iam create-role --role-name $ROLE --assume-role-policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
    --tags Key=app,Value=carsido-mechanic >/dev/null
  aws iam attach-role-policy --role-name $ROLE --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
  sleep 10; }
aws iam put-role-policy --role-name $ROLE --policy-name ServiceCoverageDev --policy-document "{
  \"Version\":\"2012-10-17\",
  \"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"arn:aws:lambda:${REGION}:${ACCT}:function:CarsidoMechanicEngine:Dev\"}]}"
echo "  ✓ ServiceCoverageDev"

echo "── function ──"
if ! aws lambda get-function --function-name $FN --region $REGION >/dev/null 2>&1; then
  TMP=$(mktemp -d)
  ( cd "$ROOT/functions/$FN" && zip -q -r "$TMP/f.zip" . -x '*.zip' 'node_modules/*' 'test.mjs' )
  for attempt in 1 2 3 4 5; do
    aws lambda create-function --function-name $FN --region $REGION --runtime nodejs22.x --handler index.handler \
      --role "arn:aws:iam::${ACCT}:role/${ROLE}" --timeout 30 --memory-size 256 --zip-file "fileb://$TMP/f.zip" \
      --environment "Variables={STAFF_POOL_ID=${STAFF_POOL_ID},ENGINE_FUNCTION=CarsidoMechanicEngine}" \
      --description "Staff consumer service coverage (forwards to CarsidoMechanicEngine coverage-*)" >/dev/null && break
    sleep 8   # a brand-new role takes a few seconds to be assumable
  done
  aws lambda wait function-active-v2 --function-name $FN --region $REGION
  rm -rf "$TMP"; echo "  ✓ created $FN"
else
  echo "  · $FN exists (code updates: bash lib/deploy.sh $FN)"
fi
aws lambda get-alias --function-name $FN --name Dev --region $REGION >/dev/null 2>&1 \
  || { aws lambda create-alias --function-name $FN --name Dev --function-version '$LATEST' --region $REGION >/dev/null; echo "  ✓ alias Dev -> \$LATEST"; }

echo "── routes ──"
ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --query "items[?path=='/'].id" --output text)
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='ZoooomInternalStaffAuth'].id" --output text)
[ -n "$AUTH_ID" ] && [ "$AUTH_ID" != "None" ] || { echo "ABORT: ZoooomInternalStaffAuth missing on $API"; exit 1; }
ensure() { # parentId pathPart fullPath
  local id; id=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='$3'].id" --output text)
  if [ -z "$id" ] || [ "$id" = "None" ]; then
    id=$(aws apigateway create-resource --rest-api-id $API --region $REGION --parent-id "$1" --path-part "$2" --query id --output text)
  fi
  echo "$id"
}
URI="arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:Dev/invocations"
wire() { # rid path methods allow
  local rid="$1" path="$2" allow="$4"
  for M in $3; do
    aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$rid" --http-method $M \
      --authorization-type COGNITO_USER_POOLS --authorizer-id "$AUTH_ID" >/dev/null 2>&1 || true
    aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$rid" --http-method $M \
      --type AWS_PROXY --integration-http-method POST --uri "$URI" >/dev/null
    echo "  ✓ $M $path -> $FN:Dev  auth=$(aws apigateway get-method --rest-api-id $API --region $REGION --resource-id "$rid" --http-method $M --query authorizationType --output text)"
  done
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$rid" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$rid" --http-method OPTIONS --type MOCK \
    --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
  aws apigateway put-method-response --rest-api-id $API --region $REGION --resource-id "$rid" --http-method OPTIONS --status-code 200 \
    --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
  aws apigateway put-integration-response --rest-api-id $API --region $REGION --resource-id "$rid" --http-method OPTIONS --status-code 200 \
    --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'${allow}'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
  echo "  ✓ OPTIONS $path (MOCK)"
}
RID=$(ensure "$ROOT_ID" service-coverage /service-coverage);              wire "$RID" /service-coverage "GET POST" "GET,POST,OPTIONS"
HID=$(ensure "$RID" history /service-coverage/history);                    wire "$HID" /service-coverage/history GET "GET,OPTIONS"
CID=$(ensure "$RID" check /service-coverage/check);                        wire "$CID" /service-coverage/check GET "GET,OPTIONS"

for PAIR in "root:service-coverage" "sub:service-coverage/*"; do
  SID="apigw-${API}-Dev-${PAIR%%:*}"; SRC="${PAIR#*:}"
  aws lambda add-permission --function-name "$FN:Dev" --statement-id "$SID" \
    --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
    --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${API}/*/*/${SRC}" --region $REGION >/dev/null 2>&1 \
    && echo "  ✓ grant $FN:Dev for /$SRC" || echo "  · grant for /$SRC already present"
done

echo "── deploy stage $STAGE ──"
for attempt in 1 2 3 4 5 6; do
  if ID=$(aws apigateway create-deployment --rest-api-id $API --region $REGION --stage-name $STAGE \
      --description "service-coverage staff routes" --query id --output text 2>/dev/null); then
    echo "  ✓ $STAGE -> $ID"; exit 0
  fi
  sleep 12
done
echo "  ✗ deployment FAILED"; exit 1
