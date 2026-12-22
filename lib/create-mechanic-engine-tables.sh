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
#   CarsidoMechanicRequest_{env}  requestId (HASH): a customer's booking request + dispatch state.
#                                 GSI OfferedToIndex (offeredTo, offerExpiresAt): a mechanic's open offers.
#                                 GSI OpenOfferIndex (openOffer, offerExpiresAt): SPARSE, only rows
#                                 with an open offer, so the every-minute sweep reads only those.
#                                 GSI CustomerIndex (customerUserId, createdAt). PITR on.
#   CarsidoMechanicRating_{env}   jobId (HASH): blind two-way rating per completed job.
#                                 GSI OpenRevealIndex (openReveal, revealAt) SPARSE: still-blind rows.
#                                 GSI MechanicIndex (mechanicUserId, completedAt). PITR on.
#   CarsidoMechanicCustomer_{env} customerUserId (HASH): never-match set, preferred mechanic,
#                                 hist_<mechanicUserId> counters. PITR on.
#   CarsidoMechanicCalendar_{env} mechanicUserId (HASH) + calendarId (RANGE): pasted private iCal
#                                 addresses (secret, never sent back to the app) + busy start/end
#                                 times only. Re-readable from the source, so no PITR.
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

  T="CarsidoMechanicRequest_${ENV}"
  if exists "$T"; then echo "✓ $T exists"; else
    aws dynamodb create-table --region "$REGION" --table-name "$T" \
      --attribute-definitions AttributeName=requestId,AttributeType=S AttributeName=offeredTo,AttributeType=S \
        AttributeName=offerExpiresAt,AttributeType=S AttributeName=openOffer,AttributeType=S \
        AttributeName=customerUserId,AttributeType=S AttributeName=createdAt,AttributeType=S \
      --key-schema AttributeName=requestId,KeyType=HASH \
      --billing-mode PAY_PER_REQUEST --tags $(tag "$ENV") \
      --global-secondary-indexes '[
        {"IndexName":"OfferedToIndex","KeySchema":[{"AttributeName":"offeredTo","KeyType":"HASH"},{"AttributeName":"offerExpiresAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}},
        {"IndexName":"OpenOfferIndex","KeySchema":[{"AttributeName":"openOffer","KeyType":"HASH"},{"AttributeName":"offerExpiresAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"KEYS_ONLY"}},
        {"IndexName":"CustomerIndex","KeySchema":[{"AttributeName":"customerUserId","KeyType":"HASH"},{"AttributeName":"createdAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}}]' \
      --query 'TableDescription.TableStatus' --output text
  fi

  T="CarsidoMechanicRating_${ENV}"
  if exists "$T"; then echo "✓ $T exists"; else
    aws dynamodb create-table --region "$REGION" --table-name "$T" \
      --attribute-definitions AttributeName=jobId,AttributeType=S AttributeName=openReveal,AttributeType=S \
        AttributeName=revealAt,AttributeType=S AttributeName=mechanicUserId,AttributeType=S AttributeName=completedAt,AttributeType=S \
      --key-schema AttributeName=jobId,KeyType=HASH \
      --billing-mode PAY_PER_REQUEST --tags $(tag "$ENV") \
      --global-secondary-indexes '[
        {"IndexName":"OpenRevealIndex","KeySchema":[{"AttributeName":"openReveal","KeyType":"HASH"},{"AttributeName":"revealAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"KEYS_ONLY"}},
        {"IndexName":"MechanicIndex","KeySchema":[{"AttributeName":"mechanicUserId","KeyType":"HASH"},{"AttributeName":"completedAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}}]' \
      --query 'TableDescription.TableStatus' --output text
  fi

  T="CarsidoMechanicCustomer_${ENV}"
  if exists "$T"; then echo "✓ $T exists"; else
    aws dynamodb create-table --region "$REGION" --table-name "$T" \
      --attribute-definitions AttributeName=customerUserId,AttributeType=S \
      --key-schema AttributeName=customerUserId,KeyType=HASH \
      --billing-mode PAY_PER_REQUEST --tags $(tag "$ENV") \
      --query 'TableDescription.TableStatus' --output text
  fi

  T="CarsidoMechanicCalendar_${ENV}"
  if exists "$T"; then echo "✓ $T exists"; else
    aws dynamodb create-table --region "$REGION" --table-name "$T" \
      --attribute-definitions AttributeName=mechanicUserId,AttributeType=S AttributeName=calendarId,AttributeType=S \
      --key-schema AttributeName=mechanicUserId,KeyType=HASH AttributeName=calendarId,KeyType=RANGE \
      --billing-mode PAY_PER_REQUEST --tags $(tag "$ENV") \
      --query 'TableDescription.TableStatus' --output text
  fi

  for T in "CarsidoMechanicConfig_${ENV}" "CarsidoMechanicJob_${ENV}" "CarsidoMechanicRequest_${ENV}" "CarsidoMechanicRating_${ENV}" "CarsidoMechanicCustomer_${ENV}"; do
    aws dynamodb wait table-exists --table-name "$T" --region "$REGION"
    aws dynamodb update-continuous-backups --region "$REGION" --table-name "$T" \
      --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true \
      --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.PointInTimeRecoveryStatus' --output text
  done
done
