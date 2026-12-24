#!/usr/bin/env bash
#
# wire-internal-mechanic-onboarding.sh   (DEV ONLY)
#
# Staff screen for mobile-mechanic onboarding:
#   ZoooomInternalMechanicOnboarding (alias Dev = $LATEST)
#   GET|POST /mechanic-onboarding on the internal staff API, dev gateway 0ntan6ver9,
#   Cognito authorizer ZoooomInternalStaffAuth; OPTIONS = MOCK (a preflight has no token).
#   Own role ZoooomInternalMechanicOnboardingRole: invoke CarsidoMechanicEngine:Dev + read
#   CarsidoMechanicProfile_dev, nothing else. (basic-user-role, which the other internal lambdas
#   use, is at the 10,240-byte inline-policy limit and the 10 managed-policy limit.)
#
# Idempotent. Touches ONLY the dev gateway and the Dev alias. Staging/prod need their own
# gateway (hmrs6qv2aj / 8w93j9fb1c), alias, STAFF_POOL_ID and engine-alias grant when promoted.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"
ACCT=754623618539
API=0ntan6ver9
STAGE=dev
FN=ZoooomInternalMechanicOnboarding
ROLE=ZoooomInternalMechanicOnboardingRole
STAFF_POOL_ID=us-west-2_TXqy6UVpM
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "── function ──"
if ! aws lambda get-function --function-name $FN --region $REGION >/dev/null 2>&1; then
  TMP=$(mktemp -d)
  ( cd "$ROOT/functions/$FN" && zip -q -r "$TMP/f.zip" . -x '*.zip' 'node_modules/*' 'test.mjs' )
  aws lambda create-function --function-name $FN --region $REGION --runtime nodejs22.x --handler index.handler \
    --role "arn:aws:iam::${ACCT}:role/${ROLE}" --timeout 30 --memory-size 256 --zip-file "fileb://$TMP/f.zip" \
    --environment "Variables={STAFF_POOL_ID=${STAFF_POOL_ID},ENGINE_FUNCTION=CarsidoMechanicEngine}" \
    --description "Staff review of mechanic credentials + background checks (forwards to CarsidoMechanicEngine)" >/dev/null
  aws lambda wait function-active-v2 --function-name $FN --region $REGION
  rm -rf "$TMP"; echo "  ✓ created $FN"
else
  echo "  · $FN exists (code updates: bash lib/deploy.sh $FN)"
fi
aws lambda get-alias --function-name $FN --name Dev --region $REGION >/dev/null 2>&1 \
  || { aws lambda create-alias --function-name $FN --name Dev --function-version '$LATEST' --region $REGION >/dev/null; echo "  ✓ alias Dev -> \$LATEST"; }

echo "── role $ROLE (least privilege) ──"
aws iam get-role --role-name $ROLE >/dev/null 2>&1 || {
  aws iam create-role --role-name $ROLE --assume-role-policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  aws iam attach-role-policy --role-name $ROLE --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
  sleep 10; }
aws iam put-role-policy --role-name $ROLE --policy-name MechanicOnboardingDev --policy-document "{
  \"Version\":\"2012-10-17\",
  \"Statement\":[
    {\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"arn:aws:lambda:${REGION}:${ACCT}:function:CarsidoMechanicEngine:Dev\"},
    {\"Effect\":\"Allow\",\"Action\":[\"dynamodb:Scan\",\"dynamodb:GetItem\",\"dynamodb:BatchGetItem\"],\"Resource\":\"arn:aws:dynamodb:${REGION}:${ACCT}:table/CarsidoMechanicProfile_dev\"}]}"
echo "  ✓ MechanicOnboardingDev"
if [ "$(aws lambda get-function-configuration --function-name $FN --region $REGION --query Role --output text)" != "arn:aws:iam::${ACCT}:role/${ROLE}" ]; then
  aws lambda update-function-configuration --function-name $FN --region $REGION --role "arn:aws:iam::${ACCT}:role/${ROLE}" >/dev/null
  aws lambda wait function-updated-v2 --function-name $FN --region $REGION; echo "  ✓ $FN now runs as $ROLE"
fi

echo "── route /mechanic-onboarding ──"
ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --query "items[?path=='/'].id" --output text)
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='ZoooomInternalStaffAuth'].id" --output text)
[ -n "$AUTH_ID" ] && [ "$AUTH_ID" != "None" ] || { echo "ABORT: ZoooomInternalStaffAuth missing on $API"; exit 1; }
RID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/mechanic-onboarding'].id" --output text)
if [ -z "$RID" ] || [ "$RID" = "None" ]; then
  RID=$(aws apigateway create-resource --rest-api-id $API --region $REGION --parent-id "$ROOT_ID" --path-part mechanic-onboarding --query id --output text)
fi
URI="arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:Dev/invocations"
for M in GET POST; do
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
    --authorization-type COGNITO_USER_POOLS --authorizer-id "$AUTH_ID" >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
    --type AWS_PROXY --integration-http-method POST --uri "$URI" >/dev/null
  echo "  ✓ $M -> $FN:Dev  auth=$(aws apigateway get-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M --query authorizationType --output text)"
done
aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --type MOCK \
  --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
aws apigateway put-method-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
  --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
aws apigateway put-integration-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
  --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'GET,POST,OPTIONS'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
echo "  ✓ OPTIONS (MOCK)"

aws lambda add-permission --function-name "$FN:Dev" --statement-id "apigw-${API}-Dev" \
  --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
  --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${API}/*/*/mechanic-onboarding" --region $REGION >/dev/null 2>&1 \
  && echo "  ✓ grant $FN:Dev" || echo "  · grant $FN:Dev already present"

echo "── deploy stage $STAGE ──"
for attempt in 1 2 3 4 5 6; do
  if ID=$(aws apigateway create-deployment --rest-api-id $API --region $REGION --stage-name $STAGE \
      --description "mechanic-onboarding staff route" --query id --output text 2>/dev/null); then
    echo "  ✓ $STAGE -> $ID"; exit 0
  fi
  sleep 12
done
echo "  ✗ deployment FAILED"; exit 1
