// The vacation mode link: /vacation/<token>. Email -> one-time code -> a
// one-hour session showing the job cards submitted in the vacation's dates.
import { Router } from "express";
import crypto from "node:crypto";
import { limiter as sharedLimiter } from "../rate-limit.js";
import { query } from "../db.js";
import { SECTIONS, STATUS, sectionLabel, REJECTION_REASONS, arnFromParam, arnPath } from "../constants.js";
import { techNamesSql, techniciansOfJob } from "../assignments.js";
import { techniciansFor, assignTechnicians, rejectJobCard } from "../job-actions.js";
import { assignLog, rejectLog } from "../activity-log.js";
import { sendVacationOtp } from "../mailer.js";
import { sameOriginOnly } from "../auth/session-auth.js";
import {
  OTP_MINUTES, OTP_MAX_ATTEMPTS, SESSION_MINUTES, istDayStart, dayString, fmtDayLong, vacationState, secretHash, findVacation,
} from "../vacation.js";

const router = Router();
router.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
  next();
});
router.use(sameOriginOnly);

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fmt = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : null);
const COOKIE = "jc_vac";
const isProd = process.env.NODE_ENV === "production";
const cookieOpts = (token) => ({ httpOnly: true, secure: isProd, sameSite: "lax", path: `/vacation/${token}` });

// Per connection; the counts are shared and survive restarts (rate-limit.js).
const limiter = (name, limit, message) => sharedLimiter(name, {
  windowMs: 15 * 60 * 1000,
  limit,
  handler: (req, res) => res.status(429).render("vacation", {
    ...base(req.vacation), mode: "email", error: message, email: "",
    maskedEmail: req.vacation ? maskEmail(req.vacation.email) : "", notice: null,
  }),
});
const otpLimiter = limiter("vacation-otp", 6, "Too many codes requested. Please wait 15 minutes and try again.");
const verifyLimiter = limiter("vacation-verify", 15, "Too many attempts. Please wait 15 minutes and try again.");

// Per link, whoever asks: at most 15 codes a day. Each code allows
// OTP_MAX_ATTEMPTS tries, so nobody can try more than 75 of the million
// possible codes a day, from any number of connections.
const CODES_PER_DAY = 15;

// Common view values.
const base = (v) => ({
  title: "Job card applications (vacation mode)",
  hideNotice: true,
  token: v?.token ?? "",
  startDate: v ? fmtDayLong(dayString(v.start_date)) : "",
  endDate: v ? fmtDayLong(dayString(v.end_date)) : "",
});

// "ab***@iacs.res.in"
const maskEmail = (e) => {
  const [user, domain] = String(e).split("@");
  return `${user.slice(0, 2)}${"*".repeat(Math.max(1, Math.min(6, user.length - 2)))}@${domain}`;
};

// Every route: load the vacation; links that are unknown, revoked, not yet
// active or expired get an explanation page instead.
router.use("/:token", asyncRoute(async (req, res, next) => {
  const v = await findVacation(req.params.token);
  const state = v ? vacationState(v) : "INVALID";
  if (state === "ACTIVE") {
    req.vacation = v;
    return next();
  }
  const reasons = {
    INVALID: "This link is not valid. Please check that you opened the complete link from the email.",
    REVOKED: "This link has been turned off by the admin.",
    EXPIRED: `This link expired after ${v && fmtDayLong(dayString(v.end_date))}.`,
    SCHEDULED: `This link becomes active on ${v && fmtDayLong(dayString(v.start_date))}.`,
  };
  res.status(state === "INVALID" ? 404 : 403).render("vacation", { ...base(state === "INVALID" ? null : v), mode: "closed", error: reasons[state] });
}));

async function currentSession(req) {
  const raw = req.cookies?.[COOKIE];
  if (typeof raw !== "string" || raw.length > 100) return null;
  const { rows: [s] } = await query(
    "SELECT * FROM vacation_sessions WHERE token_hash = ? AND vacation_id = ? AND expires_at > UTC_TIMESTAMP(3)",
    [secretHash(raw), req.vacation.id],
  );
  return s ?? null;
}

// The page: email form, code form, or (signed in) the job cards.
router.get("/:token", asyncRoute(async (req, res) => {
  const v = req.vacation;
  const session = await currentSession(req);
  if (!session) {
    const step = req.query.step === "code" ? "code" : "email";
    return res.render("vacation", { ...base(v), mode: step, error: null, email: "", maskedEmail: maskEmail(v.email), notice: null });
  }

  const section = SECTIONS.some((s) => s.value === req.query.section) ? req.query.section : "";
  const from = istDayStart(dayString(v.start_date));
  const to = istDayStart(dayString(v.end_date), 1);
  const { rows } = await query(
    `SELECT jc.arn, jc.created_at, jc.first_name, jc.last_name, jc.email, jc.contact_number, jc.department, jc.section,
            jc.crew_serial_number, jc.room_number, jc.lab_in_charge, jc.description, jc.status, jc.rejection_reason,
            ${techNamesSql("jc")} AS technicians,
            a.room_number AS ac_room, a.in_charge AS ac_in_charge
       FROM job_cards jc
       LEFT JOIN ac_units a ON a.crew_serial_number = jc.crew_serial_number
      WHERE jc.created_at >= ? AND jc.created_at < ? ${section ? "AND jc.section = ?" : ""}
      ORDER BY jc.created_at DESC
      LIMIT 2000`,
    [from, to, ...(section ? [section] : [])],
  );
  const { rows: counts } = await query(
    "SELECT section, COUNT(*) AS n FROM job_cards WHERE created_at >= ? AND created_at < ? GROUP BY section",
    [from, to],
  );
  const bySection = new Map(counts.map((c) => [c.section, Number(c.n)]));
  res.render("vacation", {
    ...base(v),
    mode: "list",
    section,
    sessionEnds: fmt(session.expires_at),
    sections: SECTIONS.map((s) => ({ value: s.value, label: s.label, count: bySection.get(s.value) ?? 0 })),
    total: [...bySection.values()].reduce((a, b) => a + b, 0),
    jobs: rows.map((r) => ({
      arn: r.arn,
      submittedOn: fmt(r.created_at),
      indentor: `${r.first_name} ${r.last_name}`,
      email: r.email,
      contact: r.contact_number,
      department: r.department,
      section: sectionLabel(r.section),
      crewSerialNumber: r.section === "AC_REFRIGERATION" ? r.crew_serial_number : null,
      room: r.ac_room || r.room_number,
      inCharge: r.ac_in_charge || r.lab_in_charge,
      description: r.description,
      status: r.status,
      rejection: r.rejection_reason ? REJECTION_REASONS[r.rejection_reason] ?? r.rejection_reason : null,
      technicians: r.technicians,
      url: `/vacation/${v.token}/job/${arnPath(r.arn)}`,
      canAssign: r.status !== STATUS.CLOSED && r.status !== STATUS.REJECTED,
    })),
  });
}));

// Step 1: email -> a code is sent (only to the email the link was made for).
router.post("/:token/otp", otpLimiter, asyncRoute(async (req, res) => {
  const v = req.vacation;
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 255) : "";
  const page = (error, extra = {}) => res.status(error ? 400 : 200).render("vacation", {
    ...base(v), mode: "email", error, email, maskedEmail: maskEmail(v.email), notice: null, ...extra,
  });
  if (!email) return page("Enter your email address.");
  if (email !== v.email.toLowerCase()) return page("This email address doesn't match the one this link was sent to.");

  const { rows: [today] } = await query(
    "SELECT COUNT(*) AS n FROM vacation_otps WHERE vacation_id = ? AND created_at > UTC_TIMESTAMP(3) - INTERVAL 1 DAY",
    [v.id],
  );
  if (Number(today.n) >= CODES_PER_DAY) {
    return page("Too many codes have been requested for this link today. Please try again tomorrow, or contact the Help Desk.");
  }

  // One code a minute at most.
  const { rows: [recent] } = await query(
    "SELECT id FROM vacation_otps WHERE vacation_id = ? AND created_at > UTC_TIMESTAMP(3) - INTERVAL 60 SECOND LIMIT 1",
    [v.id],
  );
  if (!recent) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    // Older unused codes stop working.
    await query("UPDATE vacation_otps SET used_at = UTC_TIMESTAMP(3) WHERE vacation_id = ? AND used_at IS NULL", [v.id]);
    await query(
      "INSERT INTO vacation_otps (vacation_id, code_hash, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL ? MINUTE)",
      [v.id, secretHash(`${v.id}:${code}`), OTP_MINUTES],
    );
    const sent = await sendVacationOtp({ email: v.email, code, minutes: OTP_MINUTES });
    if (sent !== "SENT") {
      return page(sent === "NOT_CONFIGURED"
        ? "Email isn't set up on the server, so the code can't be sent. Please contact the Help Desk."
        : "The code could not be emailed. Please try again in a minute.");
    }
  }
  res.render("vacation", {
    ...base(v), mode: "code", error: null, email, maskedEmail: maskEmail(v.email),
    notice: recent
      ? "A code was sent less than a minute ago. Please check your inbox (and junk folder)."
      : `A 6-digit code has been sent to ${maskEmail(v.email)}. It is valid for ${OTP_MINUTES} minutes.`,
  });
}));

// Step 2: the code -> a one-hour session.
router.post("/:token/verify", verifyLimiter, asyncRoute(async (req, res) => {
  const v = req.vacation;
  const code = typeof req.body?.code === "string" ? req.body.code.replace(/\D/g, "").slice(0, 6) : "";
  const page = (error) => res.status(400).render("vacation", {
    ...base(v), mode: "code", error, email: "", maskedEmail: maskEmail(v.email), notice: null,
  });
  const { rows: [otp] } = await query(
    `SELECT * FROM vacation_otps
      WHERE vacation_id = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP(3)
      ORDER BY id DESC LIMIT 1`,
    [v.id],
  );
  if (!otp) return page("The code has expired or was already used. Please request a new code.");
  // Count the attempt first, atomically: parallel requests can't get more than
  // OTP_MAX_ATTEMPTS tries between them.
  const { rowCount: counted } = await query(
    "UPDATE vacation_otps SET attempts = attempts + 1 WHERE id = ? AND attempts < ? AND used_at IS NULL",
    [otp.id, OTP_MAX_ATTEMPTS],
  );
  if (!counted) return page("Too many wrong codes. Please request a new code.");
  const ok = code.length === 6
    && crypto.timingSafeEqual(Buffer.from(secretHash(`${v.id}:${code}`)), Buffer.from(otp.code_hash));
  if (!ok) {
    const { rows: [now] } = await query("SELECT attempts FROM vacation_otps WHERE id = ?", [otp.id]);
    const left = OTP_MAX_ATTEMPTS - Number(now?.attempts ?? OTP_MAX_ATTEMPTS);
    return page(left > 0 ? `That code is not correct. ${left} attempt${left === 1 ? "" : "s"} left.` : "Too many wrong codes. Please request a new code.");
  }
  // Use the code up; only one request can do this, so it gives one session.
  const { rowCount: used } = await query("UPDATE vacation_otps SET used_at = UTC_TIMESTAMP(3) WHERE id = ? AND used_at IS NULL", [otp.id]);
  if (!used) return page("The code has expired or was already used. Please request a new code.");
  const raw = crypto.randomBytes(32).toString("base64url");
  // The session lasts an hour, but never past the end of the vacation.
  const ends = new Date(Math.min(Date.now() + SESSION_MINUTES * 60_000, istDayStart(dayString(v.end_date), 1).getTime()));
  await query("INSERT INTO vacation_sessions (vacation_id, token_hash, expires_at) VALUES (?, ?, ?)", [v.id, secretHash(raw), ends]);
  await query("DELETE FROM vacation_sessions WHERE expires_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY");
  res.cookie(COOKIE, raw, { ...cookieOpts(v.token), maxAge: ends.getTime() - Date.now() });
  res.redirect(`/vacation/${v.token}`);
}));

// ---------- one job card: assign / reassign technicians, reject ----------

// Signed in, and the job card was submitted in the vacation's dates.
async function loadJob(req, res) {
  const v = req.vacation;
  if (!(await currentSession(req))) {
    res.redirect(`/vacation/${v.token}`);
    return null;
  }
  const { rows: [jc] } = await query(
    `SELECT jc.*, a.room_number AS ac_room, a.in_charge AS ac_in_charge
       FROM job_cards jc LEFT JOIN ac_units a ON a.crew_serial_number = jc.crew_serial_number
      WHERE jc.arn = ? AND jc.created_at >= ? AND jc.created_at < ?`,
    [arnFromParam(req.params.arn), istDayStart(dayString(v.start_date)), istDayStart(dayString(v.end_date), 1)],
  );
  if (!jc) {
    res.status(404).render("vacation", { ...base(v), mode: "closed", error: "That job card isn't one of the applications shared through this link." });
    return null;
  }
  return jc;
}

async function renderJob(req, res, jc, { notice = null, error = null, status = 200 } = {}) {
  const v = req.vacation;
  const assigned = await techniciansOfJob(jc.id);
  res.status(status).render("vacation", {
    ...base(v),
    mode: "job",
    notice,
    error,
    backUrl: `/vacation/${v.token}`,
    jobUrl: `/vacation/${v.token}/job/${arnPath(jc.arn)}`,
    job: {
      arn: jc.arn,
      status: jc.status,
      section: sectionLabel(jc.section),
      indentor: `${jc.first_name} ${jc.last_name}`,
      email: jc.email,
      contact: jc.contact_number,
      department: jc.department,
      crewSerialNumber: jc.section === "AC_REFRIGERATION" ? jc.crew_serial_number : null,
      room: jc.ac_room || jc.room_number,
      inCharge: jc.ac_in_charge || jc.lab_in_charge,
      description: jc.description,
      submittedOn: fmt(jc.created_at),
      assigned: assigned.length ? assigned.map((t) => t.name) : jc.technician_name ? [jc.technician_name] : [],
      assignedIds: assigned.map((t) => t.id),
      assignedAt: fmt(jc.assigned_at),
      materials: jc.materials_issued,
      closedAt: fmt(jc.closed_at),
      rejection: jc.rejected_at
        ? { reason: REJECTION_REASONS[jc.rejection_reason] ?? jc.rejection_reason, remarks: jc.rejection_remarks, by: jc.rejected_by, at: fmt(jc.rejected_at) }
        : null,
      canAssign: jc.status !== STATUS.CLOSED && jc.status !== STATUS.REJECTED,
      canReject: jc.status === STATUS.SUBMITTED || jc.status === STATUS.TECHNICIAN_ASSIGNED,
    },
    technicians: await techniciansFor(jc.section),
    reasons: Object.entries(REJECTION_REASONS).map(([value, label]) => ({ value, label })),
  });
}

const reload = (jc) => query("SELECT jc.*, a.room_number AS ac_room, a.in_charge AS ac_in_charge FROM job_cards jc LEFT JOIN ac_units a ON a.crew_serial_number = jc.crew_serial_number WHERE jc.id = ?", [jc.id]).then((r) => r.rows[0]);

router.get("/:token/job/:arn", asyncRoute(async (req, res) => {
  const jc = await loadJob(req, res);
  if (!jc) return;
  const done = { assigned: "Technicians saved. They have been alerted on Telegram and the indentor has been emailed.",
    rejected: "The job card was rejected. The indentor has been emailed." }[req.query.done] ?? null;
  await renderJob(req, res, jc, { notice: done });
}));

router.post("/:token/job/:arn/assign", asyncRoute(async (req, res) => {
  const jc = await loadJob(req, res);
  if (!jc) return;
  try {
    await assignTechnicians(jc.arn, { technicianIds: [].concat(req.body?.technicianIds ?? []) }, { log: assignLog(req) });
  } catch (err) {
    if (!err.expose) throw err;
    return renderJob(req, res, jc, { error: err.message, status: err.status });
  }
  res.redirect(`/vacation/${req.vacation.token}/job/${arnPath(jc.arn)}?done=assigned`);
}));

router.post("/:token/job/:arn/reject", asyncRoute(async (req, res) => {
  const jc = await loadJob(req, res);
  if (!jc) return;
  try {
    await rejectJobCard(jc.arn, req.body, `${req.vacation.email} (vacation link)`, { log: rejectLog(req) });
  } catch (err) {
    if (!err.expose) throw err;
    return renderJob(req, res, await reload(jc), { error: err.message, status: err.status });
  }
  res.redirect(`/vacation/${req.vacation.token}/job/${arnPath(jc.arn)}?done=rejected`);
}));

router.post("/:token/logout", asyncRoute(async (req, res) => {
  const raw = req.cookies?.[COOKIE];
  if (typeof raw === "string") await query("DELETE FROM vacation_sessions WHERE token_hash = ?", [secretHash(raw)]);
  res.clearCookie(COOKIE, cookieOpts(req.vacation.token));
  res.redirect(`/vacation/${req.vacation.token}`);
}));

export default router;
