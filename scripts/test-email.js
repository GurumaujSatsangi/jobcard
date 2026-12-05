// Send one test email with the settings in .env, to check email works.
//
//   node scripts/test-email.js you@iacs.res.in
//
// Prints which method is used (SMTP or Microsoft Graph) and, if it fails,
// Microsoft's reason (e.g. "basic authentication is disabled").
import "dotenv/config";
import { mailConfigured, mailMethod, sendMail } from "../src/mailer.js";

const to = process.argv[2];
if (!to || !/^[^\s@]+@[^\s@]+$/.test(to)) {
  console.error("Usage: node scripts/test-email.js you@iacs.res.in");
  process.exit(1);
}
if (!mailConfigured()) {
  console.error("Email is not set up: put MAIL_FROM and either SMTP_USER + SMTP_PASS (SMTP) or MS_TENANT_ID + MS_CLIENT_ID + MS_CLIENT_SECRET (Graph) in .env.");
  process.exit(1);
}

console.log(`Sending a test email to ${to} using ${mailMethod()} from ${process.env.MAIL_FROM}…`);
try {
  await sendMail({
    to,
    subject: "Test email from the IACS Online Job Card Portal",
    html: "<p>This is a test email from the IACS Online Job Card Portal.</p><p>If you can read this, email notifications are working.</p>",
  });
  console.log("Sent. Check the inbox (and the junk folder).");
  process.exit(0);
} catch (err) {
  console.error("Not sent:", err.message);
  if (/5\.7\.139|basic auth|SmtpClientAuthentication is disabled|5\.7\.3/i.test(err.message)) {
    console.error("\nMicrosoft refused the password login for SMTP. Either the IT admin turns on");
    console.error("'Authenticated SMTP' for this mailbox, or use Microsoft Graph instead (README).");
  } else if (/535|Authentication unsuccessful/i.test(err.message)) {
    console.error("\nWrong password, or the account uses MFA (then an app password is needed).");
  }
  process.exit(1);
}
