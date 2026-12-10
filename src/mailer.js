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
// Emails to indentors are sent in the background: a mail problem never blocks
// or fails a submission or an assignment. Each one is first saved in the
// email_outbox table and then sent; if sending fails it is tried again later
// (after 1, 5, 15, 30 minutes, then 1, 2 and 4 hours; 8 tries in all), by the
// portal and by the every-minute cron script (scripts/telegram-sync.js), so a
// mail outage of a few hours loses nothing. Codes and links that the person is
// waiting for on screen (vacation mode) are sent at once instead.
import nodemailer from "nodemailer";
import { plainQuery } from "./db.js";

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

async function sendSmtp({ to, cc, subject, html }) {
  await smtpTransport().sendMail({
    from: { name: "IACS Online Job Card Portal", address: env("MAIL_FROM") },
    to,
    ...(cc ? { cc } : {}),
    subject,
    html,
    text: htmlToText(html),
  });
}

// Plain-text copy of the email for mail apps that don't show HTML.
function htmlToText(html) {
  return html
    .replace(/<head[\s\S]*?<\/head>/i, "")
    .replace(/\s+/g, " ")                              // source line breaks are not text
    .replace(/<\/td>\s*<td[^>]*>/gi, ": ")             // "Label: value" for table rows
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|tr|table|div)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ ([.,:;!?])/g, "$1")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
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

async function sendGraph({ to, cc, subject, html }) {
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(env("MAIL_FROM"))}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await getToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: "HTML", content: html },
        toRecipients: [{ emailAddress: { address: to } }],
        ...(cc ? { ccRecipients: [].concat(cc).map((address) => ({ emailAddress: { address } })) } : {}),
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

/** Send now and report: "SENT", "FAILED" or "NOT_CONFIGURED" (never throws). */
async function sendReported(mail) {
  if (!mailConfigured()) return "NOT_CONFIGURED";
  try { await sendMail(mail); return "SENT"; } catch (err) {
    console.error(`Email to ${mail.to} not sent:`, err.message);
    return "FAILED";
  }
}

// ---------- outbox (retries) ----------

const RETRY_MINUTES = [1, 5, 15, 30, 60, 120, 240];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const NO_TABLE = 1146;

/** Fire-and-forget: save the email in the outbox and send it (retried later if that fails). */
function notify(mail) {
  if (!mailConfigured() || !mail.to) return;
  (async () => {
    let id;
    try {
      ({ insertId: id } = await plainQuery(
        "INSERT INTO email_outbox (to_addr, subject, body) VALUES (?, ?, ?)",
        [String(mail.to).slice(0, 255), String(mail.subject).slice(0, 255), JSON.stringify(mail)],
      ));
    } catch (err) {
      // No outbox (database older than this code, or MySQL down): send once, as before.
      if (err?.errno !== NO_TABLE) console.error("Email outbox not available:", err.message);
      return sendMail(mail).catch((e) => console.error(`Email to ${mail.to} not sent:`, e.message));
    }
    await deliver(id);
  })().catch((err) => console.error("Email outbox:", err.message));
}

// Send one outbox email. The row is claimed first (next try pushed 5 minutes
// ahead), so two processes never send the same email at the same time.
async function deliver(id) {
  const { rowCount: claimed } = await plainQuery(
    `UPDATE email_outbox SET attempts = attempts + 1, next_attempt_at = UTC_TIMESTAMP(3) + INTERVAL 5 MINUTE
      WHERE id = ? AND status = 'PENDING' AND next_attempt_at <= UTC_TIMESTAMP(3)`,
    [id],
  );
  if (!claimed) return;
  const { rows: [row] } = await plainQuery("SELECT to_addr, body, attempts FROM email_outbox WHERE id = ?", [id]);
  try {
    await sendMail(JSON.parse(row.body));
    await plainQuery("UPDATE email_outbox SET status = 'SENT', sent_at = UTC_TIMESTAMP(3), last_error = NULL WHERE id = ?", [id]);
  } catch (err) {
    const tries = Number(row.attempts);
    const giveUp = tries >= MAX_ATTEMPTS;
    const wait = RETRY_MINUTES[Math.min(tries, RETRY_MINUTES.length) - 1];
    await plainQuery(
      "UPDATE email_outbox SET status = ?, next_attempt_at = UTC_TIMESTAMP(3) + INTERVAL ? MINUTE, last_error = ? WHERE id = ?",
      [giveUp ? "FAILED" : "PENDING", wait, String(err.message).slice(0, 500), id],
    );
    console.error(`Email to ${row.to_addr} not sent (try ${tries} of ${MAX_ATTEMPTS}${giveUp ? ", giving up" : `, next try in ${wait} min`}):`, err.message);
  }
}

/** Send the outbox emails whose next try is due. Returns how many were tried. */
export async function flushOutbox(limit = 20) {
  if (!mailConfigured()) return 0;
  const { rows } = await plainQuery(
    "SELECT id FROM email_outbox WHERE status = 'PENDING' AND next_attempt_at <= UTC_TIMESTAMP(3) ORDER BY id LIMIT ?",
    [limit],
  );
  for (const r of rows) await deliver(r.id);
  return rows.length;
}

/** In the portal: retry due emails every minute. */
export function startOutbox() {
  const run = () => flushOutbox().catch((err) => { if (err?.errno !== NO_TABLE) console.error("Email outbox:", err.message); });
  run();
  setInterval(run, 60_000).unref();
}

/** Counts for /healthz. */
export async function outboxStats() {
  const { rows } = await plainQuery(
    `SELECT status, COUNT(*) AS n FROM email_outbox
      WHERE status <> 'SENT' OR sent_at > UTC_TIMESTAMP(3) - INTERVAL 1 DAY GROUP BY status`,
  );
  const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  return { pending: by.PENDING ?? 0, failed: by.FAILED ?? 0, sentLastDay: by.SENT ?? 0 };
}

/** Sent emails hold personal details: keep them 30 days (failed ones 90). */
export async function pruneOutbox() {
  try {
    await plainQuery(
      `DELETE FROM email_outbox WHERE (status = 'SENT' AND sent_at < UTC_TIMESTAMP(3) - INTERVAL 30 DAY)
                                  OR (status = 'FAILED' AND created_at < UTC_TIMESTAMP(3) - INTERVAL 90 DAY)`,
    );
  } catch (err) {
    if (err?.errno !== NO_TABLE) console.error("Pruning the email outbox failed:", err.message);
  }
}

// ---------- templates ----------
//
// Tahoma body, the portal's navy header, and a plain-text copy (SMTP) built
// from the HTML. Wording as agreed with the Workshop.

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const FONT = "Tahoma, Geneva, Verdana, sans-serif";
const HELP_EMAIL = "onlinejobcard@iacs.res.in";
const HELP_EXT = "1703";

// Track link: the portal's status window opened on this ARN.
const trackLink = (arn) => {
  const base = env("APP_URL")?.replace(/\/+$/, "");
  return base ? `${base}/dashboard?arn=${encodeURIComponent(String(arn).replaceAll("/", "-"))}` : null;
};

const p = (html, extra = "") => `<p style="margin:0 0 14px;font-family:${FONT};font-size:14px;line-height:1.6;color:#212529;${extra}">${html}</p>`;

const arnBox = (arn) => `
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 18px;border-collapse:collapse">
    <tr><td style="background:#f0f2ff;border-left:4px solid #041353;padding:10px 14px;font-family:${FONT};font-size:14px;color:#212529">
      <strong>Application Reference Number (ARN):</strong>
      <span style="font-family:Consolas,'Courier New',monospace;font-size:15px;font-weight:bold;color:#041353;letter-spacing:.5px">&nbsp;${h(arn)}</span>
    </td></tr>
  </table>`;

const helpAndSignOff = () => `
  ${p(`For any queries or assistance, please feel free to reach out to us at
    <a href="mailto:${HELP_EMAIL}" style="color:#041353;font-weight:bold">${HELP_EMAIL}</a>
    or contact us at <strong>Extension No. ${HELP_EXT}</strong>.`)}
  ${p("We appreciate your patience and cooperation.")}
  ${p("Regards,<br><strong>Team Online Job Card Portal</strong>", "margin:22px 0 0")}`;

function layout(bodyHtml) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f5f9;font-family:${FONT}">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f9;padding:24px 12px"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e3e5ec;border-radius:8px;overflow:hidden">
      <tr><td style="background:#041353;padding:16px 24px;font-family:${FONT};font-size:16px;font-weight:bold;color:#ffffff">
        Online Job Card Portal
        <div style="font-size:12px;font-weight:normal;color:#c9d2ff;margin-top:2px">Engineering Workshop, Indian Association for the Cultivation of Science</div>
      </td></tr>
      <tr><td style="padding:26px 24px 24px">${bodyHtml}</td></tr>
    </table>
    <div style="font-family:${FONT};font-size:11px;color:#8a8f9c;margin-top:12px">This is an automatic email from the Online Job Card Portal.</div>
  </td></tr></table>
</body></html>`;
}

/** After a job card is submitted. */
export function notifySubmitted(jc) {
  const link = trackLink(jc.arn);
  notify({
    to: jc.email,
    subject: `Job Card Application Received: ${jc.arn}`,
    html: layout(`
      ${p(`Dear ${h(jc.firstName)},`)}
      ${p("Greetings!")}
      ${p("This is to inform you that we have successfully received your job card application.")}
      ${arnBox(jc.arn)}
      ${p("You will receive email notifications whenever there is an update regarding your job card application.")}
      ${link ? `
        ${p("You can check the current status of your application by visiting the link below:")}
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 8px"><tr><td style="background:#041353;border-radius:4px">
          <a href="${h(link)}" style="display:inline-block;padding:10px 20px;font-family:${FONT};font-size:14px;font-weight:bold;color:#ffffff;text-decoration:none">Track Your Application</a>
        </td></tr></table>
        ${p(`<a href="${h(link)}" style="color:#041353;font-size:12px;word-break:break-all">${h(link)}</a>`, "margin:0 0 18px")}` : ""}
      ${helpAndSignOff()}`),
  });
}

/** After technicians are assigned (or changed). techs: [{ name, mobile, phone }] */
export function notifyAssigned(jc, techs) {
  const list = Array.isArray(techs) ? techs : [techs];
  const row = (label, value) => `<tr>
      <td style="padding:8px 12px;border:1px solid #e3e5ec;background:#f7f8fc;font-family:${FONT};font-size:14px;color:#555;width:40%">${label}</td>
      <td style="padding:8px 12px;border:1px solid #e3e5ec;font-family:${FONT};font-size:14px;color:#212529;font-weight:bold">${value}</td></tr>`;
  const techRows = list.map((tech) => {
    const contact = tech.mobile ? tech.mobile : tech.phone ? `Ext. ${tech.phone}` : "Not available";
    return row("Technician Name", h(tech.name))
      + row("Contact Number", tech.mobile ? `<a href="tel:+91${h(tech.mobile)}" style="color:#041353">${h(contact)}</a>` : h(contact));
  }).join("");
  const many = list.length > 1;
  notify({
    to: jc.email,
    subject: `Technician Assigned – ${jc.arn}`,
    html: layout(`
      ${p(`Dear ${h(jc.firstName)},`)}
      ${p("Greetings!")}
      ${p(many
        ? "This is to inform you that technicians have been assigned to attend to your job card application."
        : "This is to inform you that a technician has been assigned to attend to your job card application.")}
      ${arnBox(jc.arn)}
      ${p(`<strong>Technician Details:</strong>`, "margin:0 0 8px")}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 18px">
        ${techRows}
      </table>
      ${p("The assigned technician is expected to visit your location shortly to attend to the reported service request. You are requested to kindly get in touch with the assigned technician, if required, to coordinate and confirm your availability at the location for the scheduled visit.")}
      ${helpAndSignOff()}`),
  });
}

const regards = () => p("Regards,<br><strong>Team Online Job Card Portal</strong>", "margin:22px 0 0");
const helpLink = `<a href="mailto:${HELP_EMAIL}" style="color:#041353;font-weight:bold">${HELP_EMAIL}</a>`;
const kvRow = (label, value) => `<tr>
      <td style="padding:8px 12px;border:1px solid #e3e5ec;background:#f7f8fc;font-family:${FONT};font-size:14px;color:#555;width:40%">${label}</td>
      <td style="padding:8px 12px;border:1px solid #e3e5ec;font-family:${FONT};font-size:14px;color:#212529;font-weight:bold">${value}</td></tr>`;
const kvTable = (rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 18px">${rows}</table>`;

/** After an admin rejects a job card. */
export function notifyRejected(jc, { reason, remarks }) {
  notify({
    to: jc.email,
    subject: `Job Card Application Rejected: ${jc.arn}`,
    html: layout(`
      ${p(`Dear ${h(jc.firstName)} ${h(jc.lastName)},`)}
      ${p("Greetings!")}
      ${p("We regret to inform you that your job card application has been rejected.")}
      ${arnBox(jc.arn)}
      ${kvTable(kvRow("Reason for Rejection", h(reason)) + kvRow("Admin Remarks", remarks ? h(remarks).replace(/\n/g, "<br>") : "—"))}
      ${p(`We request you to kindly review the reason for rejection. If you require any clarification or assistance, please feel free to reach out to us at ${helpLink} or contact us at <strong>Extension No. ${HELP_EXT}</strong>.`)}
      ${p("Thank you for your understanding.")}
      ${regards()}`),
  });
}

/** Vacation mode: the temporary access link. CC to the portal mailbox. Returns the send result. */
export function sendVacationLink({ email, startDate, endDate, link }) {
  return sendReported({
    to: email,
    cc: HELP_EMAIL,
    subject: "Online Job Card Portal – Temporary Access Link - VACATION MODE",
    html: layout(`
      ${p("Dear Sir/Ma'am,")}
      ${p("Greetings!")}
      ${p("A temporary access link has been generated to view job card applications submitted during the specified vacation period.")}
      ${p("<strong>Access Details:</strong>", "margin:0 0 8px")}
      ${kvTable(kvRow("Start Date", h(startDate)) + kvRow("End Date", h(endDate))
        + kvRow("Access Link", `<a href="${h(link)}" style="color:#041353;word-break:break-all">${h(link)}</a>`))}
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 18px"><tr><td style="background:#041353;border-radius:4px">
        <a href="${h(link)}" style="display:inline-block;padding:10px 20px;font-family:${FONT};font-size:14px;font-weight:bold;color:#ffffff;text-decoration:none">Open Job Card Applications</a>
      </td></tr></table>
      ${p("The link provides access to job card applications across all sections submitted within the specified date range.")}
      ${p("Please note that this link will remain active only until the end date mentioned above and will automatically expire thereafter.")}
      ${p(`In case of any query, please feel free to reach out to us at ${helpLink} or contact us at <strong>Extension Number ${HELP_EXT}</strong>.`)}
      ${regards()}`),
  });
}

/** Vacation mode: one-time password for opening the link. Returns the send result. */
export function sendVacationOtp({ email, code, minutes }) {
  return sendReported({
    to: email,
    subject: `Your verification code: ${code} – Online Job Card Portal`,
    html: layout(`
      ${p("Dear Sir/Ma'am,")}
      ${p("Greetings!")}
      ${p("Use the verification code below to open the job card applications (vacation mode access link):")}
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 18px;border-collapse:collapse">
        <tr><td style="background:#f0f2ff;border-left:4px solid #041353;padding:12px 18px;font-family:Consolas,'Courier New',monospace;font-size:24px;font-weight:bold;letter-spacing:6px;color:#041353">${h(code)}</td></tr>
      </table>
      ${p(`This code is valid for ${minutes} minutes and can be used once. If you did not request it, you can ignore this email.`)}
      ${p(`In case of any query, please feel free to reach out to us at ${helpLink} or contact us at <strong>Extension Number ${HELP_EXT}</strong>.`)}
      ${regards()}`),
  });
}
