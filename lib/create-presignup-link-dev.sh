#!/usr/bin/env bash
# create-presignup-link-dev.sh
# DEV ONLY. Creates CognitoPreSignUpLinkUserDev (own role, scoped to the 2 dev pools) and sets it as the
# PreSignUp trigger on the customer dev pool and the mechanic dev pool. Prod/staging pools are never touched.
# update-user-pool REPLACES the pool's settings, so this reads the pool, changes only LambdaConfig.PreSignUp,
# writes it back and diffs before/after. Safe to re-run.
set -euo pipefail
REGION=us-west-2
ACCT=754623618539
FN=CognitoPreSignUpLinkUserDev
ROLE=CognitoPreSignUpLinkUserDevRole
POOLS=(us-west-2_YbCcOFoOH us-west-2_txbLud6fS)
for P in "${POOLS[@]}"; do
  case "$P" in us-west-2_aWEnHDaAh|us-west-2_MBEiUbUEv|us-west-2_Zouus0I8a|us-west-2_ApaugdMWV) echo "ABORT: $P is not a dev pool"; exit 1;; esac
done
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP=$(mktemp -d)

if ! aws iam get-role --role-name $ROLE >/dev/null 2>&1; then
  aws iam create-role --role-name $ROLE --description "DEV PreSignUp account linking (customer dev + mechanic dev pools)" \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  echo "created role $ROLE"; sleep 10
fi
RES=$(printf '"arn:aws:cognito-idp:%s:%s:userpool/%s",' $(for P in "${POOLS[@]}"; do echo $REGION $ACCT $P; done) | sed 's/,$//')
aws iam put-role-policy --role-name $ROLE --policy-name LinkSocialLogins --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[
 {\"Sid\":\"Logs\",\"Effect\":\"Allow\",\"Action\":[\"logs:CreateLogGroup\",\"logs:CreateLogStream\",\"logs:PutLogEvents\"],\"Resource\":\"arn:aws:logs:$REGION:$ACCT:log-group:/aws/lambda/$FN:*\"},
 {\"Sid\":\"LinkInDevPools\",\"Effect\":\"Allow\",\"Action\":[\"cognito-idp:ListUsers\",\"cognito-idp:AdminLinkProviderForUser\"],\"Resource\":[$RES]}]}"

( cd "$ROOT/functions/$FN" && zip -q "$TMP/fn.zip" index.mjs username.mjs )
if aws lambda get-function --region $REGION --function-name $FN >/dev/null 2>&1; then
  aws lambda update-function-code --region $REGION --function-name $FN --zip-file "fileb://$TMP/fn.zip" --query LastUpdateStatus --output text
else
  aws lambda create-function --region $REGION --function-name $FN --runtime nodejs22.x --handler index.handler \
    --role arn:aws:iam::$ACCT:role/$ROLE --timeout 5 --memory-size 128 --zip-file "fileb://$TMP/fn.zip" \
    --description "DEV PreSignUp: link Google/Facebook/Microsoft/Apple to an existing verified account" --query State --output text
fi
aws lambda wait function-active-v2 --region $REGION --function-name $FN
aws lambda wait function-updated-v2 --region $REGION --function-name $FN
ARN=arn:aws:lambda:$REGION:$ACCT:function:$FN

for P in "${POOLS[@]}"; do
  aws lambda add-permission --region $REGION --function-name $FN --statement-id "cognito-$P" --action lambda:InvokeFunction \
    --principal cognito-idp.amazonaws.com --source-arn "arn:aws:cognito-idp:$REGION:$ACCT:userpool/$P" >/dev/null 2>&1 || true
  aws cognito-idp describe-user-pool --region $REGION --user-pool-id $P --query UserPool > "$TMP/before.json"
  python3 - "$TMP/before.json" "$TMP/in.json" "$ARN" <<'PY'
import json,sys
p=json.load(open(sys.argv[1]))
keep=["Policies","DeletionProtection","LambdaConfig","AutoVerifiedAttributes","SmsVerificationMessage","EmailVerificationMessage",
"EmailVerificationSubject","VerificationMessageTemplate","SmsAuthenticationMessage","UserAttributeUpdateSettings","MfaConfiguration",
"DeviceConfiguration","EmailConfiguration","SmsConfiguration","UserPoolTags","AdminCreateUserConfig","UserPoolAddOns",
"AccountRecoverySetting","PoolName","UserPoolTier"]
d={k:p[k] for k in keep if k in p}
d["UserPoolId"]=p["Id"]
aca=d.get("AdminCreateUserConfig",{})
if "UnusedAccountValidityDays" in aca and d.get("Policies",{}).get("PasswordPolicy",{}).get("TemporaryPasswordValidityDays"):
    aca.pop("UnusedAccountValidityDays")
lc=dict(d.get("LambdaConfig") or {})
lc["PreSignUp"]=sys.argv[3]
d["LambdaConfig"]=lc
json.dump(d,open(sys.argv[2],"w"))
PY
  if [ "$(aws cognito-idp describe-user-pool --region $REGION --user-pool-id $P --query UserPool.MfaConfiguration --output text)" != "OFF" ]; then
    aws cognito-idp get-user-pool-mfa-config --region $REGION --user-pool-id $P > "$TMP/mfa_before.json"
  fi
  aws cognito-idp update-user-pool --region $REGION --cli-input-json "file://$TMP/in.json"
  aws cognito-idp describe-user-pool --region $REGION --user-pool-id $P --query UserPool > "$TMP/after.json"
  python3 - "$TMP/before.json" "$TMP/after.json" "$P" <<'PY'
import json,sys
a=json.load(open(sys.argv[1]));b=json.load(open(sys.argv[2]))
skip={"LastModifiedDate","EstimatedNumberOfUsers"}
ch=[k for k in sorted(set(a)|set(b)) if k not in skip and a.get(k)!=b.get(k)]
print(sys.argv[3],"changed:",ch)
if "LambdaConfig" in ch:
    ka=a.get("LambdaConfig",{});kb=b.get("LambdaConfig",{})
    print("  LambdaConfig keys changed:",[k for k in set(ka)|set(kb) if ka.get(k)!=kb.get(k)])
PY
  if [ -f "$TMP/mfa_before.json" ]; then
    aws cognito-idp get-user-pool-mfa-config --region $REGION --user-pool-id $P > "$TMP/mfa_after.json"
    cmp -s "$TMP/mfa_before.json" "$TMP/mfa_after.json" && echo "  MFA config unchanged" || echo "  WARNING: MFA config changed"
    rm -f "$TMP/mfa_before.json"
  fi
done
rm -rf "$TMP"
