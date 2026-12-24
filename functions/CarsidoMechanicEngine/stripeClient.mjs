/**
 * Minimal Stripe REST client (fetch; no npm package in the zip, no layer).
 *
 * KEYS. The secret key is read from Secrets Manager `zoooom/stripe/secret-key/{env}` (the same
 * secret ZoooomStripeOps uses; dev holds an sk_test_ key). Before ANY call the key is checked
 * against the configured mode (payments.mode) and the env: dev refuses anything but sk_test_.
 * A key or card data is never logged; errors carry only Stripe's type/code/message.
 *
 * `fetchImpl` and `secretFor` are injectable so tests never touch the network.
 */
import { keyAllowed } from "./payments.mjs";

const API = "https://api.stripe.com";
const keyCache = new Map(); // env -> {key, at}
const KEY_TTL_MS = 10 * 60 * 1000;

/** Form-encode nested params the way Stripe expects: a[b][0][c]=v. */
export function formEncode(obj, prefix = "", out = []) {
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (x !== null && typeof x === "object" ? formEncode(x, `${key}[${i}]`, out) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(x))}`)));
    else if (typeof v === "object") formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.join("&");
}

export class StripeError extends Error {
  constructor(status, e) {
    super(e?.message || `stripe ${status}`);
    this.name = "StripeError"; this.status = status;
    this.type = e?.type || null; this.code = e?.code || null; this.declineCode = e?.decline_code || null;
    this.paymentIntent = e?.payment_intent || null; this.setupIntent = e?.setup_intent || null;
  }
}

export function makeStripe({ env, mode, secretFor, fetchImpl = fetch, timeoutMs = 20000 }) {
  async function key() {
    const hit = keyCache.get(env);
    const k = hit && Date.now() - hit.at < KEY_TTL_MS ? hit.key : await secretFor(`zoooom/stripe/secret-key/${env}`);
    if (!keyAllowed(k, mode, env)) {
      throw Object.assign(new Error(`stripe key refused: env ${env} / mode ${mode} needs ${mode === "live" ? "sk_live_" : "sk_test_"}`), { code: "stripe_key_refused", status: 503 });
    }
    keyCache.set(env, { key: k, at: Date.now() });
    return k;
  }

  /** call("POST", "/v1/payment_intents", params, {account, idempotencyKey}) */
  async function call(method, path, params = {}, { account, idempotencyKey } = {}) {
    const k = await key();
    const body = formEncode(params);
    const url = method === "GET" || method === "DELETE" ? `${API}${path}${body ? `?${body}` : ""}` : `${API}${path}`;
    const headers = { Authorization: `Bearer ${k}` }; // the account's default API version (what ZoooomStripeOps uses)
    if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (account) headers["Stripe-Account"] = account;
    if (idempotencyKey && method === "POST") headers["Idempotency-Key"] = idempotencyKey;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, { method, headers, body: method === "POST" ? body : undefined, signal: ctl.signal });
    } finally { clearTimeout(timer); }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new StripeError(res.status, json.error);
    return json;
  }
  return {
    call,
    get: (p, q, o) => call("GET", p, q, o),
    post: (p, b, o) => call("POST", p, b, o),
    del: (p, o) => call("DELETE", p, {}, o),
  };
}
