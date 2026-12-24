#!/usr/bin/env bash
#
# create-mechanic-engine-role.sh [--attach]
#
# CarsidoMechanicEngine's OWN execution role (Dec 23 2026). It used the shared
# basic-user-role, which reached AWS's 10 KB inline-policy cap and grants far more
# than the engine needs. This role grants only what the engine's code calls:
#
#   DynamoDB   CarsidoMechanic*_{env} (+ indexes), ZoooomMechanicUserShop_{env} (read),
#              ZoooomMechanicReward_{env} (reward rows, incl. transactions),
#              KycSession_{env} (GetItem: the liveness session id)
#              CarsidoServiceWaitlist_{env} (consumer "notify me" opt-ins: Get/Put/Update/Scan only)
#              CUSTOMER SERVICE REQUESTS (Dec 24 2026, DEV ONLY until promoted):
#              CarsidoServiceVoucher_{env} (voucher ledger: Get/Put/Update, incl. transactions)
#              ZoooomServiceRecord_dev (PutItem: one record per completed job)
#              ZoooomVehicle_dev (GetItem ownership check + UpdateItem serviceRecords link)
#              ZoooomUser_dev (Query: email notification preference)
#              The three Zoooom tables are scoped to _dev on purpose: a staging/prod promote
#              must add its own env here deliberately.
#   SES        ses:SendEmail from noreply@zoooom.app only (quote_ready / booked / completed)
#   S3         carsido-mechanic-credentials-{env}-754623618539/{cred,photo}/*
#   KMS        the calendar token keys alias/carsido-mechanic-calendar-{env}
#   Lambda     invoke ZoooomKycStart/Upload/Run (the shared KYC engine)
#   Rekognition  face checks for the profile photo + liveness reference frame
#   Logs       its own log group
#
# One role for all envs, exactly like the role it replaces: env isolation is by the
# _{env} table/bucket names the code picks from its alias. Idempotent.
# --attach switches the function's $LATEST to this role. Published versions keep the
# role they were published with, so this touches dev only until a promote.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"; ACCT=754623618539; ROLE=CarsidoMechanicEngineRole; FN=CarsidoMechanicEngine
T="arn:aws:dynamodb:${REGION}:${ACCT}:table"
if ! aws iam get-role --role-name $ROLE >/dev/null 2>&1; then
  aws iam create-role --role-name $ROLE --description "CarsidoMechanicEngine execution role (least privilege)" \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
    --tags Key=app,Value=carsido-mechanic --query Role.Arn --output text
  sleep 10
fi
KMS_KEYS=$(aws kms list-aliases --region $REGION --query "Aliases[?starts_with(AliasName,'alias/carsido-mechanic-calendar-')].TargetKeyId" --output text \
  | tr '\t' '\n' | sed "s#^#\"arn:aws:kms:${REGION}:${ACCT}:key/#;s#\$#\"#" | paste -sd, -)
POLICY=$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Sid":"Logs","Effect":"Allow","Action":["logs:CreateLogGroup","logs:CreateLogStream","logs:PutLogEvents"],
  "Resource":"arn:aws:logs:${REGION}:${ACCT}:log-group:/aws/lambda/${FN}:*"},
 {"Sid":"EngineTables","Effect":"Allow","Action":["dynamodb:GetItem","dynamodb:PutItem","dynamodb:UpdateItem","dynamodb:DeleteItem","dynamodb:Query","dynamodb:Scan","dynamodb:BatchGetItem","dynamodb:ConditionCheckItem"],
  "Resource":["${T}/CarsidoMechanic*","${T}/CarsidoMechanic*/index/*","${T}/ZoooomMechanicReward_*","${T}/ZoooomMechanicReward_*/index/*"]},
 {"Sid":"ShopMembership","Effect":"Allow","Action":["dynamodb:GetItem","dynamodb:Query"],"Resource":["${T}/ZoooomMechanicUserShop_*","${T}/ZoooomMechanicUserShop_*/index/*"]},
 {"Sid":"KycSessionRead","Effect":"Allow","Action":"dynamodb:GetItem","Resource":"${T}/KycSession_*"},
 {"Sid":"ServiceWaitlist","Effect":"Allow","Action":["dynamodb:GetItem","dynamodb:PutItem","dynamodb:UpdateItem","dynamodb:Scan"],"Resource":"${T}/CarsidoServiceWaitlist_*"},
 {"Sid":"ServiceVoucher","Effect":"Allow","Action":["dynamodb:GetItem","dynamodb:PutItem","dynamodb:UpdateItem","dynamodb:Query"],"Resource":"${T}/CarsidoServiceVoucher_*"},
 {"Sid":"ServiceRecordWriteDev","Effect":"Allow","Action":"dynamodb:PutItem","Resource":"${T}/ZoooomServiceRecord_dev"},
 {"Sid":"GarageVehicleDev","Effect":"Allow","Action":["dynamodb:GetItem","dynamodb:UpdateItem"],"Resource":"${T}/ZoooomVehicle_dev"},
 {"Sid":"UserPrefsReadDev","Effect":"Allow","Action":"dynamodb:Query","Resource":"${T}/ZoooomUser_dev"},
 {"Sid":"ServiceEmail","Effect":"Allow","Action":"ses:SendEmail","Resource":"arn:aws:ses:${REGION}:${ACCT}:identity/*",
  "Condition":{"StringEquals":{"ses:FromAddress":"noreply@zoooom.app"}}},
 {"Sid":"CredentialFiles","Effect":"Allow","Action":["s3:PutObject","s3:GetObject","s3:DeleteObject"],
  "Resource":["arn:aws:s3:::carsido-mechanic-credentials-*-${ACCT}/cred/*","arn:aws:s3:::carsido-mechanic-credentials-*-${ACCT}/photo/*"]},
 {"Sid":"CalendarTokenKeys","Effect":"Allow","Action":["kms:Encrypt","kms:Decrypt"],"Resource":[${KMS_KEYS}]},
 {"Sid":"SharedKyc","Effect":"Allow","Action":"lambda:InvokeFunction",
  "Resource":["arn:aws:lambda:${REGION}:${ACCT}:function:ZoooomKycStart:*","arn:aws:lambda:${REGION}:${ACCT}:function:ZoooomKycUpload:*","arn:aws:lambda:${REGION}:${ACCT}:function:ZoooomKycRun:*"]},
 {"Sid":"FaceChecks","Effect":"Allow","Action":["rekognition:DetectFaces","rekognition:CompareFaces","rekognition:DetectModerationLabels","rekognition:GetFaceLivenessSessionResults"],"Resource":"*"}
]}
JSON
)
aws iam put-role-policy --role-name $ROLE --policy-name CarsidoMechanicEngine --policy-document "$POLICY"
echo "✓ $ROLE policy set"
if [ "${1:-}" = "--attach" ]; then
  aws lambda update-function-configuration --function-name $FN --region $REGION \
    --role "arn:aws:iam::${ACCT}:role/${ROLE}" --query Role --output text
  aws lambda wait function-updated --function-name $FN --region $REGION && echo "✓ $FN \$LATEST now runs as $ROLE"
fi
