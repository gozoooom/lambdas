import { SNSClient, PublishCommand, DeleteEndpointCommand } from '@aws-sdk/client-sns'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb'

const ddb = new DynamoDBClient({ region: process.env.VITE_AWS_REGION })

// Exported so tests can stub .send() with node:test's mock.method
export const docClient = DynamoDBDocumentClient.from(ddb)
export const sns = new SNSClient({ region: process.env.VITE_AWS_REGION })

const PLATFORM_APP_ARN_IOS = process.env.SNS_PLATFORM_ARN_IOS
const PLATFORM_APP_ARN_ANDROID = process.env.SNS_PLATFORM_ARN_ANDROID
const TOKEN_TABLE = process.env.MOBILE_TOKEN_TABLE

export const sendPushToUser = async (userId, payload) => {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TOKEN_TABLE,
      KeyConditionExpression: 'userId = :uid',
      ExpressionAttributeValues: { ':uid': userId },
    }),
  )

  const endpoints = result.Items ?? []
  if (endpoints.length === 0) {
    console.log(`[Push] No registered devices for userId: ${userId}`)
    return { sent: 0 }
  }

  const results = await Promise.allSettled(
    endpoints.map(async (item) => {
      const message =
        item.platform === 'ios'
          ? buildAPNSMessage(payload)
          : buildFCMMessage(payload)

      try {
        await sns.send(
          new PublishCommand({
            TargetArn: item.endpointArn,
            Message: JSON.stringify(message),
            MessageStructure: 'json',
          }),
        )
      

        return { token: item.token, platform: item.platform }
      } catch (err) {
        // Phone uninstalled the app / token expired: forget it so we stop
        // trying. Best effort; the original send error is what gets reported.
        if (err.name === 'EndpointDisabledException') {
          await sns.send(new DeleteEndpointCommand({ EndpointArn: item.endpointArn })).catch(() => {})
          await docClient.send(new DeleteCommand({
            TableName: TOKEN_TABLE,
            Key: { userId, token: item.token },
          })).catch(() => {})
        }
        throw err
      }
    }),
  )

  const succeeded = results.filter((r) => r.status === 'fulfilled').length
  const failed = results.filter((r) => r.status === 'rejected')

  if (failed.length > 0) {
    failed.forEach((f) => console.error('[Push] Failed to send:', f.reason))
  }

  console.log(`[Push] Sent ${succeeded}/${endpoints.length} notifications`)
  return { sent: succeeded, failed: failed.length }
}

export const buildAPNSMessage = (payload) => {
  const apnsPayload = JSON.stringify({
    aps: {
      alert: { title: payload.title, body: payload.body },
      sound: 'default',
    },
    ...(payload.data ?? {}),
  })

  return {
    default: payload.body,
    APNS: apnsPayload,
    APNS_SANDBOX: apnsPayload,
  }
}

export const buildFCMMessage = (payload) => ({
  default: payload.body,
  GCM: JSON.stringify({
    notification: {
      title: payload.title,
      body: payload.body,
      android_channel_id: 'default',
    },
    data: Object.fromEntries(
      Object.entries(payload.data ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
    ),
  }),
})

export const handler = async (event) => {
  if (Array.isArray(event.Records)) {
    const records = event.Records
    const results = await Promise.allSettled(
      records.map(async (record) => {
        const { userId, payload } = JSON.parse(record.body)
        return await sendPushToUser(userId, payload)
      }),
    )

    const itemFailures = results
      .map((result, index) =>
        result.status === 'rejected'
          ? { itemIdentifier: records[index].messageId }
          : null,
      )
      .filter(Boolean)

    const totalSent = results
      .filter((r) => r.status === 'fulfilled')
      .reduce((acc, cur) => acc + (cur.value?.sent ?? 0), 0)

    console.log(`[Push] Successfully sent ${totalSent} notifications`)
    return { batchItemFailures: itemFailures }
  }

  const direct =
    event.requestContext && typeof event.body === 'string'
      ? JSON.parse(event.body)
      : event

  // Signed-in app call (POST /push_notifications/test, Cognito): a user can only
  // send a test to their OWN devices, whatever userId the body names.
  const callerSub = event.requestContext?.authorizer?.claims?.sub
  const { title = 'Test Notification', body = 'Push is working!', data = {} } = direct
  const userId = callerSub || direct.userId

  if (!userId) {
    return { statusCode: 400, body: JSON.stringify({ error: 'userId is required' }) }
  }

  const result = await sendPushToUser(userId, { title, body, data })
  return {
    statusCode: 200,
    body: JSON.stringify({ success: true, ...result }),
  }
}