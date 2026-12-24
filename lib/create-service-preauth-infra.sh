#!/usr/bin/env bash
#
# create-service-preauth-infra.sh   (Round 5, Dec 24 2026)  DEV ONLY, Stripe TEST mode only.
#
# Card holds (pre-authorization), automatic retries of failed charges, ops alerts for CarsidoMechanicEngine.
#   1. IAM: CarsidoMechanicEngineRole may read the Slack bot secret zoooom/slack/support-bot (the bot
#      ZoooomMechanicRewardNotify / ZoooomMechanicSignupNotify already use; chat:write only -> it must be
#      INVITED to #service-ops before posts land; until payments.alerts.slackChannelId is set, alerts are email only).
#   2. Stripe (TEST key only): the dev Connect webhook endpoint also gets payment_intent.amount_capturable_updated
#      (3-D Secure confirmed on a hold) and payment_intent.canceled (hold released / lapsed).
#   3. Config: payments v(N+1) on dev = live value + preauth / retry / alerts (deploy the engine code first: the
#      validator that accepts these keys ships with it).
# Idempotent. Refuses anything but ENV=dev and an sk_test_ key.
set -euo pipefail
ENV="${1:-dev}"
[ "$ENV" = "dev" ] || { echo "ABORT: dev only (staging/prod are untouched by this round)"; exit 1; }
REGION=us-west-2; ACCOUNT=754623618539; ROLE=CarsidoMechanicEngineRole
FN="CarsidoMechanicEngine:Dev"

# 1) IAM
SLACK_ARN=$(aws secretsmanager describe-secret --secret-id zoooom/slack/support-bot --region $REGION --query ARN --output text)
aws iam put-role-policy --role-name $ROLE --policy-name CarsidoMechanicEnginePaymentAlerts --policy-document "$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Sid":"SlackBotTokenForOpsAlerts","Effect":"Allow","Action":"secretsmanager:GetSecretValue","Resource":"${SLACK_ARN}"}
]}
JSON
)"
echo "✓ IAM: $ROLE can read zoooom/slack/support-bot"

# 2) Stripe webhook events (TEST only)
K=$(aws secretsmanager get-secret-value --secret-id zoooom/stripe/secret-key/dev --region $REGION --query SecretString --output text)
case "$K" in sk_test_*) ;; *) echo "ABORT: zoooom/stripe/secret-key/dev is not a TEST key"; exit 1;; esac
URL="https://h7g4lqgvof.execute-api.us-west-2.amazonaws.com/dev/StripeConnectWebhook"
WHID=$(curl -s "https://api.stripe.com/v1/webhook_endpoints?limit=50" -u "$K:" | python3 -c "
import json,sys
for e in json.load(sys.stdin)['data']:
  if e['url']=='$URL': print(e['id'])" | head -1)
[ -n "$WHID" ] || { echo "ABORT: no Stripe webhook endpoint for $URL (run create-service-payments-infra.sh first)"; exit 1; }
curl -s "https://api.stripe.com/v1/webhook_endpoints/$WHID" -u "$K:" \
  -d "enabled_events[]=account.updated" -d "enabled_events[]=payment_intent.succeeded" -d "enabled_events[]=payment_intent.payment_failed" \
  -d "enabled_events[]=payment_intent.requires_action" -d "enabled_events[]=payment_intent.amount_capturable_updated" \
  -d "enabled_events[]=payment_intent.canceled" -d "enabled_events[]=charge.refunded" \
  | python3 -c "import json,sys;d=json.load(sys.stdin);print('✓ webhook', d.get('id'), d.get('enabled_events') or d.get('error'))"

# 3) Config payments: add preauth / retry / alerts (keeps every other field of the live value)
TMP=$(mktemp -d)
aws lambda invoke --function-name $FN --region $REGION --cli-binary-format raw-in-base64-out \
  --payload '{"action":"config-get","key":"payments","fresh":true}' "$TMP/cur.json" >/dev/null
python3 - "$TMP/cur.json" "$TMP/put.json" <<'PY'
import json, sys
cur = json.load(open(sys.argv[1]))
v = cur["value"]
v.setdefault("preauth", {"enabled": True, "atBookingIfWithinDays": 5, "hoursBefore": 48, "cancelIfNoHoldHoursBefore": 12, "retryEveryHours": 6,
  "minFixMinutes": 60, "reauthBeforeExpiryHours": 24, "assumedHoldDays": 7, "releaseGraceMinutes": 10, "notifyEveryHours": 24})
v.setdefault("retry", {"enabled": True, "scheduleHours": [1, 24, 72]})
v.setdefault("alerts", {"email": "support@carsido.com", "slackChannelId": None, "slackSecretId": "zoooom/slack/support-bot",
  "budgetThresholdsPct": [80, 100], "stopAbsorbingAtBudget": True, "onFailedFinal": True, "onPreauthCancel": True})
json.dump({"action": "config-put", "key": "payments", "value": v, "expectVersion": cur["version"], "changedBy": "agent:round5-preauth",
           "note": "Round 5: card holds (preauth), automatic retries, ops alerts (email until #service-ops exists)"}, open(sys.argv[2], "w"))
PY
aws lambda invoke --function-name $FN --region $REGION --cli-binary-format raw-in-base64-out --payload "fileb://$TMP/put.json" "$TMP/out.json" >/dev/null
cat "$TMP/out.json"; echo
rm -rf "$TMP"
echo "Set the Slack channel later:  payments.alerts.slackChannelId = <C... id of #service-ops> (config-put), after inviting the bot."
