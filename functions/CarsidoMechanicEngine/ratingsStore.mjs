/**
 * Ratings + outcome stats: the I/O half (rules are in ratings.mjs).
 *
 * Tables:
 *   CarsidoMechanicRating_{env}    jobId (HASH). One row per completed job, created at
 *                                  completion. GSI OpenRevealIndex (openReveal, revealAt) is
 *                                  SPARSE: only still-blind rows, read by the every-minute sweep.
 *   CarsidoMechanicCustomer_{env}  customerUserId (HASH). neverMatchMechanicIds (string set),
 *                                  preferredMechanicUserId, and hist_<mechanicUserId> counters.
 *
 * Stats live on the mechanic profile as top-level counters updated with ADD (atomic,
 * creates the attribute if missing): statCompleted, statSvc_<service>, statArrivals,
 * statOnTime, statOffers, statReplies, statRatingSum, statRatingCount.
 */
import { BatchGetCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { revealEffects, shouldReveal, validateRating, arrivedOnTime } from "./ratings.mjs";

const iso = (t) => new Date(t).toISOString();

export function makeRatings({ ddb, T, loadRatingsConfig, onMechanicRated }) {
  const add = (mechanicUserId, counters) => {
    const names = {}, values = {}, parts = [];
    Object.entries(counters).forEach(([k, v], i) => { names[`#c${i}`] = k; values[`:c${i}`] = v; parts.push(`#c${i} :c${i}`); });
    return ddb.send(new UpdateCommand({
      TableName: T.profile, Key: { mechanicUserId },
      UpdateExpression: `ADD ${parts.join(", ")}`,
      ConditionExpression: "attribute_exists(mechanicUserId)", // never create a stray profile
      ExpressionAttributeNames: names, ExpressionAttributeValues: values,
    })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; });
  };

  async function onArrived(job, now) {
    await add(job.mechanicUserId, { statArrivals: 1, statOnTime: arrivedOnTime(job, now) ? 1 : 0 });
  }

  async function onOffer(mechanicUserId, replied) {
    await add(mechanicUserId, { statOffers: 1, statReplies: replied ? 1 : 0 });
  }

  /** Job completed: count it, open the blind rating window, bump the pair's history. */
  async function onCompleted(job, now) {
    const cfg = await loadRatingsConfig();
    await add(job.mechanicUserId, { statCompleted: 1, [`statSvc_${job.serviceType}`]: 1 });
    await ddb.send(new PutCommand({
      TableName: T.rating,
      Item: {
        jobId: job.jobId, requestId: job.requestId, mechanicUserId: job.mechanicUserId, customerUserId: job.customerUserId,
        serviceType: job.serviceType, completedAt: iso(now),
        revealAt: iso(now + cfg.value.revealAfterDays * 86400000), revealed: false, openReveal: "1",
      },
      ConditionExpression: "attribute_not_exists(jobId)",
    })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; });
    if (job.customerUserId) {
      await ddb.send(new UpdateCommand({
        TableName: T.customer, Key: { customerUserId: job.customerUserId },
        UpdateExpression: "ADD #h :one SET updatedAt = :now",
        ExpressionAttributeNames: { "#h": `hist_${job.mechanicUserId}` },
        ExpressionAttributeValues: { ":one": 1, ":now": iso(now) },
      }));
    }
  }

  async function getRow(jobId) {
    return (await ddb.send(new GetCommand({ TableName: T.rating, Key: { jobId } }))).Item || null;
  }

  /**
   * Submit one side's rating. side = "customer" | "mechanic"; who = that side's user id.
   * Returns { http, ... }. A side can rate once; it cannot change after the reveal.
   */
  async function rate(side, jobId, who, input, now) {
    const cfg = await loadRatingsConfig();
    const row = await getRow(jobId);
    const owner = side === "customer" ? row?.customerUserId : row?.mechanicUserId;
    if (!row || owner !== who) return { http: 404, error: "no_rating_for_this_job" };
    const field = side === "customer" ? "byCustomer" : "byMechanic";
    if (row[field]) return { http: 409, error: "already_rated" };
    if (row.revealed) return { http: 410, error: "rating_window_closed" };
    const { rating, errors } = validateRating(side, input, cfg.value);
    if (errors.length) return { http: 400, error: "invalid_rating", errors };
    const value = { ...rating, at: iso(now) };
    try {
      await ddb.send(new UpdateCommand({
        TableName: T.rating, Key: { jobId },
        UpdateExpression: `SET ${field} = :v`,
        ConditionExpression: `attribute_not_exists(${field}) AND revealed = :f`,
        ExpressionAttributeValues: { ":v": value, ":f": false },
      }));
    } catch (e) {
      if (e.name === "ConditionalCheckFailedException") return { http: 409, error: "already_rated" };
      throw e;
    }
    const fresh = { ...row, [field]: value };
    const revealed = shouldReveal(fresh, now) ? await reveal(fresh, now) : false;
    return { http: 200, status: revealed ? "revealed" : "waiting_for_other_side" };
  }

  /** Unblind once, then apply the effects. Idempotent under races (conditional flip). */
  async function reveal(row, now) {
    const cfg = await loadRatingsConfig();
    try {
      await ddb.send(new UpdateCommand({
        TableName: T.rating, Key: { jobId: row.jobId },
        UpdateExpression: "SET revealed = :t, revealedAt = :now REMOVE openReveal",
        ConditionExpression: "revealed = :f",
        ExpressionAttributeValues: { ":t": true, ":f": false, ":now": iso(now) },
      }));
    } catch (e) {
      if (e.name === "ConditionalCheckFailedException") return false; // someone else revealed it
      throw e;
    }
    const fx = revealEffects(row, cfg.value);
    if (fx.mechanicStars != null) await add(row.mechanicUserId, { statRatingSum: fx.mechanicStars, statRatingCount: 1 });
    // Level + activation forfeit (a rating below 3 while the bonus is reserved).
    if (fx.mechanicStars != null && onMechanicRated) await onMechanicRated(row.mechanicUserId, fx.mechanicStars, now);
    if (row.customerUserId && (fx.neverMatch || fx.preferred)) {
      const names = {}, values = { ":now": iso(now) };
      let expr;
      if (fx.neverMatch) {
        values[":m"] = new Set([row.mechanicUserId]);
        expr = "ADD neverMatchMechanicIds :m SET updatedAt = :now";
        // A blocked mechanic can never stay the preferred one.
        const c = (await ddb.send(new GetCommand({ TableName: T.customer, Key: { customerUserId: row.customerUserId } }))).Item;
        if (c?.preferredMechanicUserId === row.mechanicUserId) expr += " REMOVE preferredMechanicUserId";
      } else {
        values[":p"] = row.mechanicUserId;
        expr = "SET preferredMechanicUserId = :p, preferredSetAt = :now, updatedAt = :now";
      }
      await ddb.send(new UpdateCommand({
        TableName: T.customer, Key: { customerUserId: row.customerUserId },
        UpdateExpression: expr, ExpressionAttributeValues: values,
        ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
      }));
    }
    return true;
  }

  /** Every minute (with the offer sweep): unblind ratings whose window ended. */
  async function sweepReveals(now) {
    const r = await ddb.send(new QueryCommand({
      TableName: T.rating, IndexName: "OpenRevealIndex",
      KeyConditionExpression: "openReveal = :o AND revealAt <= :now",
      ExpressionAttributeValues: { ":o": "1", ":now": iso(now) }, Limit: 50,
    }));
    let n = 0;
    for (const k of r.Items || []) {
      const row = await getRow(k.jobId);
      if (row && shouldReveal(row, now) && (await reveal(row, now))) n++;
    }
    return n;
  }

  /** What the engine should know about this customer before matching. */
  async function customerContext(customerUserId) {
    const c = (await ddb.send(new GetCommand({ TableName: T.customer, Key: { customerUserId } }))).Item;
    if (!c) return { neverMatchMechanicIds: [], customerHistory: {}, preferredMechanicUserId: null };
    const customerHistory = {};
    for (const [k, v] of Object.entries(c)) if (k.startsWith("hist_")) customerHistory[k.slice(5)] = Number(v);
    return {
      neverMatchMechanicIds: [...(c.neverMatchMechanicIds || [])],
      customerHistory,
      preferredMechanicUserId: c.preferredMechanicUserId || null,
    };
  }

  async function rowsForJobs(jobIds) {
    const out = {};
    for (let i = 0; i < jobIds.length; i += 100) {
      const r = await ddb.send(new BatchGetCommand({
        RequestItems: { [T.rating]: { Keys: jobIds.slice(i, i + 100).map((jobId) => ({ jobId })) } },
      }));
      for (const it of r.Responses?.[T.rating] || []) out[it.jobId] = it;
    }
    return out;
  }

  return { onArrived, onOffer, onCompleted, rate, reveal, sweepReveals, customerContext, rowsForJobs, getRow };
}
