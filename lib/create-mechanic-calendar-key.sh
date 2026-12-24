#!/usr/bin/env bash
#
# create-mechanic-calendar-key.sh [dev|staging|prod]   (default: dev)
#
# KMS key alias/carsido-mechanic-calendar-<env>: encrypts mechanics' Google/Microsoft
# calendar refresh tokens (CarsidoMechanicCalendar_<env>). One key PER ENV.
# Key policy, not IAM: the function's role (CarsidoMechanicEngineRole, lib/create-mechanic-engine-role.sh) is granted Encrypt/Decrypt
# directly, and ONLY with the encryption context app=carsido-mechanic-calendar,env=<env>
# (the code also binds mechanicUserId). Everyone else is denied Decrypt. Rotation on.
# Idempotent: re-running re-applies the policy.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539
ENV="${1:-dev}"; case "$ENV" in dev|staging|prod) ;; *) echo "dev|staging|prod"; exit 1;; esac
ALIAS="alias/carsido-mechanic-calendar-${ENV}"
ROLE="arn:aws:iam::${ACCT}:role/CarsidoMechanicEngineRole"
POLICY=$(cat <<JSON
{"Version":"2012-10-17","Id":"carsido-mechanic-calendar-${ENV}","Statement":[
 {"Sid":"AccountAdmin","Effect":"Allow","Principal":{"AWS":"arn:aws:iam::${ACCT}:root"},"Action":["kms:Create*","kms:Describe*","kms:Enable*","kms:List*","kms:Put*","kms:Update*","kms:Revoke*","kms:Disable*","kms:Get*","kms:Delete*","kms:TagResource","kms:UntagResource","kms:ScheduleKeyDeletion","kms:CancelKeyDeletion"],"Resource":"*"},
 {"Sid":"EngineUseWithContext","Effect":"Allow","Principal":{"AWS":"${ROLE}"},"Action":["kms:Encrypt","kms:Decrypt"],"Resource":"*",
  "Condition":{"StringEquals":{"kms:EncryptionContext:app":"carsido-mechanic-calendar","kms:EncryptionContext:env":"${ENV}"}}},
 {"Sid":"NobodyElseDecrypts","Effect":"Deny","Principal":"*","Action":"kms:Decrypt","Resource":"*",
  "Condition":{"StringNotEquals":{"aws:PrincipalArn":"${ROLE}"}}}
]}
JSON
)
KEY=$(aws kms list-aliases --region "$REGION" --query "Aliases[?AliasName=='${ALIAS}'].TargetKeyId" --output text)
if [ -z "$KEY" ] || [ "$KEY" = "None" ]; then
  KEY=$(aws kms create-key --region "$REGION" --description "Carsido mechanic calendar refresh tokens (${ENV})" \
    --policy "$POLICY" --bypass-policy-lockout-safety-check --tags TagKey=app,TagValue=carsido-mechanic TagKey=env,TagValue="$ENV" \
    --query KeyMetadata.KeyId --output text)
  aws kms create-alias --region "$REGION" --alias-name "$ALIAS" --target-key-id "$KEY"
  echo "✓ created $ALIAS -> $KEY"
else
  aws kms put-key-policy --region "$REGION" --key-id "$KEY" --policy-name default --policy "$POLICY" --bypass-policy-lockout-safety-check
  echo "✓ $ALIAS exists ($KEY); policy re-applied"
fi
aws kms enable-key-rotation --region "$REGION" --key-id "$KEY"
echo "rotation: $(aws kms get-key-rotation-status --region "$REGION" --key-id "$KEY" --query KeyRotationEnabled --output text)"
