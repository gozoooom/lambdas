import {
  SNSClient,
  CreatePlatformEndpointCommand,
  SetEndpointAttributesCommand,
  DeleteEndpointCommand,
} from '@aws-sdk/client-sns'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb'

const sns = new SNSClient({ region: process.env.VITE_AWS_REGION })
const ddb = new DynamoDBClient({ region: process.env.VITE_AWS_REGION })
const docClient = DynamoDBDocumentClient.from(ddb)

const PLATFORM_APP_ARN_IOS = process.env.SNS_PLATFORM_ARN_IOS
const PLATFORM_APP_ARN_ANDROID = process.env.SNS_PLATFORM_ARN_ANDROID
const TokenTable = process.env.MOBILE_TOKEN_TABLE

export const handler = async (event) => {
  // console.log('event: ', event)
  const body = event.body ? JSON.parse(event.body) : event
  const { token, platform, oldToken } = body

  const userId = event.requestContext?.authorizer?.claims?.sub

  if (!userId) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Unauthorized' }) }
  }

  if (!token || !platform) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: 'userId, token, and platform are required' }),
    }
  }

  const platformArn =
    platform === 'ios' ? PLATFORM_APP_ARN_IOS : PLATFORM_APP_ARN_ANDROID

  if (!platformArn) {
    console.error(`[Push] No platform application ARN configured for ${platform}`)
    return {
      statusCode: 500,
      body: JSON.stringify({ error: 'Push is not configured for this platform' }),
    }
  }
  // Register the new token
  const { EndpointArn: endpointArn } = await sns.send(
    new CreatePlatformEndpointCommand({
      PlatformApplicationArn: platformArn,
      Token: token,
    }),
  )

  // Re-enable in case SNS disabled this endpoint earlier
  await sns.send(
    new SetEndpointAttributesCommand({
      EndpointArn: endpointArn,
      Attributes: { Enabled: 'true', Token: token },
    }),
  )

  await docClient.send(
    new PutCommand({
      TableName: TokenTable,
      Item: {
        userId,
        token,
        platform,
        endpointArn,
        createdAt: new Date().toISOString(),
      },
    }),
  )

  // If an old token was supplied and it's different, clean it up
  if (oldToken && oldToken !== token) {
    try {
      const { Item: oldItem } = await docClient.send(
        new GetCommand({
          TableName: TokenTable,
          Key: { userId, token: oldToken },
        }),
      )
      if (oldItem) {
        await sns.send(
          new DeleteEndpointCommand({ EndpointArn: oldItem.endpointArn }),
        )
        await docClient.send(
          new DeleteCommand({
            TableName: TokenTable,
            Key: { userId, token: oldToken },
          }),
        )
      }
    } catch (err) {
      // Non-fatal: the new token is already registered
      console.error('[Push] Failed to clean up old token:', err)
    }
  }

  return { statusCode: 200, body: JSON.stringify({ success: true }) }
}