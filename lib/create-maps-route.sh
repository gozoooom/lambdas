#!/usr/bin/env bash
#
# create-maps-route.sh   (DEV ONLY, idempotent)
#
# CarsidoMapsRoute: driving routes for the in-app maps (consumer + mechanic apps).
#   - routes from the Google Routes API (owner decision Dec 27 2026: no Amazon Location)
#   - secret carsido/maps/google-routes = {"apiKey":"..."}; created with an EMPTY key the
#     owner fills in (never overwritten here). Empty key -> the route answers 502 unavailable.
#   - role CarsidoMapsRouteRole: GetSecretValue on that secret only + its own logs. Nothing else.
#   - function CarsidoMapsRoute (nodejs22.x) from functions/CarsidoMapsRoute, $LATEST
#   - alias Dev -> $LATEST (the gateways call :Dev, like every other route there; there is
#     NO Staging/Prod alias, so a staging/prod stage deploy cannot reach it)
#   - reserved concurrency 10 (cost/abuse ceiling; the lambda also limits per caller)
#   - POST /maps/route (Cognito) + OPTIONS (MOCK) on
#       consumer gateway 4mtzppkye5, authorizer e2tphp (CognitoAuthorizerDev), stages Dev + dev
#       mechanic gateway h7g4lqgvof, CognitoMechanicAuthorizer, stage dev only
#   - one invoke grant per gateway
# The apps never hold the routing key.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539
FN=CarsidoMapsRoute; ROLE=CarsidoMapsRouteRole
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SECRET=carsido/maps/google-routes

aws secretsmanager describe-secret --secret-id $SECRET --region $REGION >/dev/null 2>&1 \
  || aws secretsmanager create-secret --name $SECRET --region $REGION \
       --description "Google Routes API server key for CarsidoMapsRoute (dev). Owner fills in." \
       --secret-string '{"apiKey":""}' --tags Key=app,Value=carsido-maps --query ARN --output text
echo "✓ secret $SECRET (value never printed)"

if ! aws iam get-role --role-name $ROLE >/dev/null 2>&1; then
  aws iam create-role --role-name $ROLE --description "CarsidoMapsRoute: Google routes key secret + logs only" \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
    --tags Key=app,Value=carsido-maps --query Role.Arn --output text
  sleep 10
fi
aws iam put-role-policy --role-name $ROLE --policy-name least-privilege --policy-document "$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Sid":"Logs","Effect":"Allow","Action":["logs:CreateLogGroup","logs:CreateLogStream","logs:PutLogEvents"],
  "Resource":["arn:aws:logs:${REGION}:${ACCT}:log-group:/aws/lambda/${FN}","arn:aws:logs:${REGION}:${ACCT}:log-group:/aws/lambda/${FN}:*"]},
 {"Sid":"GoogleRoutesKey","Effect":"Allow","Action":"secretsmanager:GetSecretValue",
  "Resource":"arn:aws:secretsmanager:${REGION}:${ACCT}:secret:${SECRET}-??????"}
]}
JSON
)"
echo "✓ role $ROLE"

if ! aws lambda get-function --function-name $FN --region $REGION >/dev/null 2>&1; then
  TMP=$(mktemp -d)
  ( cd "$ROOT/functions/$FN" && zip -q -r "$TMP/f.zip" . -x '*.zip' 'node_modules/*' 'test.mjs' )
  for i in 1 2 3 4 5; do
    aws lambda create-function --function-name $FN --region $REGION --runtime nodejs22.x --handler index.handler \
      --role "arn:aws:iam::${ACCT}:role/${ROLE}" --zip-file "fileb://$TMP/f.zip" --timeout 10 --memory-size 256 \
      --description "In-app maps driving route (Google Routes API). DEV only." \
      --tags app=carsido-maps --query FunctionArn --output text && break
    sleep 8
  done
  rm -rf "$TMP"
  aws lambda wait function-active-v2 --function-name $FN --region $REGION
fi
aws lambda put-function-concurrency --function-name $FN --reserved-concurrent-executions 10 --region $REGION >/dev/null
aws lambda get-alias --function-name $FN --name Dev --region $REGION >/dev/null 2>&1 \
  || aws lambda create-alias --function-name $FN --name Dev --function-version '$LATEST' --region $REGION >/dev/null
echo "✓ function $FN (+ Dev -> \$LATEST, reserved concurrency 10)"

wire() { # API AUTH_ID STAGE...
  local API="$1" AUTH="$2"; shift 2
  local ROOT_ID MAPS RID
  ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/'].id" --output text)
  MAPS=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/maps'].id" --output text)
  [ -n "$MAPS" ] && [ "$MAPS" != "None" ] || MAPS=$(aws apigateway create-resource --rest-api-id $API --region $REGION --parent-id "$ROOT_ID" --path-part maps --query id --output text)
  RID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/maps/route'].id" --output text)
  [ -n "$RID" ] && [ "$RID" != "None" ] || RID=$(aws apigateway create-resource --rest-api-id $API --region $REGION --parent-id "$MAPS" --path-part route --query id --output text)
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method POST \
    --authorization-type COGNITO_USER_POOLS --authorizer-id "$AUTH" >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method POST \
    --type AWS_PROXY --integration-http-method POST \
    --uri "arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:Dev/invocations" >/dev/null
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --type MOCK \
    --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
  aws apigateway put-method-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
    --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
  aws apigateway put-integration-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
    --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'POST,OPTIONS'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
  echo "  ✓ $API /maps/route POST auth=$(aws apigateway get-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method POST --query authorizationType --output text)"
  aws lambda add-permission --function-name "$FN:Dev" --statement-id "apigw-${API}-maps-route" \
    --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
    --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${API}/*/POST/maps/route" --region $REGION >/dev/null 2>&1 \
    && echo "  ✓ grant $FN:Dev for $API" || echo "  · grant for $API already present"
  for S in "$@"; do
    for attempt in 1 2 3 4 5 6; do
      if ID=$(aws apigateway create-deployment --rest-api-id $API --region $REGION --stage-name "$S" \
          --description "maps/route (CarsidoMapsRoute)" --query id --output text 2>/dev/null); then
        echo "  ✓ $API stage $S -> $ID"; break
      fi
      [ "$attempt" = 6 ] && { echo "  ✗ $API $S FAILED"; exit 1; }
      sleep 12
    done
  done
}

echo "── consumer gateway 4mtzppkye5 ──"
wire 4mtzppkye5 e2tphp Dev dev
echo "── mechanic gateway h7g4lqgvof ──"
MAUTH=$(aws apigateway get-authorizers --rest-api-id h7g4lqgvof --region $REGION --query "items[?name=='CognitoMechanicAuthorizer'].id" --output text)
[ -n "$MAUTH" ] && [ "$MAUTH" != "None" ] || { echo "ABORT: CognitoMechanicAuthorizer missing"; exit 1; }
wire h7g4lqgvof "$MAUTH" dev
