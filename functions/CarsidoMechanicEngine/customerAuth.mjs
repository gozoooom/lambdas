/**
 * CUSTOMER identity for the service-request routes (/ServiceRequests, /ServiceVoucher).
 * Same two halves as mechanicAuth.mjs: the gateway's CognitoCustomerAuthorizer proves the
 * token signature (it lists the customer pool of every env, because one gateway serves
 * three stages), and this checks the issuer is the customer pool of the env this alias
 * runs as, so a dev token can never act on staging/prod.
 *
 * Pool ids are the customer (apex/marketplace/carumas) pools, as listed per env in
 * lib/env-config-check.sh ENV_RESOURCES.
 */
import { envFromContext } from "./mechanicAuth.mjs";

export const CUSTOMER_POOLS = {
  dev: "us-west-2_YbCcOFoOH",
  staging: "us-west-2_MBEiUbUEv",
  prod: "us-west-2_aWEnHDaAh",
};

export function customerCaller(event, context) {
  const claims = event?.requestContext?.authorizer?.claims;
  if (!claims?.sub) return { ok: false, reason: "no_verified_claims" };
  const env = envFromContext(context);
  const expected = process.env.CUSTOMER_USER_POOL_ID || CUSTOMER_POOLS[env];
  const iss = String(claims.iss || "");
  if (!expected || !iss.endsWith(`/${expected}`)) {
    return { ok: false, reason: "wrong_environment_token", detail: `token issued by ${iss.split("/").pop() || "unknown"}, this stage expects ${expected}` };
  }
  if (claims.token_use && claims.token_use !== "id") return { ok: false, reason: "not_an_id_token" };
  return {
    ok: true, userId: claims.sub, env,
    email: claims.email_verified === false || claims.email_verified === "false" ? null : (claims.email || null),
    firstName: claims.given_name || (claims.name ? String(claims.name).split(/\s+/)[0] : null),
  };
}
