// Email notifications to indentors, sent from an Outlook (Microsoft 365)
// mailbox (see README: "Email notifications"). Two ways to send; SMTP is used
// when SMTP_USER and SMTP_PASS are set, otherwise Microsoft Graph.
//
// .env (common):
//   MAIL_FROM         Mailbox the emails are sent from, e.g. onlinejobcard@iacs.res.in
//   APP_URL           Public address of the portal, e.g. https://jobcard.apnamoodle.in (for links)
// SMTP:
//   SMTP_USER         Mailbox login (usually the same as MAIL_FROM)
//   SMTP_PASS         Its password (or an app password if the account uses MFA)
//   SMTP_HOST         Default smtp.office365.com
//   SMTP_PORT         Default 587 (STARTTLS)
// Microsoft Graph:
//   MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET (app registration with Mail.Send)
//
// Emails are sent in the background: a mail problem never blocks or fails a
// submission or an assignment; it is only logged.
import nodemailer from "nodemailer";
import { sectionLabel } from "./constants.js";

const env = (k) => process.env[k]?.trim();
const smtpConfigured = () => Boolean(env("SMTP_USER") && env("SMTP_PASS"));
const graphConfigured = () => Boolean(env("MS_TENANT_ID") && env("MS_CLIENT_ID") && env("MS_CLIENT_SECRET"));
export const mailConfigured = () => Boolean(env("MAIL_FROM") && (smtpConfigured() || graphConfigured()));
export const mailMethod = () => (smtpConfigured() ? "SMTP" : graphConfigured() ? "Microsoft Graph" : null);

// ---------- SMTP ----------

let transport = null;
function smtpTransport() {
  transport ??= nodemailer.createTransport({
    host: env("SMTP_HOST") || "smtp.office365.com",
    port: Number(env("SMTP_PORT") || 587),
    secure: Number(env("SMTP_PORT") || 587) === 465, // 587 upgrades with STARTTLS
    requireTLS: true,
    auth: { user: env("SMTP_USER"), pass: env("SMTP_PASS") },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
  return transport;
}

async function sendSmtp({ to, subject, html }) {
  await smtpTransport().sendMail({
    from: { name: "IACS Online Job Card Portal", address: env("MAIL_FROM") },
    to,
    subject,
    html,
    text: htmlToText(html),
  });
}

// Plain-text copy of the email for mail apps that don't show HTML.
function htmlToText(html) {
  return html
    .replace(/<br\s*\/?>|<\/(p|tr|h1|div)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------- Microsoft Graph ----------

let token = null; // { value, expires }

async function getToken() {
  if (token && token.expires > Date.now() + 60_000) return token.value;
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(env("MS_TENANT_ID"))}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env("MS_CLIENT_ID"),
      client_secret: env("MS_CLIENT_SECRET"),
      scope: "https://graph.microsoft.com/.default",
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`sign-in failed: ${data.error_description?.split("\r\n")[0] || data.error || res.status}`);
  token = { value: data.access_token, expires: Date.now() + Number(data.expires_in ?? 3600) * 1000 };
  return token.value;
}

/** Send one email (SMTP or Graph, whichever is set up). Throws on failure. */
export async function sendMail(mail) {
  return smtpConfigured() ? sendSmtp(mail) : sendGraph(mail);
}

async function sendGraph({ to, subject, html }) {
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(env("MAIL_FROM"))}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await getToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: "HTML", content: html },
        toRecipients: [{ emailAddress: { address: to } }],
      },
      saveToSentItems: true,
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (res.status !== 202) {
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) token = null;
    throw new Error(`Graph sendMail ${res.status}: ${data.error?.message ?? ""}`);
  }
}

/** Fire-and-forget: send if email is set up, log any problem. */
function notify(mail) {
  if (!mailConfigured() || !mail.to) return;
  sendMail(mail).catch((err) => console.error(`Email to ${mail.to} not sent:`, err.message));
}

// ---------- templates ----------

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const statusLink = (arn) => {
  const base = env("APP_URL")?.replace(/\/+$/, "");
  return base ? `${base}/?arn=${encodeURIComponent(String(arn).replaceAll("/", "-"))}` : null;
};

function layout(title, intro, rows, arn) {
  const link = statusLink(arn);
  return `<!doctype html><html><body style="margin:0;background:#f4f5f9;font-family:Arial,Helvetica,sans-serif;color:#212529">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f9;padding:24px 12px"><tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;overflow:hidden;border:1px solid #e3e5ec">
    <tr><td style="background:#041353;color:#ffffff;padding:16px 22px;font-size:15px;font-weight:bold">IACS Online Job Card Portal</td></tr>
    <tr><td style="padding:22px">
      <h1 style="font-size:19px;margin:0 0 10px;color:#041353">${h(title)}</h1>
      <p style="margin:0 0 16px;line-height:1.5">${intro}</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px">
        ${rows.filter(([, v]) => v).map(([k, v]) => `<tr><td style="padding:8px 10px;border:1px solid #e3e5ec;background:#f7f8fc;width:38%;color:#555">${h(k)}</td><td style="padding:8px 10px;border:1px solid #e3e5ec">${v}</td></tr>`).join("")}
      </table>
      ${link ? `<p style="margin:20px 0 0"><a href="${h(link)}" style="display:inline-block;background:#041353;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:4px;font-weight:bold">Check application status</a></p>` : ""}
      <p style="margin:20px 0 0;font-size:12px;color:#6c757d;line-height:1.5">Keep your Application Reference Number (ARN) to track this job card. This is an automatic email from the Workshop, IACS; please do not reply to it.</p>
    </td></tr>
  </table></td></tr></table></body></html>`;
}

/** After a job card is submitted. */
export function notifySubmitted(jc) {
  notify({
    to: jc.email,
    subject: `Job card received: ${jc.arn}`,
    html: layout(
      "Your job card application has been received",
      `Dear ${h(jc.firstName)} ${h(jc.lastName)}, your application has been submitted. A technician will be assigned soon.`,
      [
        ["Application Reference Number", `<strong style="font-family:Consolas,monospace">${h(jc.arn)}</strong>`],
        ["Section", h(sectionLabel(jc.section))],
        ["CREW Serial Number", h(jc.crewSerialNumber)],
        ["Room / Lab No.", h(jc.roomNumber)],
        ["Description of the issue", h(jc.description)],
      ],
      jc.arn,
    ),
  });
}

/** After a technician is assigned (or reassigned). */
export function notifyAssigned(jc, tech) {
  const contact = tech.mobile || (tech.phone ? `Ext. ${tech.phone}` : null);
  const badge = tech.amcName
    ? `<span style="background:#fff3cd;color:#7a5300;border-radius:999px;padding:2px 8px;font-size:12px;font-weight:bold">AMC Staff</span>`
    : `<span style="background:#f0f2ff;color:#041353;border-radius:999px;padding:2px 8px;font-size:12px;font-weight:bold">IACS Staff</span>`;
  notify({
    to: jc.email,
    subject: `Technician assigned: ${jc.arn}`,
    html: layout(
      "A technician has been assigned",
      `Dear ${h(jc.firstName)} ${h(jc.lastName)}, a technician has been assigned to your job card and will attend to it.`,
      [
        ["Application Reference Number", `<strong style="font-family:Consolas,monospace">${h(jc.arn)}</strong>`],
        ["Section", h(sectionLabel(jc.section))],
        ["Technician", `${h(tech.name)} &nbsp;${badge}`],
        ["AMC", h(tech.amcName)],
        ["Contact", h(contact)],
        ["Description of the issue", h(jc.description)],
      ],
      jc.arn,
    ),
  });
}
