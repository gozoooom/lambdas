#!/usr/bin/env bash
#
# create-mechanic-offer-sweep.sh [dev|staging|prod]   (default: dev)
#
# EventBridge rule that invokes CarsidoMechanicEngine:{Alias} {"action":"sweep-offers"}
# every minute, so a confirm-mode offer that nobody answers moves to the next mechanic
# after engine.confirmTimeoutMinutes. One rule PER ENV, each targeting its own alias:
# an unqualified target would run $LATEST (dev) against every env's timer.
# The sweep reads a sparse index (only open offers), so an idle minute costs ~nothing.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539; FN=CarsidoMechanicEngine
ENV="${1:-dev}"
case "$ENV" in dev) ALIAS=Dev; RULE=CarsidoMechanicOfferSweep-Dev;; staging) ALIAS=Staging; RULE=CarsidoMechanicOfferSweep-Staging;;
  prod) ALIAS=Prod; RULE=CarsidoMechanicOfferSweep-Prod;; *) echo "dev|staging|prod"; exit 1;; esac
aws lambda get-alias --function-name $FN --name $ALIAS --region $REGION >/dev/null || { echo "ABORT: $FN:$ALIAS missing"; exit 1; }
aws events put-rule --name $RULE --schedule-expression "rate(1 minute)" --state ENABLED --region $REGION \
  --description "Expire unanswered mechanic offers ($ENV)" --query RuleArn --output text
aws lambda add-permission --function-name "$FN:$ALIAS" --statement-id "events-$RULE" --action lambda:InvokeFunction \
  --principal events.amazonaws.com --source-arn "arn:aws:events:${REGION}:${ACCT}:rule/${RULE}" --region $REGION >/dev/null 2>&1 \
  && echo "✓ invoke grant" || echo "· invoke grant already present"
aws events put-targets --rule $RULE --region $REGION \
  --targets "Id=sweep,Arn=arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:${ALIAS},Input='{\"action\":\"sweep-offers\"}'" \
  --query FailedEntryCount --output text | sed 's/^/failed targets: /'
