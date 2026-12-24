/**
 * Payment emails (receipt, payment needs action, payment failed, late fee, refund). Dec 24 2026, DEV.
 * Same SES sender as serviceEmail.mjs (From noreply@zoooom.app). Transactional: sent even when the
 * customer turned marketing/service emails off. NEVER: the service address, card numbers beyond the
 * last 4, the 3-D Secure link, or ids in the URL (the link goes to the appointments page).
 */
import { FROM, SITE } from "./serviceEmail.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => `${n < 0 ? "-" : ""}$${Math.abs(Number(n || 0)).toFixed(2)}`;

export function paymentCopy(kind, p) {
  const car = p.vehicle ? `${p.vehicle.year} ${p.vehicle.make} ${p.vehicle.model}` : "your car";
  const biz = p.mechanicFirstName ? `${p.mechanicFirstName}'s business` : "your mechanic's business";
  switch (kind) {
    case "receipt": return { subject: "Your Carsido receipt", heading: "Payment received",
      body: `You paid ${money(p.total)} to ${biz} for ${p.service} on ${car}${p.card ? `, charged to your ${p.card.brand} ending ${p.card.last4}` : ""}. The charge is made by your mechanic's business through Carsido.`,
      cta: "See your appointment", lines: p.lines };
    case "payment_action": return { subject: "Please confirm your Carsido payment", heading: "Your bank wants you to confirm",
      body: `Your bank asked you to confirm the ${money(p.total)} payment for ${p.service} on ${car}. Open your appointment in Carsido and tap "Confirm payment".`,
      cta: "Confirm payment" };
    case "payment_failed": return { subject: "Your Carsido payment didn't go through", heading: "Payment didn't go through",
      body: `We couldn't charge ${money(p.total)} for ${p.service} on ${car}${p.reason ? ` (${p.reason})` : ""}. Open your appointment in Carsido to add another card and try again.`,
      cta: "Update payment" };
    case "late_fee": return { subject: "Carsido late cancellation fee", heading: p.reason === "no_show" ? "Missed appointment fee" : "Late cancellation fee",
      body: `A ${money(p.amount)} fee was charged by ${biz}${p.card ? ` to your ${p.card.brand} ending ${p.card.last4}` : ""}, under the cancellation policy you agreed to when booking.`,
      cta: "See details" };
    case "refund": return { subject: "Your Carsido refund", heading: "Refund on its way",
      body: `${money(p.amount)} is being refunded${p.card ? ` to your ${p.card.brand} ending ${p.card.last4}` : ""}. It usually shows up in 5-10 business days.`,
      cta: "See your appointment" };
    default: return null;
  }
}

export function renderPaymentEmail(kind, p, env) {
  const c = paymentCopy(kind, p);
  if (!c) return null;
  const url = `${SITE[env] || SITE.dev}/dashboard/service/appointments`;
  const rows = (c.lines || []).map((l) => `<tr><td style="padding:4px 0;color:#333">${esc(l.label)}${l.coveredByCarsido ? " <span style=\"color:#0a7\">(Carsido covers this)</span>" : ""}</td><td align="right" style="padding:4px 0;color:#333">${l.coveredByCarsido ? `<s>${money(l.amount)}</s>` : money(l.amount)}</td></tr>`).join("");
  const table = rows ? `<tr><td style="padding:16px 32px 0"><table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px">${rows}<tr><td style="padding:8px 0;font-weight:700;border-top:1px solid #eee">Total</td><td align="right" style="padding:8px 0;font-weight:700;border-top:1px solid #eee">${money(p.total)}</td></tr></table></td></tr>` : "";
  const html = `<!DOCTYPE html><html lang="en"><body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5"><tr><td align="center" style="padding:32px 12px">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:12px">
<tr><td style="padding:28px 32px 0;font-size:20px;font-weight:700">Carsido</td></tr>
<tr><td style="padding:16px 32px 0;font-size:24px;font-weight:700">${esc(c.heading)}</td></tr>
<tr><td style="padding:12px 32px 0;font-size:16px;line-height:24px;color:#333">${p.firstName ? `Hi ${esc(p.firstName)},<br><br>` : ""}${esc(c.body)}</td></tr>
${table}
<tr><td style="padding:24px 32px 32px"><a href="${url}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600">${esc(c.cta)}</a></td></tr>
</table>
<p style="font-size:12px;color:#888;margin:16px 0 0">Payments are processed by Stripe for your mechanic's business.</p>
</td></tr></table></body></html>`;
  const lineText = (c.lines || []).map((l) => `${l.label}: ${money(l.amount)}${l.coveredByCarsido ? " (Carsido covers this)" : ""}`).join("\n");
  const text = `${p.firstName ? `Hi ${p.firstName},\n\n` : ""}${c.body}\n\n${lineText ? `${lineText}\nTotal: ${money(p.total)}\n\n` : ""}${c.cta}: ${url}`;
  return { subject: c.subject, html, text };
}

export function makePaymentEmailer({ ses, SendEmailCommand, env }) {
  return async function sendPaymentEmail(kind, to, p) {
    try {
      if (!to) return { sent: false, reason: "no_email" };
      const m = renderPaymentEmail(kind, p, env);
      if (!m) return { sent: false, reason: "no_template" };
      const r = await ses.send(new SendEmailCommand({
        Source: FROM, Destination: { ToAddresses: [to] },
        Message: { Subject: { Data: m.subject, Charset: "UTF-8" }, Body: { Html: { Data: m.html, Charset: "UTF-8" }, Text: { Data: m.text, Charset: "UTF-8" } } },
      }));
      console.log(JSON.stringify({ paymentEmail: kind, sent: true, messageId: r.MessageId }));
      return { sent: true };
    } catch (e) {
      console.warn(JSON.stringify({ paymentEmail: kind, error: e.name || e.message }));
      return { sent: false, error: e.name };
    }
  };
}
