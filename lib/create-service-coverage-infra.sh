#!/usr/bin/env bash
#
# create-service-coverage-infra.sh   (DEV ONLY)
#
# Consumer service coverage (Dec 23 2026): where the mobile-mechanic service is shown
# to customers. Rules: functions/CarsidoMechanicEngine/coverage.mjs. Config key
# serviceCoverage (seeded all OFF by `lib/mechanic-config.sh seed dev`).
#
#   CarsidoServiceWaitlist_dev   zip (HASH) + email (RANGE), on-demand, TTL on expiresAt
#                                (only the per-email day counters, pk "rate#<email>", expire).
#                                Opt-ins are kept; PITR on (it is consent evidence).
#   /ServiceCoverage  GET + POST, PUBLIC (no authorizer), MOCK OPTIONS, on the mechanic
#                     gateway h7g4lqgvof -> CarsidoMechanicEngine:${stageVariables.lambdaAlias},
#                     exactly like /MechanicPlans. The existing invoke grant (apigw-h7g4lqgvof-Dev,
#                     source */*/*) already covers it.
#   IAM: the engine's own role, lib/create-mechanic-engine-role.sh (ServiceWaitlist statement).
#
# Deploys ONLY the dev stage. Staging/prod keep their deployments until a promote; create
# their table (pass the env to the table step) right before that promote.
# Staff routes: lib/wire-internal-service-coverage.sh.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539; API=h7g4lqgvof; FN=CarsidoMechanicEngine
ENV=dev; STAGE=dev

T="CarsidoServiceWaitlist_${ENV}"
if aws dynamodb describe-table --table-name "$T" --region "$REGION" >/dev/null 2>&1; then echo "✓ $T exists"; else
  aws dynamodb create-table --region "$REGION" --table-name "$T" \
    --attribute-definitions AttributeName=zip,AttributeType=S AttributeName=email,AttributeType=S \
    --key-schema AttributeName=zip,KeyType=HASH AttributeName=email,KeyType=RANGE \
    --billing-mode PAY_PER_REQUEST --tags Key=app,Value=carsido-mechanic Key=env,Value=$ENV \
    --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$T" --region "$REGION"
fi
aws dynamodb update-time-to-live --table-name "$T" --region "$REGION" \
  --time-to-live-specification Enabled=true,AttributeName=expiresAt >/dev/null 2>&1 && echo "  TTL expiresAt on" || echo "  · TTL already on"
aws dynamodb update-continuous-backups --table-name "$T" --region "$REGION" \
  --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true >/dev/null && echo "  PITR on"

echo "── /ServiceCoverage (public) on $API ──"
ROOT_ID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --query "items[?path=='/'].id" --output text)
RID=$(aws apigateway get-resources --rest-api-id $API --region $REGION --limit 500 --query "items[?path=='/ServiceCoverage'].id" --output text)
if [ -z "$RID" ] || [ "$RID" = "None" ]; then
  RID=$(aws apigateway create-resource --rest-api-id $API --region $REGION --parent-id "$ROOT_ID" --path-part ServiceCoverage --query id --output text)
fi
URI="arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:\${stageVariables.lambdaAlias}/invocations"
for M in GET POST; do
  aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M --authorization-type NONE >/dev/null 2>&1 || true
  aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M \
    --type AWS_PROXY --integration-http-method POST --uri "$URI" >/dev/null
  echo "  ✓ $M -> $FN:\${stageVariables.lambdaAlias}  auth=$(aws apigateway get-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method $M --query authorizationType --output text)"
done
aws apigateway put-method --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --authorization-type NONE >/dev/null 2>&1 || true
aws apigateway put-integration --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --type MOCK \
  --request-templates '{"application/json":"{\"statusCode\": 200}"}' >/dev/null
aws apigateway put-method-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
  --response-parameters '{"method.response.header.Access-Control-Allow-Headers":true,"method.response.header.Access-Control-Allow-Methods":true,"method.response.header.Access-Control-Allow-Origin":true}' >/dev/null 2>&1 || true
aws apigateway put-integration-response --rest-api-id $API --region $REGION --resource-id "$RID" --http-method OPTIONS --status-code 200 \
  --response-parameters "{\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization'\",\"method.response.header.Access-Control-Allow-Methods\":\"'GET,POST,OPTIONS'\",\"method.response.header.Access-Control-Allow-Origin\":\"'*'\"}" >/dev/null
echo "  ✓ OPTIONS (MOCK)"

echo "── deploy stage $STAGE only ──"
for attempt in 1 2 3 4 5 6; do
  if ID=$(aws apigateway create-deployment --rest-api-id $API --region $REGION --stage-name $STAGE \
      --description "ServiceCoverage public route" --query id --output text 2>/dev/null); then
    echo "  ✓ $STAGE -> $ID"; exit 0
  fi
  sleep 12
done
echo "  ✗ deployment FAILED"; exit 1
