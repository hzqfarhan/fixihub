// Customer emails, sent through Resend (https://resend.com).
// The database queues one email per order event (hub.email_outbox); this worker sends it once and retries on failure.
import { hubServer } from "@/lib/server";

export type EmailJob = {
  id: string; lease: string; kind: "shipped"; to: string; attempts: number;
  order: { id: string; ref: string; customer_name: string; tracking_number: string | null; courier: string | null; shipped_at: string | null;
    address: string; items: { title: string; quantity: number }[] };
};

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const site = () => (process.env.SITE_URL || "").replace(/\/$/, "");
export const emailConfigured = () => Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);

/** "Your order has shipped" email (subject, HTML and plain text). */
export function shippedEmail(o: EmailJob["order"]) {
  const name = o.customer_name.trim().replace(/\s+/g, " ") || "there"; // full name: Malaysian names don't reliably start with the given name
  const courier = o.courier && o.courier !== "Other" ? o.courier : "our courier";
  const link = site() ? `${site()}/orders` : "";
  const subject = `Your order ${o.ref} has shipped`;
  const items = o.items.map(i => `${i.quantity} × ${i.title}`);
  const text = [
    `Hi ${name},`, "",
    `Good news: your order ${o.ref} is on its way with ${courier}.`, "",
    `Tracking number: ${o.tracking_number || "-"}`,
    o.courier && o.courier !== "Other" ? `Courier: ${o.courier}` : null,
    "", "In this parcel:", ...items.map(i => `  • ${i}`),
    ...(o.address ? ["", "Delivering to:", o.address] : []),
    ...(link ? ["", `View your order: ${link}`] : []),
    "", "Use the tracking number on the courier's website to follow your parcel.",
    "", "Thank you for buying from Buku Fixi.", "FIXIHUB",
  ].filter((l): l is string => l !== null).join("\n");
  const html = `<!doctype html><html><body style="margin:0;background:#f4f2ec;font-family:Helvetica,Arial,sans-serif;color:#1d1d1b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;padding:28px">
<tr><td style="font-size:13px;letter-spacing:.08em;color:#6b6b66">FIXIHUB · BUKU FIXI</td></tr>
<tr><td style="padding-top:10px;font-size:24px;font-weight:700">Your order is on its way 📦</td></tr>
<tr><td style="padding-top:14px;font-size:15px;line-height:1.55">Hi ${esc(name)},<br>Your order <b>${esc(o.ref)}</b> has shipped with ${esc(courier)}.</td></tr>
<tr><td style="padding-top:18px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f2ec;border-radius:12px;padding:16px">
<tr><td style="font-size:12px;color:#6b6b66">TRACKING NUMBER</td></tr>
<tr><td style="padding-top:4px;font-size:20px;font-weight:700;font-family:Menlo,Consolas,monospace;letter-spacing:.04em">${esc(o.tracking_number || "-")}</td></tr>
${o.courier && o.courier !== "Other" ? `<tr><td style="padding-top:6px;font-size:14px">Courier: ${esc(o.courier)}</td></tr>` : ""}
</table></td></tr>
<tr><td style="padding-top:18px;font-size:14px;font-weight:700">In this parcel</td></tr>
<tr><td style="padding-top:6px;font-size:14px;line-height:1.6">${items.map(esc).join("<br>")}</td></tr>
${o.address ? `<tr><td style="padding-top:14px;font-size:14px;font-weight:700">Delivering to</td></tr><tr><td style="padding-top:6px;font-size:14px;line-height:1.5;white-space:pre-line">${esc(o.address)}</td></tr>` : ""}
${link ? `<tr><td style="padding-top:22px"><a href="${esc(link)}" style="display:inline-block;background:#1d1d1b;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:999px;font-weight:700;font-size:14px">View my order</a></td></tr>` : ""}
<tr><td style="padding-top:22px;font-size:13px;color:#6b6b66;line-height:1.5">Use the tracking number on the courier's website to follow your parcel. Thank you for buying from Buku Fixi.</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html };
}

async function sendViaResend(job: EmailJob) {
  const mail = shippedEmail(job.order);
  const res = await fetch(process.env.RESEND_API_URL || "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": `fixihub-${job.id}` },
    body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [job.to], subject: mail.subject, html: mail.html, text: mail.text,
      ...(process.env.EMAIL_REPLY_TO ? { reply_to: process.env.EMAIL_REPLY_TO } : {}) }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`Resend ${res.status}: ${body.slice(0, 150)}`) as Error & { permanent?: boolean; untilReset?: boolean };
    err.permanent = res.status === 422 || res.status === 403; // bad address / unverified domain: retrying won't help soon
    err.untilReset = res.status === 429 && /daily|quota/i.test(body); // free plan: 100 a day, resets at midnight UTC
    throw err;
  }
}

/** Sends queued customer emails. Safe to call often; each email is sent once. */
export async function dispatchEmails() {
  if (!emailConfigured()) return { sent: 0, failed: 0, skipped: "Email not configured" };
  let sent = 0, failed = 0;
  const started = Date.now();
  for (let i = 0; i < 20 && Date.now() - started < 40000; i++) {
    const job = await hubServer<EmailJob | null>("email.claim", null);
    if (!job) break;
    try {
      await sendViaResend(job);
      await hubServer("email.sent", null, { id: job.id, lease: job.lease });
      sent++;
      await new Promise(r => setTimeout(r, 600)); // Resend default limit: 2 requests per second
    } catch (e) {
      failed++;
      const { permanent, untilReset } = e as { permanent?: boolean; untilReset?: boolean };
      const now = new Date(), reset = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 10);
      const delay = untilReset ? Math.ceil((reset - now.getTime()) / 1000) : permanent ? 6 * 3600 : Math.min(6 * 3600, 120 * 2 ** Math.min(job.attempts, 7));
      await hubServer("email.retry", null, { id: job.id, lease: job.lease, error: (e as Error).message, delay });
      if (untilReset) break; // the rest would hit the same limit
    }
  }
  return { sent, failed };
}
