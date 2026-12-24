/**
 * Customer emails for service requests: quote_ready, booked, completed (Dec 24 2026).
 * Same SES setup as ZoooomOfferNotification (SendEmail, From noreply@zoooom.app), with
 * Carsido-branded copy. NO sensitive data: no address, no mechanic contact, no amounts
 * beyond the estimate total, no request id in the link. Best effort: an email never
 * blocks or undoes a transition. Respects notificationPreferences.emailNotifications.
 * The SES client class is passed in, so this module is tested without the SDK.
 */
export const FROM = "noreply@zoooom.app";
export const SITE = {
  dev: "https://dev.d3th70nkfmzhp2.amplifyapp.com",
  staging: "https://staging.d3th70nkfmzhp2.amplifyapp.com", // TODO confirm before any staging promote
  prod: "https://carsido.com",                              // TODO confirm before any prod promote
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => `$${Number(n || 0).toFixed(2)}`;

/** {subject, heading, body, cta} per kind. `p` = {service, vehicle, firstName?, total?, when?} */
export function emailCopy(kind, p) {
  const car = p.vehicle ? `${p.vehicle.year} ${p.vehicle.make} ${p.vehicle.model}` : "your car";
  switch (kind) {
    case "quote_ready": return {
      subject: "Your Carsido quote is ready",
      heading: "A mechanic sent you a quote",
      body: `A Carsido mechanic quoted ${p.service} for ${car}${p.total != null ? `: ${money(p.total)} estimated` : ""}. Review it and accept to book with a saved card. You're charged by your mechanic's business only after the service is done, including tax.`,
      cta: "Review your quote" };
    case "booked": return {
      subject: "Your Carsido service is booked",
      heading: "You're booked",
      body: `${p.service} for ${car} is booked${p.when ? ` for ${p.when}` : ""}. Your mechanic${p.mechanicFirstName ? `, ${p.mechanicFirstName},` : ""} will come to you. Your card is saved. You're charged by your mechanic's business after the service is done, including tax.`,
      cta: "See your appointment" };
    case "completed": return {
      subject: "Your Carsido service is done",
      heading: "Service complete",
      body: `${p.service} for ${car} is done.${p.recordAdded ? " We added it to your car's service history." : ""} Tell us how it went.`,
      cta: "Rate your mechanic" };
    // Round 3 (reminders, offense warnings): the caller passes its own Carsido copy.
    default: return p.copy?.subject ? p.copy : null;
  }
}

export function renderEmail(kind, p, env) {
  const c = emailCopy(kind, p);
  if (!c) return null;
  const url = c.mechanic ? (SITE[env] || SITE.dev) : `${SITE[env] || SITE.dev}/dashboard/service/appointments`;
  const footer = c.mechanic ? "You get this email because you take jobs on Carsido Mechanic." : "You get this email because you asked for mobile car service on Carsido.";
  const html = `<!DOCTYPE html><html lang="en"><body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5"><tr><td align="center" style="padding:32px 12px">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:12px">
<tr><td style="padding:28px 32px 0;font-size:20px;font-weight:700;letter-spacing:-0.3px">Carsido</td></tr>
<tr><td style="padding:16px 32px 0;font-size:24px;font-weight:700">${esc(c.heading)}</td></tr>
<tr><td style="padding:12px 32px 0;font-size:16px;line-height:24px;color:#333">${p.firstName ? `Hi ${esc(p.firstName)},<br><br>` : ""}${esc(c.body)}</td></tr>
<tr><td style="padding:24px 32px 32px"><a href="${url}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600">${esc(c.cta)}</a></td></tr>
</table>
<p style="font-size:12px;color:#888;margin:16px 0 0">${esc(footer)}</p>
</td></tr></table></body></html>`;
  const text = `${p.firstName ? `Hi ${p.firstName},\n\n` : ""}${c.body}\n\n${c.cta}: ${url}\n\n${footer}`;
  return { subject: c.subject, html, text };
}

export function makeEmailer({ ses, SendEmailCommand, env, prefsFor }) {
  return async function sendServiceEmail(kind, to, userId, p) {
    try {
      if (!to) return { sent: false, reason: "no_email" };
      if (prefsFor) {
        const prefs = await prefsFor(userId).catch(() => null);
        if (prefs && (prefs.emailNotifications === false || prefs.serviceEmailNotifications === false)) return { sent: false, reason: "opted_out" };
      }
      const m = renderEmail(kind, p, env);
      if (!m) return { sent: false, reason: "no_template" };
      const r = await ses.send(new SendEmailCommand({
        Source: FROM, Destination: { ToAddresses: [to] },
        Message: { Subject: { Data: m.subject, Charset: "UTF-8" }, Body: { Html: { Data: m.html, Charset: "UTF-8" }, Text: { Data: m.text, Charset: "UTF-8" } } },
      }));
      console.log(JSON.stringify({ serviceEmail: kind, sent: true, messageId: r.MessageId })); // never log the address
      return { sent: true };
    } catch (e) {
      console.warn(JSON.stringify({ serviceEmail: kind, error: e.name || e.message }));
      return { sent: false, error: e.name };
    }
  };
}
