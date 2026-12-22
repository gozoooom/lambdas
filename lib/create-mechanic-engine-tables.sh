#!/usr/bin/env bash
#
# create-mechanic-engine-tables.sh [dev|staging|prod]...   (default: dev)
#
# Tables behind CarsidoMechanicEngine (mobile-mechanic phase 1). Idempotent: an
# existing table is never touched. Default is DEV ONLY while the engine is built
# on dev; create staging/prod right before the first promote, not after it (a
# promote moves an alias, not infrastructure).
#
#   CarsidoMechanicConfig_{env}   configKey (HASH) + version (N, RANGE). Append-only:
#                                 a price change is a new version, so every bill can
#                                 name the version it used. PITR on.
#   CarsidoMechanicProfile_{env}  mechanicUserId (HASH, Cognito sub) · GSI MasterMechanicIndex
#   CarsidoMechanicJob_{env}      jobId (HASH) · GSI MechanicStartIndex (mechanicUserId, startAt).
#                                 The Carsido calendar is the record of jobs. PITR on.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"
ENVS=("$@"); [ ${#ENVS[@]} -eq 0 ] && ENVS=(dev)

exists() { aws dynamodb describe-table --table-name "$1" --region "$REGION" >/dev/null 2>&1; }
tag() { echo "Key=app,Value=carsido-mechanic Key=env,Value=$1"; }

for ENV in "${ENVS[@]}"; do
  echo "── $ENV ──"
  T="CarsidoMechanicConfig_${ENV}"
  if exists "$T"; then echo "✓ $T exists"; else
    aws dynamodb create-table --region "$REGION" --table-name "$T" \
      --attribute-definitions AttributeName=configKey,AttributeType=S AttributeName=version,AttributeType=N \
      --key-schema AttributeName=configKey,KeyType=HASH AttributeName=version,KeyType=RANGE \
      --billing-mode PAY_PER_REQUEST --tags $(tag "$ENV") \
      --query 'TableDescription.TableStatus' --output text
  fi

  T="CarsidoMechanicProfile_${ENV}"
  if exists "$T"; then echo "✓ $T exists"; else
    aws dynamodb create-table --region "$REGION" --table-name "$T" \
      --attribute-definitions AttributeName=mechanicUserId,AttributeType=S AttributeName=masterMechanicId,AttributeType=S \
      --key-schema AttributeName=mechanicUserId,KeyType=HASH \
      --billing-mode PAY_PER_REQUEST --tags $(tag "$ENV") \
      --global-secondary-indexes '[{"IndexName":"MasterMechanicIndex","KeySchema":[{"AttributeName":"masterMechanicId","KeyType":"HASH"}],"Projection":{"ProjectionType":"ALL"}}]' \
      --query 'TableDescription.TableStatus' --output text
  fi

  T="CarsidoMechanicJob_${ENV}"
  if exists "$T"; then echo "✓ $T exists"; else
    aws dynamodb create-table --region "$REGION" --table-name "$T" \
      --attribute-definitions AttributeName=jobId,AttributeType=S AttributeName=mechanicUserId,AttributeType=S AttributeName=startAt,AttributeType=S \
      --key-schema AttributeName=jobId,KeyType=HASH \
      --billing-mode PAY_PER_REQUEST --tags $(tag "$ENV") \
      --global-secondary-indexes '[{"IndexName":"MechanicStartIndex","KeySchema":[{"AttributeName":"mechanicUserId","KeyType":"HASH"},{"AttributeName":"startAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}}]' \
      --query 'TableDescription.TableStatus' --output text
  fi

  for T in "CarsidoMechanicConfig_${ENV}" "CarsidoMechanicJob_${ENV}"; do
    aws dynamodb wait table-exists --table-name "$T" --region "$REGION"
    aws dynamodb update-continuous-backups --region "$REGION" --table-name "$T" \
      --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true \
      --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.PointInTimeRecoveryStatus' --output text
  done
done
