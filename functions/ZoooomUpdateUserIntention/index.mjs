import { DynamoDBClient } from "@aws-sdk/client-dynamodb"
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb"

// POST /user/user_intention
//
// Saves what someone told onboarding they came to do, ON THEIR ACCOUNT, so it
// follows them to every device:
//   interests      the routes they picked (own | sell | research | buy | service), in order
//                  ("service" = mobile mechanic service, Dec 24 2026)
//   userIntention  the legacy single intention string (MyGarage still sends it)
//
// SECURITY (2026-12-17): this used to take { userId, email } from the request
// body, so any signed-in user could overwrite anyone's row. The gateway now wraps
// the request as { __viaGateway, authSub, body } (mapping template, passthrough
// NEVER, same as /user/get_user_dashboard), and the row is found from the
// verified sub only. Any userId/email in the body is ignored.

const REGION = process.env.VITE_AWS_REGION || "us-west-2"
const USER_TABLE = process.env.VITE_AWS_USER_TABLE || "ZoooomUser_dev"

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }))

const ROUTES = ["own", "sell", "research", "buy", "service"]
// The labels the app sends (onboarding cards and the legacy garage modal).
const INTENTIONS = ["Track Service", "Sell My Car", "Invite Seller", "Browse Marketplace", "Manage Cars"]

const reply = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) })

export const handler = async (event) => {
  if (!event || !event.__viaGateway) return reply(400, { error: "Bad request" })
  const sub = String(event.authSub || "")
  if (!sub) return reply(401, { error: "Sign in required" })
  const body = (event.body && typeof event.body === "object") ? event.body : {}

  const sets = []
  const values = {}
  const names = {}

  if (body.interests !== undefined) {
    if (!Array.isArray(body.interests)) return reply(400, { error: "interests must be a list" })
    const interests = [...new Set(body.interests.map(String))].filter((r) => ROUTES.includes(r))
    names["#i"] = "interests"
    values[":i"] = interests
    sets.push("#i = :i")
    names["#ia"] = "interestsUpdatedAt"
    values[":ia"] = new Date().toISOString()
    sets.push("#ia = :ia")
  }
  if (body.userIntention !== undefined) {
    const intention = String(body.userIntention || "").trim().slice(0, 40)
    if (intention && !INTENTIONS.includes(intention)) return reply(400, { error: "Unknown intention" })
    names["#u"] = "userIntention"
    values[":u"] = intention
    sets.push("#u = :u")
  }
  if (!sets.length) return reply(400, { error: "Nothing to save" })

  // The table key is (IdUser, email); look the row up by the verified sub.
  const found = await docClient.send(new QueryCommand({
    TableName: USER_TABLE,
    KeyConditionExpression: "IdUser = :s",
    ExpressionAttributeValues: { ":s": sub },
    Limit: 1,
  }))
  const row = found.Items?.[0]
  if (!row) return reply(404, { error: "User does not exist" })

  await docClient.send(new UpdateCommand({
    TableName: USER_TABLE,
    Key: { IdUser: row.IdUser, email: row.email },
    UpdateExpression: "SET " + sets.join(", "),
    ConditionExpression: "attribute_exists(IdUser)",
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }))

  return reply(200, { success: true, interests: values[":i"], userIntention: values[":u"] })
}
