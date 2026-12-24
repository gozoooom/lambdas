#!/usr/bin/env bash
#
# create-mechanic-onboarding-infra.sh [dev|staging|prod]   (default: dev)
#
# Infrastructure behind mobile-mechanic onboarding (credentials, background check,
# $20 activation bonus). Idempotent: existing resources are left alone. DEV ONLY
# until the first promote; create staging/prod right before that promote.
#
#   CarsidoMechanicCredential_{env}  mechanicUserId (HASH) + credentialId (RANGE).
#                                    GSI PendingReviewIndex (pendingReview, submittedAt) SPARSE:
#                                    only rows waiting for staff, so the review queue reads only those.
#                                    PITR on (a license record is evidence).
#   CarsidoMechanicCounter_{env}     counterKey (HASH). activation#<campaignId> holds the number of
#                                    reserved-or-earned spots; reserve/earn/forfeit move it inside
#                                    the same transaction as the profile and the reward row.
#   s3://carsido-mechanic-credentials-{env}-754623618539
#                                    PRIVATE license/certificate files. Public access blocked,
#                                    TLS only, SSE-S3, versioned. Uploads by 10-minute presigned PUT;
#                                    staff read by 5-minute presigned GET. Never a shareable link.
#   IAM inline policy CarsidoMechanicCredentials-{env} on basic-user-role: that bucket only.
#   EventBridge CarsidoMechanicOnboardingSweep-{Env}: daily, forfeits activation spots not earned
#                                    in time and expires lapsed credentials.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539; FN=CarsidoMechanicEngine; ROLE=basic-user-role
ENV="${1:-dev}"
case "$ENV" in dev) ALIAS=Dev;; staging) ALIAS=Staging;; prod) ALIAS=Prod;; *) echo "dev|staging|prod"; exit 1;; esac
RULE="CarsidoMechanicOnboardingSweep-${ALIAS}"
BUCKET="carsido-mechanic-credentials-${ENV}-${ACCT}"
exists() { aws dynamodb describe-table --table-name "$1" --region "$REGION" >/dev/null 2>&1; }
TAGS="Key=app,Value=carsido-mechanic Key=env,Value=$ENV"

T="CarsidoMechanicCredential_${ENV}"
if exists "$T"; then echo "✓ $T exists"; else
  aws dynamodb create-table --region "$REGION" --table-name "$T" \
    --attribute-definitions AttributeName=mechanicUserId,AttributeType=S AttributeName=credentialId,AttributeType=S \
      AttributeName=pendingReview,AttributeType=S AttributeName=submittedAt,AttributeType=S \
    --key-schema AttributeName=mechanicUserId,KeyType=HASH AttributeName=credentialId,KeyType=RANGE \
    --global-secondary-indexes 'IndexName=PendingReviewIndex,KeySchema=[{AttributeName=pendingReview,KeyType=HASH},{AttributeName=submittedAt,KeyType=RANGE}],Projection={ProjectionType=ALL}' \
    --billing-mode PAY_PER_REQUEST --tags $TAGS --query 'TableDescription.TableStatus' --output text
  aws dynamodb wait table-exists --table-name "$T" --region "$REGION"
  aws dynamodb update-continuous-backups --table-name "$T" --region "$REGION" \
    --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true >/dev/null && echo "  PITR on"
fi

T="CarsidoMechanicCounter_${ENV}"
if exists "$T"; then echo "✓ $T exists"; else
  aws dynamodb create-table --region "$REGION" --table-name "$T" \
    --attribute-definitions AttributeName=counterKey,AttributeType=S \
    --key-schema AttributeName=counterKey,KeyType=HASH \
    --billing-mode PAY_PER_REQUEST --tags $TAGS --query 'TableDescription.TableStatus' --output text
fi

if aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then echo "✓ s3://$BUCKET exists"; else
  aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" --create-bucket-configuration LocationConstraint="$REGION" >/dev/null
  echo "✓ created s3://$BUCKET"
fi
aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"},"BucketKeyEnabled":true}]}'
aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
aws s3api put-bucket-ownership-controls --bucket "$BUCKET" --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
aws s3api put-bucket-policy --bucket "$BUCKET" --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"TLSOnly\",\"Effect\":\"Deny\",\"Principal\":\"*\",\"Action\":\"s3:*\",\"Resource\":[\"arn:aws:s3:::$BUCKET\",\"arn:aws:s3:::$BUCKET/*\"],\"Condition\":{\"Bool\":{\"aws:SecureTransport\":\"false\"}}}]}"
case "$ENV" in
  dev) ORIGINS='"https://dev.d3dfqtkbs78aev.amplifyapp.com","http://localhost:3000"';;
  staging) ORIGINS='"https://staging-master-mechanic.d3dfqtkbs78aev.amplifyapp.com"';;
  prod) ORIGINS='"https://carsido.com","https://www.carsido.com"';;
esac
aws s3api put-bucket-cors --bucket "$BUCKET" --cors-configuration \
  "{\"CORSRules\":[{\"AllowedOrigins\":[$ORIGINS],\"AllowedMethods\":[\"PUT\"],\"AllowedHeaders\":[\"content-type\"],\"MaxAgeSeconds\":600}]}"
echo "✓ bucket locked down (private, TLS-only, encrypted, versioned, CORS PUT from the $ENV mechanic web only)"

aws iam put-role-policy --role-name "$ROLE" --policy-name "CarsidoMechanicCredentials-${ENV}" --policy-document \
  "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"s3:PutObject\",\"s3:GetObject\",\"s3:DeleteObject\"],\"Resource\":\"arn:aws:s3:::$BUCKET/cred/*\"}]}"
echo "✓ role policy CarsidoMechanicCredentials-${ENV}"

aws lambda get-alias --function-name $FN --name $ALIAS --region $REGION >/dev/null || { echo "ABORT: $FN:$ALIAS missing"; exit 1; }
aws events put-rule --name "$RULE" --schedule-expression "cron(15 10 * * ? *)" --state ENABLED --region $REGION \
  --description "Mechanic onboarding: forfeit late activation spots, expire lapsed credentials ($ENV)" --query RuleArn --output text
aws lambda add-permission --function-name "$FN:$ALIAS" --statement-id "events-$RULE" --action lambda:InvokeFunction \
  --principal events.amazonaws.com --source-arn "arn:aws:events:${REGION}:${ACCT}:rule/${RULE}" --region $REGION >/dev/null 2>&1 \
  && echo "✓ invoke grant" || echo "· invoke grant already present"
aws events put-targets --rule "$RULE" --region $REGION \
  --targets "Id=sweep,Arn=arn:aws:lambda:${REGION}:${ACCT}:function:${FN}:${ALIAS},Input='{\"action\":\"sweep-onboarding\"}'" \
  --query FailedEntryCount --output text | sed 's/^/failed targets: /'
