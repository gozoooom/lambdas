#!/usr/bin/env bash
#
# create-mechanic-calendar-sync.sh [dev|staging|prod]   (default: dev)
#
# EventBridge rule that invokes CarsidoMechanicEngine:{Alias} {"action":"sync-calendars"}
# every 15 minutes: re-reads each mechanic's pasted iCal address (busy times only) so a
# personal appointment blocks bookings. One rule PER ENV, each targeting its own alias.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539; FN=CarsidoMechanicEngine
ENV="${1:-dev}"
case "$ENV" in dev) ALIAS=Dev; RULE=CarsidoMechanicCalendarSync-Dev;; staging) ALIAS=Staging; RULE=CarsidoMechanicCalendarSync-Staging;;
  prod) ALIAS=Prod; RULE=CarsidoMechanicCalendarSync-Prod;; *) echo "dev|staging|prod"; exit 1;; esac
aws lambda get-alias --function-name $FN --name $ALIAS --region $REGION >/dev/null || { echo "ABORT: $FN:$ALIAS missing"; exit 1; }
aws events put-rule --name $RULE --schedule-expression "rate(15 minutes)" --state ENABLED --region $REGION \
  --description "Re-read mechanics pasted calendars ($ENV)" --query RuleArn --output text
aws lambda add-permission --function-name "$FN:$ALIAS" --statement-id "events-$RULE" --action lambda:InvokeFunction \
  --principal events.amazonaws.com --source-arn "arn:aws:events:${REGION}:${ACCT}:rule/${RULE}" --region $REGION >/dev/null 2>&1 \
  && echo "✓ invoke grant" || echo "· invoke grant already present"
aws events put-targets --rule $RULE --region $REGION \
  --targets "Id=sync,Arn=arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:${ALIAS},Input='{\"action\":\"sync-calendars\"}'" \
  --query FailedEntryCount --output text | sed 's/^/failed targets: /'
