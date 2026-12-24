#!/usr/bin/env bash
#
# create-service-policy-infra.sh   (DEV ONLY)
#
# Round 3, backend B (Dec 24 2026): cancellation policy, offenders, reminders, live location, web push,
# diagnostic findings for customer service requests. Code: functions/CarsidoMechanicEngine/
# {policy,offenders,reminders,liveLocation,webPush,findings,serviceExtras}.mjs.
#
#   CarsidoServiceOffense_dev        subject (HASH) + entry (RANGE). Append-only offender ledger + one
#                                    "standing" row per subject. GSI StandingIndex (subjectType, lastAt),
#                                    sparse (only standing rows). On-demand, PITR.
#   CarsidoMechanicLocation_dev      jobId (HASH). The mechanic's LATEST position for a booked job only;
#                                    TTL attribute expiresAt (liveLocation.positionTtlMinutes). No PITR (no history kept).
#   CarsidoWebPushSubscription_dev   customerUserId (HASH) + subId (RANGE, sha256 of the endpoint). On-demand.
#   CarsidoMechanicRequest_dev       + GSI ReminderIndex (remindPk, remindAt) KEYS_ONLY, sparse: the every-minute
#                                    sweep (CarsidoMechanicOfferSweep-Dev, unchanged) reads only due reminders.
#   Secrets Manager carsido/webpush/vapid-dev   VAPID key pair {publicKey, privateKey, subject} generated here
#                                    (node:crypto, P-256). Never printed. Rotating it invalidates every browser
#                                    subscription (they re-subscribe on the next visit).
#   IAM  separate inline policy CarsidoMechanicEngineRound3B on CarsidoMechanicEngineRole (the main policy is
#        shared with other work): offense ledger Get/Put/Update/Query (NO Delete: append-only), web push
#        subscriptions, the VAPID secret (GetSecretValue on carsido/webpush/vapid-* only), findings photos
#        (s3 Put/Get on .../findings/* of the existing private credentials bucket). The location table and the
#        ReminderIndex are already covered by CarsidoMechanic* in the main policy.
#   Gateway h7g4lqgvof: /ServicePush GET POST (CognitoCustomerAuthorizer) + OPTIONS MOCK -> engine alias;
#        deploys the DEV stage only.
#   Config: seeds the new keys (cancellationPolicy, offenderPolicy, reminders, liveLocation) on Dev only if missing.
#
# Staging/prod: nothing here touches them. A promote must create their tables, secret, policy lines and routes.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539; API=h7g4lqgvof; FN=CarsidoMechanicEngine; ROLE=CarsidoMechanicEngineRole
ENV=dev; STAGE=dev
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

table2() { # name hash range [pitr]
  local T="$1" H="$2" R="$3"
  if aws dynamodb describe-table --table-name "$T" --region "$REGION" >/dev/null 2>&1; then echo "✓ $T exists"; else
    aws dynamodb create-table --region "$REGION" --table-name "$T" \
      --attribute-definitions AttributeName=$H,AttributeType=S AttributeName=$R,AttributeType=S \
      --key-schema AttributeName=$H,KeyType=HASH AttributeName=$R,KeyType=RANGE \
      --billing-mode PAY_PER_REQUEST --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV --query 'TableDescription.TableStatus' --output text
    aws dynamodb wait table-exists --table-name "$T" --region "$REGION"
  fi
  if [ "${4:-}" = "pitr" ]; then aws dynamodb update-continuous-backups --table-name "$T" --region "$REGION" \
    --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true >/dev/null && echo "  PITR on"; fi
}

echo "── tables ──"
OFF="CarsidoServiceOffense_${ENV}"
if aws dynamodb describe-table --table-name "$OFF" --region "$REGION" >/dev/null 2>&1; then echo "✓ $OFF exists"; else
  aws dynamodb create-table --region "$REGION" --table-name "$OFF" \
    --attribute-definitions AttributeName=subject,AttributeType=S AttributeName=entry,AttributeType=S AttributeName=subjectType,AttributeType=S AttributeName=lastAt,AttributeType=S \
    --key-schema AttributeName=subject,KeyType=HASH AttributeName=entry,KeyType=RANGE \
    --global-secondary-indexes '[{"IndexName":"StandingIndex","KeySchema":[{"AttributeName":"subjectType","KeyType":"HASH"},{"AttributeName":"lastAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}}]' \
    --billing-mode PAY_PER_REQUEST --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$OFF" --region "$REGION"
fi
aws dynamodb update-continuous-backups --table-name "$OFF" --region "$REGION" --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true >/dev/null && echo "  PITR on"

LOC="CarsidoMechanicLocation_${ENV}"
if aws dynamodb describe-table --table-name "$LOC" --region "$REGION" >/dev/null 2>&1; then echo "✓ $LOC exists"; else
  aws dynamodb create-table --region "$REGION" --table-name "$LOC" --attribute-definitions AttributeName=jobId,AttributeType=S \
    --key-schema AttributeName=jobId,KeyType=HASH --billing-mode PAY_PER_REQUEST --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV \
    --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$LOC" --region "$REGION"
fi
TTL=$(aws dynamodb describe-time-to-live --table-name "$LOC" --region "$REGION" --query 'TimeToLiveDescription.TimeToLiveStatus' --output text)
[ "$TTL" = "ENABLED" ] || aws dynamodb update-time-to-live --table-name "$LOC" --region "$REGION" --time-to-live-specification Enabled=true,AttributeName=expiresAt >/dev/null
echo "  TTL expiresAt on"

table2 "CarsidoWebPushSubscription_${ENV}" customerUserId subId

REQ="CarsidoMechanicRequest_${ENV}"
if aws dynamodb describe-table --table-name "$REQ" --region "$REGION" --query 'Table.GlobalSecondaryIndexes[].IndexName' --output text | grep -q ReminderIndex; then
  echo "✓ $REQ ReminderIndex exists"
else
  aws dynamodb update-table --table-name "$REQ" --region "$REGION" \
    --attribute-definitions AttributeName=remindPk,AttributeType=S AttributeName=remindAt,AttributeType=S \
    --global-secondary-index-updates '[{"Create":{"IndexName":"ReminderIndex","KeySchema":[{"AttributeName":"remindPk","KeyType":"HASH"},{"AttributeName":"remindAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"KEYS_ONLY"}}}]' \
    --query 'TableDescription.TableStatus' --output text
  echo "  … ReminderIndex creating (backfill takes a few minutes)"
fi

echo "── VAPID secret ──"
SECRET="carsido/webpush/vapid-${ENV}"
if aws secretsmanager describe-secret --secret-id "$SECRET" --region "$REGION" >/dev/null 2>&1; then echo "✓ $SECRET exists (not rotated)"; else
  TMP=$(mktemp); chmod 600 "$TMP"
  node --input-type=module -e "import('$ROOT/functions/CarsidoMechanicEngine/webPush.mjs').then(m=>{const k=m.generateVapidKeys();process.stdout.write(JSON.stringify({...k,subject:'mailto:noreply@zoooom.app'}))})" > "$TMP"
  aws secretsmanager create-secret --name "$SECRET" --region "$REGION" --description "Carsido consumer web push VAPID keys ($ENV)" \
    --secret-string "file://$TMP" --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV --query Name --output text
  rm -f "$TMP"
fi

echo "── IAM (inline policy CarsidoMechanicEngineRound3B) ──"
T="arn:aws:dynamodb:${REGION}:${ACCT}:table"
aws iam put-role-policy --role-name $ROLE --policy-name CarsidoMechanicEngineRound3B --policy-document "{
 \"Version\":\"2012-10-17\",\"Statement\":[
  {\"Sid\":\"OffenseLedgerAppendOnly\",\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\",\"dynamodb:PutItem\",\"dynamodb:UpdateItem\",\"dynamodb:Query\"],
   \"Resource\":[\"${T}/CarsidoServiceOffense_*\",\"${T}/CarsidoServiceOffense_*/index/*\"]},
  {\"Sid\":\"WebPushSubscriptions\",\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\",\"dynamodb:PutItem\",\"dynamodb:UpdateItem\",\"dynamodb:DeleteItem\",\"dynamodb:Query\"],
   \"Resource\":\"${T}/CarsidoWebPushSubscription_*\"},
  {\"Sid\":\"VapidSecret\",\"Effect\":\"Allow\",\"Action\":\"secretsmanager:GetSecretValue\",\"Resource\":\"arn:aws:secretsmanager:${REGION}:${ACCT}:secret:carsido/webpush/vapid-*\"},
  {\"Sid\":\"FindingsPhotos\",\"Effect\":\"Allow\",\"Action\":[\"s3:PutObject\",\"s3:GetObject\"],\"Resource\":\"arn:aws:s3:::carsido-mechanic-credentials-*-${ACCT}/findings/*\"},
  {\"Sid\":\"ShopNameReadDev\",\"Effect\":\"Allow\",\"Action\":\"dynamodb:GetItem\",\"Resource\":\"${T}/ZoooomMasterMechanic_dev\"},
  {\"Sid\":\"DiagnosisRecordReplaceDev\",\"Effect\":\"Allow\",\"Action\":\"dynamodb:PutItem\",\"Resource\":\"${T}/ZoooomServiceRecord_dev\"}
 ]}"
echo "  ✓ policy set"

echo "── /ServicePush on $API ──"
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='CognitoCustomerAuthorizer'].id" --output text)
[ -n "$AUTH_ID" ] && [ "$AUTH_ID" != "None" ] || { echo "ABORT: CognitoCustomerAuthorizer missing (lib/create-service-requests-infra.sh)"; exit 1; }
ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --query "items[?path=='/'].id" --output text)
URI="arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:\${stageVariables.lambdaAlias}/invocations"
RID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/ServicePush'].id" --output text)
if [ -z "$RID" ] || [ "$RID" = "None" ]; then
  RID=$(aws apigateway create-resource --rest-api-id $API --region $REGION --parent-id "$ROOT_ID" --path-part ServicePush --query id --output text)
fi
for M in GET POST; do
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
    --authorization-type COGNITO_USER_POOLS --authorizer-id "$AUTH_ID" >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
    --type AWS_PROXY --integration-http-method POST --uri "$URI" >/dev/null
  echo "  ✓ /ServicePush $M auth=$(aws apigateway get-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M --query authorizationType --output text)"
done
aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --type MOCK \
  --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
aws apigateway put-method-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
  --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
aws apigateway put-integration-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
  --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'GET,POST,OPTIONS'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
echo "  ✓ /ServicePush OPTIONS (MOCK)"
for attempt in 1 2 3 4 5 6; do
  if ID=$(aws apigateway create-deployment --rest-api-id $API --region $REGION --stage-name $STAGE \
      --description "Round 3 B: /ServicePush (customer authorizer)" --query id --output text 2>/dev/null); then
    echo "  ✓ stage $STAGE -> $ID"; break
  fi
  sleep 12
done

echo "── config seed (Dev, missing keys only) ──"
OUT=$(mktemp)
aws lambda invoke --region "$REGION" --function-name "$FN:Dev" --cli-binary-format raw-in-base64-out \
  --payload '{"action":"config-seed","changedBy":"infra:create-service-policy-infra"}' "$OUT" >/dev/null
cat "$OUT"; echo; rm -f "$OUT"
