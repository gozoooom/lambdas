#!/usr/bin/env bash
#
# grant-engine-phone-push-dev.sh: CarsidoMechanicEngine phone push to the CONSUMER app (DEV only).
# Inline policy CarsidoMechanicEnginePhonePushDev on CarsidoMechanicEngineRole:
#   - sns:Publish + sns:DeleteEndpoint on endpoints of the two consumer platform apps
#     (iOS APNS carsido-consumer-ios-dev, Android GCM zoooomMobile-android); DeleteEndpoint is the
#     stale-endpoint cleanup (EndpointDisabledException), as ZoooomSendMobileNotification does.
#     The platform-app ARNs are listed too: SNS authorizes an endpoint Publish against its app
#     (endpoint ARNs alone -> AuthorizationErrorException; same list as ZoooomInternalPushRole).
#   - dynamodb:Query + DeleteItem on MobileNotificationToken_dev (devices; delete = stale token).
#   - dynamodb:PutItem on ZoooomPushEvent_dev ("send" rows so opens/deliveries count).
#   - dynamodb:UpdateItem on ZoooomUser_dev, limited to the key + notificationPreferences
#     (the customer's servicePush on/off). Query on ZoooomUser_dev already exists (UserPrefsReadDev).
# Staging/prod: not granted. Add the _staging/_prod tables + their platform apps when promoting.
set -euo pipefail
A=754623618539; R=us-west-2; T="arn:aws:dynamodb:$R:$A:table"
aws iam put-role-policy --role-name CarsidoMechanicEngineRole --policy-name CarsidoMechanicEnginePhonePushDev --policy-document "{
  \"Version\": \"2012-10-17\",
  \"Statement\": [
    {\"Sid\": \"ConsumerPhonePushDev\", \"Effect\": \"Allow\", \"Action\": [\"sns:Publish\", \"sns:DeleteEndpoint\"],
     \"Resource\": [\"arn:aws:sns:$R:$A:app/APNS/carsido-consumer-ios-dev\", \"arn:aws:sns:$R:$A:app/GCM/zoooomMobile-android\",
                  \"arn:aws:sns:$R:$A:endpoint/APNS/carsido-consumer-ios-dev/*\", \"arn:aws:sns:$R:$A:endpoint/GCM/zoooomMobile-android/*\"]},
    {\"Sid\": \"ConsumerDeviceTokensDev\", \"Effect\": \"Allow\", \"Action\": [\"dynamodb:Query\", \"dynamodb:DeleteItem\"],
     \"Resource\": \"$T/MobileNotificationToken_dev\"},
    {\"Sid\": \"PushEventSendRowsDev\", \"Effect\": \"Allow\", \"Action\": \"dynamodb:PutItem\", \"Resource\": \"$T/ZoooomPushEvent_dev\"},
    {\"Sid\": \"ServicePushPrefDev\", \"Effect\": \"Allow\", \"Action\": \"dynamodb:UpdateItem\", \"Resource\": \"$T/ZoooomUser_dev\",
     \"Condition\": {\"ForAllValues:StringEquals\": {\"dynamodb:Attributes\": [\"IdUser\", \"email\", \"notificationPreferences\"]},
                     \"StringEqualsIfExists\": {\"dynamodb:ReturnValues\": [\"NONE\"]}}}
  ]
}"
echo "✓ CarsidoMechanicEnginePhonePushDev on CarsidoMechanicEngineRole"
