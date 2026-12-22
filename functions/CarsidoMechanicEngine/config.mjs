/**
 * Versioned config: CarsidoMechanicConfig_{env}, PK configKey, SK version (N).
 *
 * A change NEVER edits a row: it writes version N+1 under attribute_not_exists,
 * so two staff saving at once cannot silently overwrite each other, and every
 * quote/bill can name the exact version it used. The current value is the
 * highest version. Nothing falls back to code defaults at request time: a
 * missing key is a 503, because quietly charging a hard-coded price is worse
 * than refusing.
 */
import { GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
export { validateConfig } from "./validate.mjs";

const TTL_MS = 30_000;
const cache = new Map();

export async function loadConfig(ddb, table, key, { fresh = false } = {}) {
  const ck = `${table}|${key}`;
  const hit = cache.get(ck);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const r = await ddb.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: "configKey = :k",
    ExpressionAttributeValues: { ":k": key },
    ScanIndexForward: false,
    Limit: 1,
  }));
  const row = r.Items?.[0];
  if (!row) throw Object.assign(new Error(`config "${key}" not seeded`), { code: "config_missing", status: 503 });
  const v = { value: row.value, version: row.version, changedAt: row.changedAt };
  cache.set(ck, { at: Date.now(), v });
  return v;
}

export async function loadAll(ddb, table, keys) {
  const out = {};
  await Promise.all(keys.map(async (k) => { out[k] = await loadConfig(ddb, table, k); }));
  return out;
}

export async function putConfig(ddb, table, key, value, { changedBy, note, expectVersion }) {
  let current = null;
  try { current = await loadConfig(ddb, table, key, { fresh: true }); } catch (e) { if (e.code !== "config_missing") throw e; }
  if (expectVersion != null && (current?.version ?? 0) !== expectVersion) {
    throw Object.assign(new Error(`version conflict: live is ${current?.version ?? 0}, expected ${expectVersion}`),
      { code: "version_conflict", status: 409 });
  }
  const version = (current?.version ?? 0) + 1;
  await ddb.send(new PutCommand({
    TableName: table,
    Item: { configKey: key, version, value, changedBy, note: note || null, changedAt: new Date().toISOString() },
    ConditionExpression: "attribute_not_exists(version)",
  }));
  cache.delete(`${table}|${key}`);
  return { key, version, previousVersion: current?.version ?? null };
}

export async function getConfigVersion(ddb, table, key, version) {
  const r = await ddb.send(new GetCommand({ TableName: table, Key: { configKey: key, version } }));
  return r.Item || null;
}

