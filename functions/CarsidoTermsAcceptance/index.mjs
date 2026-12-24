/**
 * CarsidoTermsAcceptance — Lambda entry. Logic lives in terms.mjs (tested without the SDK);
 * this file only wires the DynamoDB store. See terms.mjs for routes, table and config.
 *
 * Table per env from the alias: $LATEST/Dev -> CarsidoTermsAcceptance_dev. DEV ONLY so far
 * (Dec 24 2026): no Staging/Prod alias exists, and the routes are deployed on the dev stage only.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { handle, envFromContext, reply, CONFIG_SUBJECT } from "./terms.mjs";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });

let cache = { at: 0, table: "", row: null };
const CONFIG_TTL_MS = 30_000;

function storeFor(table) {
  return {
    async latestConfig() {
      if (cache.table === table && Date.now() - cache.at < CONFIG_TTL_MS) return cache.row;
      const out = await ddb.send(new QueryCommand({
        TableName: table,
        KeyConditionExpression: "subject = :s AND begins_with(sk, :v)",
        ExpressionAttributeValues: { ":s": CONFIG_SUBJECT, ":v": "v#" },
        ScanIndexForward: false,
        Limit: 1,
      }));
      cache = { at: Date.now(), table, row: out.Items?.[0] || null };
      return cache.row;
    },
    async acceptances(subject) {
      const items = [];
      let ExclusiveStartKey;
      do {
        const out = await ddb.send(new QueryCommand({
          TableName: table,
          KeyConditionExpression: "subject = :s",
          ExpressionAttributeValues: { ":s": subject },
          ScanIndexForward: false,
          ExclusiveStartKey,
        }));
        items.push(...(out.Items || []));
        ExclusiveStartKey = out.LastEvaluatedKey;
      } while (ExclusiveStartKey && items.length < 1000);
      return items;
    },
    async putAcceptance(row) {
      await ddb.send(new PutCommand({
        TableName: table,
        Item: row,
        ConditionExpression: "attribute_not_exists(subject) AND attribute_not_exists(sk)",
      }));
    },
  };
}

export const handler = async (event, context) => {
  const env = envFromContext(context);
  const table = process.env.TERMS_TABLE || `CarsidoTermsAcceptance_${env}`;
  try {
    return await handle(event, context, storeFor(table));
  } catch (err) {
    console.error("[terms] failed", err?.name, err?.message);
    return reply(500, { error: "internal_error" });
  }
};
