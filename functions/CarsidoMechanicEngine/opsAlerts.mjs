/**
 * Ops alerts for service payments (Round 5, Dec 24 2026, DEV): absorption budget 80% / 100%, charges that
 * still fail after every automatic retry, and holds that could not be placed in time (auto-cancel).
 * Channels (config payments.alerts): Slack chat.postMessage with the existing Zoooom bot token
 * (Secrets Manager `zoooom/slack/support-bot` {botToken}, the same bot ZoooomMechanicRewardNotify /
 * ZoooomMechanicSignupNotify use; it has chat:write only, so it must be INVITED to the channel) and
 * SES email to alerts.email. No slackChannelId -> email only. Never throws; never includes card data.
 */
const money = (n) => `$${Number(n || 0).toFixed(2)}`;

export function alertText(kind, d = {}, env = "dev") {
  const tag = env === "prod" ? "" : `[${env}] `;
  switch (kind) {
    case "budget": return {
      subject: `${tag}Carsido absorption budget at ${d.pct}% for ${d.month}`,
      text: `Carsido has absorbed ${money(d.absorbedUsd)} of the ${money(d.budgetUsd)} monthly budget for ${d.month} (${d.pct}% threshold).`
        + (d.pct >= 100 ? (d.stopAbsorbing ? " Absorbing has stopped: new bills show normal fees until next month or a budget change (config customerFees.absorb.monthlyBudgetUsd)."
          : " Config says keep absorbing (payments.alerts.stopAbsorbingAtBudget = false).") : ""),
    };
    case "failed_final": return {
      subject: `${tag}Service payment failed after all retries (${d.kind === "late_fee" ? "late fee" : "service"} ${money(d.amount)})`,
      text: `Request ${d.requestId}: the ${d.kind === "late_fee" ? "late fee" : "service charge"} of ${money(d.amount)} still failed after ${d.attempts} automatic retries`
        + ` (${d.failureCode || "card_error"}). The customer was asked to update their card and can retry any time; their standing is NOT penalized automatically.`
        + ` Staff: check the internal tool (Service payments) and follow up.`,
    };
    case "preauth_cancel": return {
      subject: `${tag}Appointment cancelled: card hold not secured in time`,
      text: `Request ${d.requestId} (job ${d.jobId || "-"}, start ${d.startAt || "-"}) was cancelled free of charge because no card hold could be placed `
        + `${d.hoursBefore} h before the visit (${d.failureCode || "no valid hold"}). The mechanic was told and the slot released. No fee, no offense.`,
    };
    default: return { subject: `${tag}Carsido payments alert: ${kind}`, text: JSON.stringify(d).slice(0, 1500) };
  }
}

/** deps: env, ses, SendEmailCommand, from, secretFor(name), fetchImpl */
export function makeOpsAlerts({ env, ses, SendEmailCommand, from, secretFor, fetchImpl = fetch, log = console }) {
  let token = null, tokenAt = 0;
  async function slackToken(secretId) {
    if (token && Date.now() - tokenAt < 600000) return token;
    const raw = await secretFor(secretId);
    token = JSON.parse(raw || "{}").botToken || null; tokenAt = Date.now();
    return token;
  }
  async function slack(cfg, text) {
    if (!cfg.slackChannelId) return { sent: false, reason: "no_channel" };
    try {
      const t = await slackToken(cfg.slackSecretId);
      if (!t) return { sent: false, reason: "no_token" };
      const r = await fetchImpl("https://slack.com/api/chat.postMessage", { method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${t}` },
        body: JSON.stringify({ channel: cfg.slackChannelId, text, unfurl_links: false }) });
      const j = await r.json().catch(() => ({}));
      return j.ok ? { sent: true, ts: j.ts } : { sent: false, reason: j.error || `http_${r.status}` }; // not_in_channel = invite the bot
    } catch (e) { return { sent: false, reason: e.message }; }
  }
  async function email(cfg, m) {
    if (!cfg.email) return { sent: false, reason: "no_email" };
    try {
      const r = await ses.send(new SendEmailCommand({ Source: from, Destination: { ToAddresses: [cfg.email] },
        Message: { Subject: { Data: m.subject, Charset: "UTF-8" }, Body: { Text: { Data: m.text, Charset: "UTF-8" } } } }));
      return { sent: true, messageId: r.MessageId };
    } catch (e) { return { sent: false, reason: e.name || e.message }; }
  }
  return async function sendAlert(cfg, kind, data) {
    if (!cfg) return { skipped: "alerts_not_configured" };
    const m = alertText(kind, data, env);
    const [e, s] = await Promise.all([email(cfg, m), slack(cfg, `*${m.subject}*\n${m.text}`)]);
    log.log?.(JSON.stringify({ opsAlert: kind, email: e.sent ? "sent" : e.reason, slack: s.sent ? "sent" : s.reason }));
    return { subject: m.subject, email: e, slack: s };
  };
}
