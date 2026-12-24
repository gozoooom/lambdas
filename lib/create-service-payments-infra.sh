#!/usr/bin/env bash
#
# create-service-payments-infra.sh   (DEV ONLY, Stripe TEST mode)
#
# Round 3 payments for customer service requests (Dec 24 2026). Code: functions/CarsidoMechanicEngine/
# payments.mjs (rules), paymentsStore.mjs (I/O), stripeClient.mjs (REST). Contract: ROUND3-CONTRACT.md (A).
#
#   CarsidoServicePayment_dev   pk (HASH) + sk (RANGE): Stripe customer per Carsido customer, the ONE charge
#                               and ONE late fee per request, append-only audit rows, absorbed-budget counter,
#                               webhook de-dup (ttl). On-demand, PITR (money ledger).
#   IAM  inline policy "CarsidoMechanicEnginePayments" on CarsidoMechanicEngineRole (SEPARATE from the main
#        policy that lib/create-mechanic-engine-role.sh rewrites): the payment table (dev only) + the two
#        secrets it reads. Nothing else.
#   Secrets  zoooom/stripe/secret-key/dev (existing; sk_test_) and
#            carsido/stripe/mechanic-connect-webhook-secret/dev (created here from the new endpoint).
#   Gateway h7g4lqgvof:
#     /ServicePayments       GET POST   CognitoCustomerAuthorizer   OPTIONS MOCK
#     /StripeConnectWebhook  POST       PUBLIC (Stripe-Signature verified in code)
#     /MechanicConnectReturn GET        PUBLIC 302 bounce into the mechanic app scheme (Stripe refuses app schemes)
#   Stripe (TEST): a Connect webhook endpoint (connect=true) -> https://h7g4lqgvof.../dev/StripeConnectWebhook
#     for account.updated, payment_intent.succeeded|payment_failed|requires_action, charge.refunded.
#     Dev and staging share the Stripe test account: the code ignores events whose metadata.env != its env.
#
# Deploys ONLY the dev stage. Never touches staging/prod tables, aliases, stages or a live key.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539; API=h7g4lqgvof; FN=CarsidoMechanicEngine; ROLE=CarsidoMechanicEngineRole
ENV=dev; STAGE=dev
T="arn:aws:dynamodb:${REGION}:${ACCT}:table"
WH_SECRET="carsido/stripe/mechanic-connect-webhook-secret/${ENV}"

# ── table ──
TBL="CarsidoServicePayment_${ENV}"
if aws dynamodb describe-table --table-name "$TBL" --region "$REGION" >/dev/null 2>&1; then echo "✓ $TBL exists"; else
  aws dynamodb create-table --region "$REGION" --table-name "$TBL" \
    --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S \
    --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE \
    --billing-mode PAY_PER_REQUEST --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV \
    --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$TBL" --region "$REGION"
fi
aws dynamodb update-continuous-backups --table-name "$TBL" --region "$REGION" \
  --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true >/dev/null && echo "  PITR on"
aws dynamodb update-time-to-live --table-name "$TBL" --region "$REGION" \
  --time-to-live-specification Enabled=true,AttributeName=ttl >/dev/null 2>&1 && echo "  TTL on (ttl)" || echo "  TTL already on"

# ── Stripe Connect webhook endpoint (TEST key only) ──
if aws secretsmanager describe-secret --secret-id "$WH_SECRET" --region "$REGION" >/dev/null 2>&1; then
  echo "✓ $WH_SECRET exists (endpoint already registered)"
else
  K=$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "zoooom/stripe/secret-key/${ENV}" --query SecretString --output text)
  case "$K" in sk_test_*) ;; *) echo "ABORT: zoooom/stripe/secret-key/${ENV} is not a TEST key"; exit 1;; esac
  RESP=$(curl -s https://api.stripe.com/v1/webhook_endpoints -u "$K:" \
    --data-urlencode "url=https://${API}.execute-api.${REGION}.amazonaws.com/${STAGE}/StripeConnectWebhook" \
    -d connect=true -d "description=Carsido mechanic service payments (${ENV})" \
    -d "enabled_events[]=account.updated" -d "enabled_events[]=payment_intent.succeeded" \
    -d "enabled_events[]=payment_intent.payment_failed" -d "enabled_events[]=payment_intent.requires_action" \
    -d "enabled_events[]=charge.refunded" -d "metadata[app]=carsido-mechanic" -d "metadata[env]=${ENV}")
  unset K
  WHID=$(echo "$RESP" | python3 -c "import json,sys;print(json.load(sys.stdin).get('id',''))")
  WHSEC=$(echo "$RESP" | python3 -c "import json,sys;print(json.load(sys.stdin).get('secret',''))")
  [ -n "$WHSEC" ] || { echo "ABORT: webhook endpoint not created: $(echo "$RESP" | python3 -c "import json,sys;print(json.load(sys.stdin).get('error',{}).get('message'))")"; exit 1; }
  aws secretsmanager create-secret --region "$REGION" --name "$WH_SECRET" --secret-string "$WHSEC" \
    --description "Signing secret of Stripe Connect webhook ${WHID} (TEST) -> CarsidoMechanicEngine /StripeConnectWebhook (${ENV})" \
    --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV >/dev/null
  unset WHSEC
  echo "✓ Stripe webhook $WHID registered; signing secret stored in $WH_SECRET"
fi

# ── IAM (separate inline policy, least privilege) ──
SEC_ARNS=$(for S in "zoooom/stripe/secret-key/${ENV}" "$WH_SECRET"; do
  aws secretsmanager describe-secret --secret-id "$S" --region "$REGION" --query ARN --output text; done | sed 's/.*/"&"/' | paste -sd, -)
aws iam put-role-policy --role-name $ROLE --policy-name CarsidoMechanicEnginePayments --policy-document "$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Sid":"PaymentTableDev","Effect":"Allow","Action":["dynamodb:GetItem","dynamodb:PutItem","dynamodb:UpdateItem","dynamodb:DeleteItem","dynamodb:Query"],
  "Resource":"${T}/CarsidoServicePayment_${ENV}"},
 {"Sid":"StripeSecretsDev","Effect":"Allow","Action":"secretsmanager:GetSecretValue","Resource":[${SEC_ARNS}]}
]}
JSON
)"
echo "✓ $ROLE inline policy CarsidoMechanicEnginePayments"

# ── gateway routes ──
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='CognitoCustomerAuthorizer'].id" --output text)
[ -n "$AUTH_ID" ] && [ "$AUTH_ID" != "None" ] || { echo "ABORT: CognitoCustomerAuthorizer missing (run create-service-requests-infra.sh)"; exit 1; }
ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --query "items[?path=='/'].id" --output text)
URI="arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:\${stageVariables.lambdaAlias}/invocations"
route() {
  local P="$1" METHODS="$2" AUTH="$3" CORS="$4"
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
  [ "$CORS" = "cors" ] || return 0
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --type MOCK \
    --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
  aws apigateway put-method-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
    --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
  aws apigateway put-integration-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
    --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'GET,POST,OPTIONS'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
  echo "  ✓ /$P OPTIONS (MOCK)"
}
route ServicePayments "GET POST" customer cors
route StripeConnectWebhook "POST" public nocors
route MechanicConnectReturn "GET" public nocors

echo "── deploy stage $STAGE only ──"
for attempt in 1 2 3 4 5 6; do
  if ID=$(aws apigateway create-deployment --rest-api-id $API --region $REGION --stage-name $STAGE \
      --description "Service payments (customer authorizer) + Stripe Connect webhook" --query id --output text 2>/dev/null); then
    echo "  ✓ $STAGE -> $ID"; exit 0
  fi
  sleep 12
done
echo "  ✗ deployment FAILED"; exit 1
