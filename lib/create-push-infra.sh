#!/usr/bin/env bash
#
# create-push-infra.sh   (DEV ONLY)
#
# Staff push campaigns (Dec 25 2026): functions/ZoooomInternalPush + functions/ZoooomPushEvent.
#
#   Tables (on-demand):
#     ZoooomPushCampaign_dev  campaignId (HASH); GSI kind-createdAt-index (kind, createdAt) — campaigns + templates
#     ZoooomPushEvent_dev     pushId (HASH) + kind (RANGE); GSI campaignId-index (campaignId, kind),
#                             GSI messageId-index (messageId) — per-device send rows, provider delivery,
#                             app engagement (received/opened/dismissed/action#<id>)
#   Roles:
#     ZoooomInternalPushRole      lambda: tables above (rw), audience tables (read), token table delete,
#                                 mechanic profile update (dead Expo tokens), sns:Publish/DeleteEndpoint (SNS authorizes
#                                 a publish to an endpoint against its PLATFORM APP arn, so both are listed),
#                                 scheduler create/delete (push-dev-*), iam:PassRole scheduler role, self-invoke
#     ZoooomPushEventRole         lambda: event table put/get, campaign table update
#     ZoooomPushSchedulerRole     scheduler.amazonaws.com: invoke ZoooomInternalPush:Dev only
#     ZoooomSnsDeliveryLogsRole   sns.amazonaws.com: write CloudWatch Logs (delivery status)
#   Functions: $LATEST + alias Dev for both.
#   SNS delivery status logging (100% success sample) on the two DEV platform apps
#     app/GCM/zoooomMobile-android (also used by STAGING's mobileRegisterToken; logs only),
#     app/APNS/carsido-consumer-ios-dev
#   and a CloudWatch Logs subscription on their log groups -> ZoooomInternalPush:Dev (delivery rows).
#   Routes:
#     internal staff API 0ntan6ver9 (stage dev):  /push GET POST, /push/audience POST, /push/campaign GET,
#       /push/templates GET, /push/users GET, /push/devices GET  (ZoooomInternalStaffAuth; OPTIONS MOCK)
#     consumer API 4mtzppkye5 (stages dev + Dev, both dev): POST /push_notifications/event (CognitoAuthorizerDev)
#     mechanic API h7g4lqgvof (stage dev ONLY):  POST /push_notifications/event (CognitoMechanicAuthorizer,
#       integration ZoooomPushEvent:${stageVariables.lambdaAlias}; only the Dev alias exists/is granted,
#       so a future staging/prod deployment fails closed instead of writing to the dev table)
#
# Idempotent. Never touches staging/prod stages, aliases or tables.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539
ENV=dev
STAFF_POOL_ID=us-west-2_TXqy6UVpM
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CT="ZoooomPushCampaign_${ENV}"; ET="ZoooomPushEvent_${ENV}"
FN=ZoooomInternalPush; EFN=ZoooomPushEvent
IOS_APP="arn:aws:sns:${REGION}:${ACCT}:app/APNS/carsido-consumer-ios-dev"
AND_APP="arn:aws:sns:${REGION}:${ACCT}:app/GCM/zoooomMobile-android"
TBL="arn:aws:dynamodb:${REGION}:${ACCT}:table"

echo "── tables ──"
if ! aws dynamodb describe-table --table-name "$CT" --region "$REGION" >/dev/null 2>&1; then
  aws dynamodb create-table --region "$REGION" --table-name "$CT" --billing-mode PAY_PER_REQUEST \
    --attribute-definitions AttributeName=campaignId,AttributeType=S AttributeName=kind,AttributeType=S AttributeName=createdAt,AttributeType=S \
    --key-schema AttributeName=campaignId,KeyType=HASH \
    --global-secondary-indexes '[{"IndexName":"kind-createdAt-index","KeySchema":[{"AttributeName":"kind","KeyType":"HASH"},{"AttributeName":"createdAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}}]' \
    --tags Key=app,Value=carsido-push Key=env,Value=$ENV --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$CT" --region "$REGION"
fi; echo "  ✓ $CT"
if ! aws dynamodb describe-table --table-name "$ET" --region "$REGION" >/dev/null 2>&1; then
  aws dynamodb create-table --region "$REGION" --table-name "$ET" --billing-mode PAY_PER_REQUEST \
    --attribute-definitions AttributeName=pushId,AttributeType=S AttributeName=kind,AttributeType=S AttributeName=campaignId,AttributeType=S AttributeName=messageId,AttributeType=S \
    --key-schema AttributeName=pushId,KeyType=HASH AttributeName=kind,KeyType=RANGE \
    --global-secondary-indexes '[{"IndexName":"campaignId-index","KeySchema":[{"AttributeName":"campaignId","KeyType":"HASH"},{"AttributeName":"kind","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}},{"IndexName":"messageId-index","KeySchema":[{"AttributeName":"messageId","KeyType":"HASH"}],"Projection":{"ProjectionType":"ALL"}}]' \
    --tags Key=app,Value=carsido-push Key=env,Value=$ENV --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$ET" --region "$REGION"
fi; echo "  ✓ $ET"

mkrole() { # name service [nocondition]
  local cond=",\"Condition\":{\"StringEquals\":{\"aws:SourceAccount\":\"${ACCT}\"}}"; [ "${3:-}" = "nocondition" ] && cond=""
  aws iam get-role --role-name "$1" >/dev/null 2>&1 || {
    aws iam create-role --role-name "$1" --assume-role-policy-document \
      "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"$2\"},\"Action\":\"sts:AssumeRole\"${cond}}]}" \
      --tags Key=app,Value=carsido-push >/dev/null; echo "  ✓ created $1"; sleep 8; }
}
echo "── roles ──"
mkrole ZoooomInternalPushRole lambda.amazonaws.com
aws iam attach-role-policy --role-name ZoooomInternalPushRole --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
aws iam put-role-policy --role-name ZoooomInternalPushRole --policy-name InternalPushDev --policy-document "{
 \"Version\":\"2012-10-17\",\"Statement\":[
  {\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\",\"dynamodb:PutItem\",\"dynamodb:UpdateItem\",\"dynamodb:DeleteItem\",\"dynamodb:Query\"],
   \"Resource\":[\"${TBL}/${CT}\",\"${TBL}/${CT}/index/*\",\"${TBL}/${ET}\",\"${TBL}/${ET}/index/*\"]},
  {\"Effect\":\"Allow\",\"Action\":[\"dynamodb:Scan\",\"dynamodb:Query\",\"dynamodb:GetItem\"],
   \"Resource\":[\"${TBL}/ZoooomUser_${ENV}\",\"${TBL}/MobileNotificationToken_${ENV}\",\"${TBL}/ZoooomVehicle_${ENV}\",\"${TBL}/ZoooomVehicleListing_${ENV}\",\"${TBL}/KycSession_${ENV}\",\"${TBL}/CarsidoMechanicProfile_${ENV}\"]},
  {\"Effect\":\"Allow\",\"Action\":\"dynamodb:DeleteItem\",\"Resource\":\"${TBL}/MobileNotificationToken_${ENV}\"},
  {\"Effect\":\"Allow\",\"Action\":\"dynamodb:UpdateItem\",\"Resource\":\"${TBL}/CarsidoMechanicProfile_${ENV}\"},
  {\"Effect\":\"Allow\",\"Action\":[\"sns:Publish\",\"sns:DeleteEndpoint\"],\"Resource\":[\"${IOS_APP}\",\"${AND_APP}\",\"arn:aws:sns:${REGION}:${ACCT}:endpoint/APNS/carsido-consumer-ios-dev/*\",\"arn:aws:sns:${REGION}:${ACCT}:endpoint/GCM/zoooomMobile-android/*\"]},
  {\"Effect\":\"Allow\",\"Action\":[\"scheduler:CreateSchedule\",\"scheduler:DeleteSchedule\",\"scheduler:GetSchedule\"],\"Resource\":\"arn:aws:scheduler:${REGION}:${ACCT}:schedule/default/push-${ENV}-*\"},
  {\"Effect\":\"Allow\",\"Action\":\"iam:PassRole\",\"Resource\":\"arn:aws:iam::${ACCT}:role/ZoooomPushSchedulerRole\"},
  {\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:Dev\"}
 ]}"
echo "  ✓ InternalPushDev"
mkrole ZoooomPushEventRole lambda.amazonaws.com
aws iam attach-role-policy --role-name ZoooomPushEventRole --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
aws iam put-role-policy --role-name ZoooomPushEventRole --policy-name PushEventDev --policy-document "{
 \"Version\":\"2012-10-17\",\"Statement\":[
  {\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\",\"dynamodb:PutItem\"],\"Resource\":\"${TBL}/${ET}\"},
  {\"Effect\":\"Allow\",\"Action\":\"dynamodb:UpdateItem\",\"Resource\":\"${TBL}/${CT}\"}]}"
echo "  ✓ PushEventDev"
mkrole ZoooomPushSchedulerRole scheduler.amazonaws.com
aws iam put-role-policy --role-name ZoooomPushSchedulerRole --policy-name InvokeInternalPushDev --policy-document \
  "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:Dev\"}]}"
echo "  ✓ InvokeInternalPushDev"
mkrole ZoooomSnsDeliveryLogsRole sns.amazonaws.com nocondition
aws iam put-role-policy --role-name ZoooomSnsDeliveryLogsRole --policy-name SnsDeliveryLogs --policy-document \
  "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"logs:CreateLogGroup\",\"logs:CreateLogStream\",\"logs:PutLogEvents\",\"logs:PutMetricFilter\",\"logs:PutRetentionPolicy\"],\"Resource\":\"arn:aws:logs:${REGION}:${ACCT}:log-group:sns/${REGION}/${ACCT}/*\"}]}"
echo "  ✓ SnsDeliveryLogs"

mkfn() { # name role timeout memory env description
  local name="$1"
  if ! aws lambda get-function --function-name "$name" --region "$REGION" >/dev/null 2>&1; then
    TMP=$(mktemp -d)
    ( cd "$ROOT/functions/$name" && zip -q -r "$TMP/f.zip" . -x '*.zip' 'node_modules/*' 'test.mjs' 'test.*.mjs' )
    for attempt in 1 2 3 4 5; do
      aws lambda create-function --function-name "$name" --region "$REGION" --runtime nodejs22.x --handler index.handler \
        --role "arn:aws:iam::${ACCT}:role/$2" --timeout "$3" --memory-size "$4" --zip-file "fileb://$TMP/f.zip" \
        --environment "Variables={$5}" --description "$6" >/dev/null && break
      sleep 8
    done
    aws lambda wait function-active-v2 --function-name "$name" --region "$REGION"
    rm -rf "$TMP"; echo "  ✓ created $name"
  else
    echo "  · $name exists (code: bash lib/deploy.sh $name; env updated below)"
    aws lambda update-function-configuration --function-name "$name" --region "$REGION" --environment "Variables={$5}" >/dev/null
    aws lambda wait function-updated-v2 --function-name "$name" --region "$REGION"
  fi
  aws lambda get-alias --function-name "$name" --name Dev --region "$REGION" >/dev/null 2>&1 \
    || { aws lambda create-alias --function-name "$name" --name Dev --function-version '$LATEST' --region "$REGION" >/dev/null; echo "  ✓ alias Dev -> \$LATEST"; }
}
echo "── functions ──"
mkfn $FN ZoooomInternalPushRole 300 512 \
  "STAFF_POOL_ID=${STAFF_POOL_ID},CAMPAIGN_TABLE=${CT},EVENT_TABLE=${ET},USER_TABLE=ZoooomUser_${ENV},TOKEN_TABLE=MobileNotificationToken_${ENV},VEHICLE_TABLE=ZoooomVehicle_${ENV},LISTING_TABLE=ZoooomVehicleListing_${ENV},KYC_TABLE=KycSession_${ENV},MECH_PROFILE_TABLE=CarsidoMechanicProfile_${ENV},SCHEDULER_ROLE_ARN=arn:aws:iam::${ACCT}:role/ZoooomPushSchedulerRole,SCHEDULE_PREFIX=push-${ENV}-" \
  "Staff push campaigns: audience, compose, test/schedule/send (SNS + Expo), delivery + engagement stats"
mkfn $EFN ZoooomPushEventRole 10 256 \
  "EVENT_TABLE=${ET},CAMPAIGN_TABLE=${CT},MECHANIC_POOL_IDS=us-west-2_txbLud6fS" \
  "App push engagement reports (received/opened/action/dismissed) -> ZoooomPushEvent table"

echo "── SNS delivery status logging ──"
for APPARN in "$IOS_APP" "$AND_APP"; do
  aws sns set-platform-application-attributes --platform-application-arn "$APPARN" --region "$REGION" --attributes \
    "SuccessFeedbackRoleArn=arn:aws:iam::${ACCT}:role/ZoooomSnsDeliveryLogsRole,FailureFeedbackRoleArn=arn:aws:iam::${ACCT}:role/ZoooomSnsDeliveryLogsRole,SuccessFeedbackSampleRate=100"
  NAME="${APPARN#arn:aws:sns:${REGION}:${ACCT}:}"
  for LG in "sns/${REGION}/${ACCT}/${NAME}" "sns/${REGION}/${ACCT}/${NAME}/Failure"; do
    aws logs create-log-group --log-group-name "$LG" --region "$REGION" 2>/dev/null || true
    aws logs put-retention-policy --log-group-name "$LG" --retention-in-days 30 --region "$REGION"
    aws lambda add-permission --function-name "$FN:Dev" --region "$REGION" --statement-id "logs-$(echo "$LG" | tr -c 'A-Za-z0-9' '-' | tail -c 60)" \
      --action lambda:InvokeFunction --principal logs.amazonaws.com --source-arn "arn:aws:logs:${REGION}:${ACCT}:log-group:${LG}:*" >/dev/null 2>&1 || true
    sleep 2
    aws logs put-subscription-filter --log-group-name "$LG" --region "$REGION" --filter-name push-delivery-to-internal-push \
      --filter-pattern "" --destination-arn "arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:Dev"
    echo "  ✓ $LG -> $FN:Dev"
  done
done

# ── API routes ──
URI_OF() { echo "arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:$1/invocations"; }
ensure() { # api parentId pathPart fullPath
  local id; id=$(aws apigateway get-resources --rest-api-id "$1" --region $REGION --limit 500 --query "items[?path=='$4'].id" --output text)
  if [ -z "$id" ] || [ "$id" = "None" ]; then
    id=$(aws apigateway create-resource --rest-api-id "$1" --region $REGION --parent-id "$2" --path-part "$3" --query id --output text)
  fi
  echo "$id"
}
wire() { # api rid path methods allow authId uri allowHeaders
  local api="$1" rid="$2" path="$3" allow="$5" auth="$6" uri="$7" hdrs="$8"
  for M in $4; do
    aws apigateway put-method --rest-api-id "$api" --region $REGION --resource-id "$rid" --http-method $M \
      --authorization-type COGNITO_USER_POOLS --authorizer-id "$auth" >/dev/null 2>&1 || true
    aws apigateway put-integration --rest-api-id "$api" --region $REGION --resource-id "$rid" --http-method $M \
      --type AWS_PROXY --integration-http-method POST --uri "$uri" >/dev/null
    echo "  ✓ $M $path  auth=$(aws apigateway get-method --rest-api-id "$api" --region $REGION --resource-id "$rid" --http-method $M --query authorizationType --output text)"
  done
  aws apigateway put-method --rest-api-id "$api" --region $REGION --resource-id "$rid" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id "$api" --region $REGION --resource-id "$rid" --http-method OPTIONS --type MOCK \
    --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
  aws apigateway put-method-response --rest-api-id "$api" --region $REGION --resource-id "$rid" --http-method OPTIONS --status-code 200 \
    --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
  aws apigateway put-integration-response --rest-api-id "$api" --region $REGION --resource-id "$rid" --http-method OPTIONS --status-code 200 \
    --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'${hdrs}'\",\"method.response.header.Access-Control-Allow-Methods\":\"'${allow}'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
  echo "  ✓ OPTIONS $path (MOCK)"
}
deploy() { # api stage desc
  for attempt in 1 2 3 4 5 6; do
    if ID=$(aws apigateway create-deployment --rest-api-id "$1" --region $REGION --stage-name "$2" --description "$3" --query id --output text 2>/dev/null); then
      echo "  ✓ $1/$2 -> $ID"; return 0; fi
    sleep 12
  done
  echo "  ✗ deployment $1/$2 FAILED"; return 1
}

echo "── internal staff API 0ntan6ver9 /push ──"
API=0ntan6ver9
ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --query "items[?path=='/'].id" --output text)
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='ZoooomInternalStaffAuth'].id" --output text)
[ -n "$AUTH_ID" ] && [ "$AUTH_ID" != "None" ] || { echo "ABORT: ZoooomInternalStaffAuth missing on $API"; exit 1; }
U=$(URI_OF "$FN:Dev"); H="Content-Type,Authorization"
PID=$(ensure $API "$ROOT_ID" push /push); wire $API "$PID" /push "GET POST" "GET,POST,OPTIONS" "$AUTH_ID" "$U" "$H"
for SUB in audience:POST campaign:GET templates:GET users:GET devices:GET; do
  P=${SUB%%:*}; M=${SUB#*:}
  RID=$(ensure $API "$PID" "$P" "/push/$P"); wire $API "$RID" "/push/$P" "$M" "$M,OPTIONS" "$AUTH_ID" "$U" "$H"
done
for PAIR in "root:push" "sub:push/*"; do
  aws lambda add-permission --function-name "$FN:Dev" --statement-id "apigw-${API}-Dev-${PAIR%%:*}" --action lambda:InvokeFunction \
    --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${API}/*/*/${PAIR#*:}" --region $REGION >/dev/null 2>&1 \
    && echo "  ✓ grant /${PAIR#*:}" || echo "  · grant /${PAIR#*:} present"
done
deploy $API dev "push campaign staff routes"

echo "── consumer API 4mtzppkye5 POST /push_notifications/event ──"
API=4mtzppkye5
PN=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/push_notifications'].id" --output text)
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='CognitoAuthorizerDev'].id" --output text)
RID=$(ensure $API "$PN" event /push_notifications/event)
wire $API "$RID" /push_notifications/event POST "OPTIONS,POST" "$AUTH_ID" "$(URI_OF "$EFN:Dev")" "Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token"
aws lambda add-permission --function-name "$EFN:Dev" --statement-id "apigw-${API}-Dev" --action lambda:InvokeFunction \
  --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${API}/*/POST/push_notifications/event" --region $REGION >/dev/null 2>&1 || true
deploy $API dev "push_notifications/event"
deploy $API Dev "push_notifications/event"

echo "── mechanic API h7g4lqgvof POST /push_notifications/event (stage dev only) ──"
API=h7g4lqgvof
ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --query "items[?path=='/'].id" --output text)
AUTH_ID=$(aws apigateway get-authorizers --rest-api-id $API --region $REGION --query "items[?name=='CognitoMechanicAuthorizer'].id" --output text)
PN=$(ensure $API "$ROOT_ID" push_notifications /push_notifications)
RID=$(ensure $API "$PN" event /push_notifications/event)
wire $API "$RID" /push_notifications/event POST "OPTIONS,POST" "$AUTH_ID" "$(URI_OF "$EFN:\${stageVariables.lambdaAlias}")" "Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token"
aws lambda add-permission --function-name "$EFN:Dev" --statement-id "apigw-${API}-Dev" --action lambda:InvokeFunction \
  --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:${REGION}:${ACCT}:${API}/*/POST/push_notifications/event" --region $REGION >/dev/null 2>&1 || true
deploy $API dev "push_notifications/event (mechanic)"
echo "done"
