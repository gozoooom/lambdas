#!/usr/bin/env bash
#
# create-service-requests-infra.sh   (DEV ONLY)
#
# Customer service requests with HYBRID pricing + the $25 voucher (Dec 24 2026).
# Code: functions/CarsidoMechanicEngine/serviceRequests*.mjs. Contract: REQUESTS-CONTRACT.md.
#
#   CarsidoMechanicQuoteInvite_dev  mechanicUserId (HASH) + requestId (RANGE): which matched
#                                   mechanics were asked to quote. On-demand, PITR.
#   CarsidoServiceVoucher_dev       customerUserId (HASH) + entry (RANGE). entry "voucher" =
#                                   the one claim per customer ever; "evt#<iso>#<kind>#<req>" =
#                                   append-only ledger rows. On-demand, PITR (money ledger).
#   Request rows reuse CarsidoMechanicRequest_dev (kind "service"; CustomerIndex for "mine").
#
#   CognitoCustomerAuthorizer on h7g4lqgvof: COGNITO_USER_POOLS over the CUSTOMER pools of
#   all three envs (one gateway, three stages, one authorizer per method), exactly like
#   CognitoMechanicAuthorizer; customerAuth.mjs binds the token's issuer to the alias's env.
#   /ServiceRequests   GET POST  customer authorizer   OPTIONS MOCK (never authorized)
#   /ServiceVoucher    GET POST  customer authorizer   OPTIONS MOCK
#   /ServicePricePreview  POST   PUBLIC (signed-out intake price; no voucher)   OPTIONS MOCK
#   all -> CarsidoMechanicEngine:${stageVariables.lambdaAlias}; the existing invoke grant
#   (source */*/*) covers them.
#
# Deploys ONLY the dev stage. Staging/prod keep their deployments until a promote; create
# their tables (ENV=staging|prod) right before that promote.
# IAM: lib/create-mechanic-engine-role.sh (ServiceVoucher, ServiceRecords, Ses statements).
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539; API=h7g4lqgvof; FN=CarsidoMechanicEngine
ENV=dev; STAGE=dev
CUSTOMER_POOLS=(us-west-2_YbCcOFoOH us-west-2_MBEiUbUEv us-west-2_aWEnHDaAh)  # dev staging prod (lib/env-config-check.sh)

mk_table() {
  local T="$1" H="$2" R="$3"
  if aws dynamodb describe-table --table-name "$T" --region "$REGION" >/dev/null 2>&1; then echo "✓ $T exists"; else
    aws dynamodb create-table --region "$REGION" --table-name "$T" \
      --attribute-definitions AttributeName=$H,AttributeType=S AttributeName=$R,AttributeType=S \
      --key-schema AttributeName=$H,KeyType=HASH AttributeName=$R,KeyType=RANGE \
      --billing-mode PAY_PER_REQUEST --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV \
      --query 'TableDescription.TableStatus' --output text
    aws dynamodb wait table-exists --table-name "$T" --region "$REGION"
  fi
  aws dynamodb update-continuous-backups --table-name "$T" --region "$REGION" \
    --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true >/dev/null && echo "  PITR on"
}
mk_table "CarsidoMechanicQuoteInvite_${ENV}" mechanicUserId requestId
mk_table "CarsidoServiceVoucher_${ENV}" customerUserId entry

echo "── CognitoCustomerAuthorizer on $API ──"
NAME=CognitoCustomerAuthorizer
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='$NAME'].id" --output text)
if [ -z "$AUTH_ID" ] || [ "$AUTH_ID" = "None" ]; then
  ARNS=(); for P in "${CUSTOMER_POOLS[@]}"; do ARNS+=("arn:aws:cognito-idp:${REGION}:${ACCT}:userpool/${P}"); done
  AUTH_ID=$(aws apigateway create-authorizer --rest-api-id $API --region $REGION --name $NAME --type COGNITO_USER_POOLS \
    --provider-arns "${ARNS[@]}" --identity-source 'method.request.header.Authorization' --query id --output text)
  echo "  → created $AUTH_ID"
else echo "  ✓ exists ($AUTH_ID)"; fi

ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --query "items[?path=='/'].id" --output text)
URI="arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:\${stageVariables.lambdaAlias}/invocations"
route() {
  local P="$1" METHODS="$2" AUTH="$3"
  local RID; RID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/$P'].id" --output text)
  if [ -z "$RID" ] || [ "$RID" = "None" ]; then
    RID=$(aws apigateway create-resource --rest-api-id $API --region $REGION --parent-id "$ROOT_ID" --path-part "$P" --query id --output text)
  fi
  for M in $METHODS; do
    if [ "$AUTH" = "customer" ]; then
      aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
        --authorization-type COGNITO_USER_POOLS --authorizer-id "$AUTH_ID" >/dev/null 2>&1 || \
      aws apigateway update-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
        --patch-operations op=replace,path=/authorizationType,value=COGNITO_USER_POOLS op=replace,path=/authorizerId,value=$AUTH_ID >/dev/null
    else
      aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M --authorization-type NONE >/dev/null 2>&1 || true
    fi
    aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
      --type AWS_PROXY --integration-http-method POST --uri "$URI" >/dev/null
    echo "  ✓ /$P $M auth=$(aws apigateway get-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M --query authorizationType --output text)"
  done
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --type MOCK \
    --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
  aws apigateway put-method-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
    --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
  aws apigateway put-integration-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
    --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'GET,POST,OPTIONS'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
  echo "  ✓ /$P OPTIONS (MOCK)"
}
route ServiceRequests "GET POST" customer
route ServiceVoucher "GET POST" customer
route ServicePricePreview "POST" public

echo "── deploy stage $STAGE only ──"
for attempt in 1 2 3 4 5 6; do
  if ID=$(aws apigateway create-deployment --rest-api-id $API --region $REGION --stage-name $STAGE \
      --description "Service requests + voucher (customer authorizer)" --query id --output text 2>/dev/null); then
    echo "  ✓ $STAGE -> $ID"; exit 0
  fi
  sleep 12
done
echo "  ✗ deployment FAILED"; exit 1
