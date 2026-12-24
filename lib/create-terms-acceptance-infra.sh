#!/usr/bin/env bash
#
# create-terms-acceptance-infra.sh   (DEV ONLY, Dec 24 2026)
#
# Versioned terms acceptance for customers and mechanics (mobile mechanic service terms DRAFT).
# Code: functions/CarsidoTermsAcceptance. Idempotent: safe to re-run.
#
#   Table  CarsidoTermsAcceptance_dev   subject (HASH) + sk (RANGE), on-demand, PITR.
#          Append-only: acceptance rows "customer#<sub>" / "mechanic#<sub>", sk "<acceptedAt>#<doc>@<version>";
#          config rows "config#terms", sk "v#<10-digit version>" (lib/terms-config.sh writes them).
#   Role   CarsidoTermsAcceptanceRole: Query + GetItem + PutItem on that ONE table (no Update/Delete,
#          so the function cannot rewrite or remove an acceptance), its own log group. Nothing else.
#   Lambda CarsidoTermsAcceptance ($LATEST) + alias Dev -> $LATEST. No Staging/Prod alias yet, so the
#          staging/prod stages cannot reach it even if a route were deployed there.
#   Routes on h7g4lqgvof (stage variable lambdaAlias picks the alias):
#     /TermsStatus          GET   CognitoCustomerAuthorizer
#     /TermsAccept          POST  CognitoCustomerAuthorizer
#     /MechanicTermsStatus  GET   CognitoMechanicAuthorizer
#     /MechanicTermsAccept  POST  CognitoMechanicAuthorizer
#     OPTIONS MOCK on each (never authorized)
#   Deploys ONLY the dev stage (a deployment snapshots every resource of the API, so staging/prod
#   are never redeployed from here).
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539; API=h7g4lqgvof; FN=CarsidoTermsAcceptance
ENV=dev; STAGE=dev; TABLE="CarsidoTermsAcceptance_${ENV}"; ROLE=CarsidoTermsAcceptanceRole
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "── table $TABLE ──"
if aws dynamodb describe-table --table-name "$TABLE" --region "$REGION" >/dev/null 2>&1; then echo "  ✓ exists"; else
  aws dynamodb create-table --region "$REGION" --table-name "$TABLE" \
    --attribute-definitions AttributeName=subject,AttributeType=S AttributeName=sk,AttributeType=S \
    --key-schema AttributeName=subject,KeyType=HASH AttributeName=sk,KeyType=RANGE \
    --billing-mode PAY_PER_REQUEST --tags Key=app,Value=carsido-terms Key=env,Value=$ENV \
    --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$TABLE" --region "$REGION"
fi
aws dynamodb update-continuous-backups --table-name "$TABLE" --region "$REGION" \
  --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true >/dev/null && echo "  PITR on"

echo "── role $ROLE ──"
if ! aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  aws iam create-role --role-name "$ROLE" --description "CarsidoTermsAcceptance: append-only terms log (dev)" \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  echo "  → created"; sleep 10
fi
aws iam put-role-policy --role-name "$ROLE" --policy-name terms-acceptance --policy-document "{
  \"Version\": \"2012-10-17\",
  \"Statement\": [
    {\"Sid\": \"TermsLogAppendAndRead\", \"Effect\": \"Allow\",
     \"Action\": [\"dynamodb:Query\", \"dynamodb:GetItem\", \"dynamodb:PutItem\"],
     \"Resource\": \"arn:aws:dynamodb:${REGION}:${ACCT}:table/${TABLE}\"},
    {\"Sid\": \"OwnLogs\", \"Effect\": \"Allow\",
     \"Action\": [\"logs:CreateLogGroup\", \"logs:CreateLogStream\", \"logs:PutLogEvents\"],
     \"Resource\": [\"arn:aws:logs:${REGION}:${ACCT}:log-group:/aws/lambda/${FN}\", \"arn:aws:logs:${REGION}:${ACCT}:log-group:/aws/lambda/${FN}:*\"]}
  ]}"
echo "  ✓ policy (Query/GetItem/PutItem on $TABLE + own logs)"

echo "── function $FN ──"
TMP=$(mktemp -d); ( cd "$ROOT/functions/$FN" && zip -q -r "$TMP/f.zip" . -x 'test.mjs' 'node_modules/*' )
if ! aws lambda get-function --function-name "$FN" --region "$REGION" >/dev/null 2>&1; then
  aws lambda create-function --function-name "$FN" --region "$REGION" --runtime nodejs22.x --handler index.handler \
    --role "arn:aws:iam::${ACCT}:role/${ROLE}" --zip-file "fileb://$TMP/f.zip" --timeout 10 --memory-size 256 \
    --tags app=carsido-terms --query FunctionArn --output text
  aws lambda wait function-active-v2 --function-name "$FN" --region "$REGION"
else
  echo "  ✓ exists (code: lib/deploy.sh $FN)"
fi
rm -rf "$TMP"
aws lambda get-alias --function-name "$FN" --name Dev --region "$REGION" >/dev/null 2>&1 || \
  aws lambda create-alias --function-name "$FN" --name Dev --function-version '$LATEST' --region "$REGION" --query AliasArn --output text
for P in TermsStatus TermsAccept MechanicTermsStatus MechanicTermsAccept; do
  aws lambda add-permission --function-name "$FN" --qualifier Dev --region "$REGION" --statement-id "apigw-dev-$P" \
    --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
    --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${API}/dev/*/${P}" >/dev/null 2>&1 && echo "  ✓ invoke grant /$P (dev stage only)" || echo "  ✓ grant /$P exists"
done

echo "── routes on $API ──"
CUST_AUTH=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='CognitoCustomerAuthorizer'].id" --output text)
MECH_AUTH=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='CognitoMechanicAuthorizer'].id" --output text)
[ -n "$CUST_AUTH" ] && [ -n "$MECH_AUTH" ] || { echo "ABORT: authorizers missing"; exit 1; }
ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/'].id" --output text)
URI="arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:\${stageVariables.lambdaAlias}/invocations"
route() {
  local P="$1" M="$2" AUTH_ID="$3"
  local RID; RID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/$P'].id" --output text)
  if [ -z "$RID" ] || [ "$RID" = "None" ]; then
    RID=$(aws apigateway create-resource --rest-api-id $API --region $REGION --parent-id "$ROOT_ID" --path-part "$P" --query id --output text)
  fi
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
    --authorization-type COGNITO_USER_POOLS --authorizer-id "$AUTH_ID" >/dev/null 2>&1 || \
  aws apigateway update-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
    --patch-operations op=replace,path=/authorizationType,value=COGNITO_USER_POOLS op=replace,path=/authorizerId,value=$AUTH_ID >/dev/null
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
    --type AWS_PROXY --integration-http-method POST --uri "$URI" >/dev/null
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --type MOCK \
    --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
  aws apigateway put-method-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
    --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
  aws apigateway put-integration-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
    --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'GET,POST,OPTIONS'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
  echo "  ✓ /$P $M auth=$(aws apigateway get-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M --query authorizerId --output text) + OPTIONS"
}
route TermsStatus GET "$CUST_AUTH"
route TermsAccept POST "$CUST_AUTH"
route MechanicTermsStatus GET "$MECH_AUTH"
route MechanicTermsAccept POST "$MECH_AUTH"

echo "── deploy stage $STAGE only ──"
for attempt in 1 2 3 4 5 6; do
  if ID=$(aws apigateway create-deployment --rest-api-id $API --region $REGION --stage-name $STAGE \
      --description "Terms acceptance routes (customer + mechanic)" --query id --output text 2>/dev/null); then
    echo "  ✓ $STAGE -> $ID"; exit 0
  fi
  sleep 12
done
echo "  ✗ deployment FAILED"; exit 1
