import { Router } from "express";
import multer from "multer";
import { limiter } from "../rate-limit.js";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { query, cachedQuery, withTransaction } from "../db.js";
import { techNamesSql, visibleToTechSql } from "../assignments.js";
import { loginActivityRouter } from "./login-activity.js";
import { IMAGE_MIME, checkReceiptPhoto, compressReceipt } from "../image-pipeline.js";
import { STATUS, PS_STATUS, sectionLabel, normalizeCrewSerial, arnFromParam, arnPath } from "../constants.js";
import {
  PASSCODE_LENGTH,
  verifyPasscode,
  technicianAuth,
  startSession,
  endSession,
  getTechnician,
  requireTechnician,
  sameOriginOnly,
} from "../auth/technician-auth.js";

export const RECEIPT_DIR = path.resolve("uploads", "receipts");
fs.mkdirSync(RECEIPT_DIR, { recursive: true });

// Receipts are photos taken with the phone camera. Each is checked (clear
// enough, and for job cards the ARN printed on it must match) and compressed
// before it is saved; see src/image-pipeline.js.
const RECEIPT_MIME = IMAGE_MIME;

const receiptUpload = multer({
  storage: multer.diskStorage({
    destination: RECEIPT_DIR,
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase().slice(0, 10)}`),
  }),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, RECEIPT_MIME.has(file.mimetype)),
}).single("receipt");

const router = Router();

// Technician pages hold personal data; never cache them.
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
router.use(sameOriginOnly);

const title = "Technician Login";

// Wrong passcodes. A passcode has no account name to lock, so besides the
// limit per connection (10 in 15 minutes) there is one for everyone together:
// after 200 wrong passcodes in a day technician sign-in pauses until the day
// is over (technicians already signed in stay signed in). Someone guessing
// from many addresses would need years to find a passcode. Only failed
// attempts count; the counts are shared and survive restarts (rate-limit.js).
const lockedOut = (message) => (req, res) => {
  technicianAuth.record(req, "LOCKED", null);
  res.status(429).render("technician/login", { title, error: message });
};
const loginLimiter = limiter("tech-login-ip", {
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  handler: lockedOut("Too many wrong attempts. Please wait 15 minutes and try again."),
});
const everyoneLimiter = limiter("tech-login-all", {
  windowMs: 24 * 3600 * 1000,
  limit: 200,
  skipSuccessfulRequests: true,
  keyGenerator: () => "all",
  handler: lockedOut("Technician sign-in is paused for security after too many wrong passcodes. Please contact the Workshop admin."),
});

router.get("/login", async (req, res, next) => {
  try {
    if (await getTechnician(req, res)) return res.redirect("/technician");
    res.render("technician/login", { title, error: technicianAuth.endedNotice(req, res) });
  } catch (err) {
    next(err);
  }
});

router.post("/login", loginLimiter, everyoneLimiter, async (req, res, next) => {
  try {
    const passcode = String(req.body.passcode ?? "").trim();
    const tech = await verifyPasscode(passcode);
    if (!tech) {
      // The passcode itself is never recorded.
      await technicianAuth.record(req, "FAILED", null);
      return res.status(401).render("technician/login", {
        title,
        error: "Wrong passcode. Please check and try again.",
      });
    }
    await startSession(res, tech, req);
    res.redirect("/technician");
  } catch (err) {
    next(err);
  }
});

router.post("/logout", async (req, res, next) => {
  try {
    await endSession(req, res);
    res.redirect("/technician/login");
  } catch (err) {
    next(err);
  }
});

// Preventive services of this technician or of their child technicians ([id, id]).
// (Derived table so MySQL allows it inside an UPDATE of preventive_services.)
const OWN_PS_SQL = "ps.technician_id IN (SELECT id FROM (SELECT id FROM technician_accounts WHERE id = ? OR parent_id = ?) own)";

const fmt = (d) =>
  d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : null;

// Open jobs assigned to this technician or to one of their child technicians,
// in their own section only.
async function openJobsFor(tech) {
  const { rows } = await cachedQuery(
    `SELECT jc.arn, jc.first_name, jc.last_name, jc.contact_number, jc.department, jc.crew_serial_number,
            jc.description, jc.assigned_at, ${techNamesSql("jc")} AS team
       FROM job_cards jc
      WHERE ${visibleToTechSql("jc")} AND jc.section = ? AND jc.status <> ? AND jc.assigned_at IS NOT NULL
      ORDER BY jc.assigned_at ASC`,
    [tech.id, tech.id, tech.section, STATUS.CLOSED],
  );
  const jobs = rows.map((r) => ({
    kind: "job",
    arn: r.arn,
    action: `/technician/job-cards/${arnPath(r.arn)}/receipt`,
    indentor: `${r.first_name} ${r.last_name}`,
    contact: r.contact_number,
    department: r.department,
    crew: r.crew_serial_number,
    description: r.description,
    team: r.team,
    assignedAt: fmt(r.assigned_at),
    sortAt: r.assigned_at,
  }));

  // Preventive services (AC section only), shown with a "Preventive Service" badge.
  const { rows: ps } = await cachedQuery(
    `SELECT ps.ref, ps.service_type, ps.assigned_at, ps.requester_name, ps.requester_contact,
            ps.crew_serial_number, a.room_number, a.school, a.in_charge, ps.technician_name
       FROM preventive_services ps JOIN ac_units a ON a.crew_serial_number = ps.crew_serial_number
      WHERE ${OWN_PS_SQL} AND ps.status = ?`,
    [tech.id, tech.id, PS_STATUS.ASSIGNED],
  );
  const services = ps.map((r) => ({
    kind: "preventive",
    arn: r.ref,
    action: `/technician/preventive-services/${arnPath(r.ref)}/receipt`,
    serviceType: `Preventive Service ${r.service_type}`,
    indentor: r.requester_name,
    contact: r.requester_contact,
    department: [r.room_number, r.school].filter(Boolean).join(", "),
    inCharge: r.in_charge,
    crew: r.crew_serial_number,
    team: r.technician_name,
    assignedAt: fmt(r.assigned_at),
    sortAt: r.assigned_at,
  }));

  return [...jobs, ...services].sort((a, b) => new Date(a.sortAt) - new Date(b.sortAt));
}

// Service history of an AC: every job card raised for a CREW serial number,
// newest first. Typed in ("IACS/CREW/AC/00042", "42") or scanned from the keytag.
// Signed-in devices and login history.
router.use("/api/login-activity", requireTechnician, loginActivityRouter(technicianAuth));

router.get("/api/service-history", requireTechnician, async (req, res, next) => {
  try {
    const crew = normalizeCrewSerial(typeof req.query.crew === "string" ? req.query.crew.slice(0, 40) : "");
    if (!/^IACS\/CREW\/AC\/\d{5}$/.test(crew)) {
      return res.status(400).json({ error: "Enter a CREW Serial Number, e.g. IACS/CREW/AC/00042 or just 42." });
    }
    const { rows: [ac] } = await query(
      "SELECT crew_serial_number, brand, ac_type, capacity_tr, room_number, in_charge, school FROM ac_units WHERE crew_serial_number = ?",
      [crew],
    );
    if (!ac) return res.status(404).json({ error: `No AC found for ${crew}.` });
    const { rows } = await query(
      `SELECT jc.arn, jc.description, jc.status, jc.materials_issued, jc.created_at, jc.assigned_at, jc.closed_at,
              ${techNamesSql("jc")} AS tech_name
         FROM job_cards jc
        WHERE jc.crew_serial_number = ?
        ORDER BY jc.created_at DESC
        LIMIT 200`,
      [crew],
    );
    res.json({
      ac: {
        crewSerialNumber: ac.crew_serial_number,
        brand: ac.brand,
        type: [ac.ac_type, ac.capacity_tr && `${ac.capacity_tr} Ton`].filter(Boolean).join(", ") || null,
        place: [ac.room_number, ac.school].filter(Boolean).join(", ") || null,
        inCharge: ac.in_charge,
      },
      history: rows.map((r) => ({
        arn: r.arn,
        issue: r.description,
        status: r.status,
        closed: r.status === STATUS.CLOSED,
        materials: r.materials_issued,
        submittedOn: fmt(r.created_at),
        assignedOn: fmt(r.assigned_at),
        completedOn: fmt(r.closed_at),
        technician: r.tech_name || null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// One-time messages after a POST (Post/Redirect/Get). Carried in a short-lived,
// signed, httpOnly cookie instead of the URL, and cleared as soon as it is shown.
const FLASH_COOKIE = "jc_flash";
const flashOpts = {
  httpOnly: true,
  sameSite: "strict",
  secure: process.env.NODE_ENV === "production",
  path: "/technician",
  signed: true,
};

function setFlash(res, flash) {
  res.cookie(FLASH_COOKIE, flash, { ...flashOpts, maxAge: 60 * 1000 });
}

function takeFlash(req, res) {
  const flash = req.signedCookies?.[FLASH_COOKIE];
  if (flash === undefined) return null;
  res.clearCookie(FLASH_COOKIE, flashOpts);
  return flash && typeof flash === "object" ? flash : null;
}

const ERRORS = {
  busy: "Too many receipt uploads in a short time. Please wait 15 minutes and try again.",
  nofile: "Please take a photo of the signed receipt.",
  notfound: "This job is not assigned to you, or it is already closed.",
  upload: "The photo could not be uploaded. Please take it again (JPG or PNG photo).",
};

// message: a specific reason (e.g. from the photo check) shown instead of the code's text.
const fail = (res, code, message) => {
  setFlash(res, { type: "error", code, ...(message ? { message: String(message).slice(0, 400) } : {}) });
  res.redirect("/technician");
};

router.get("/", requireTechnician, async (req, res, next) => {
  try {
    const flash = takeFlash(req, res);
    res.render("technician/dashboard", {
      title: "My Jobs",
      jobs: await openJobsFor(req.technician),
      sectionName: sectionLabel(req.technician.section),
      done: flash?.type === "done" ? flash.arn : null,
      error: flash?.type === "error" ? flash.message ?? ERRORS[flash.code] ?? null : null,
    });
  } catch (err) {
    next(err);
  }
});

// Reading a receipt photo takes a lot of the server's time, so each
// technician may upload at most 20 in 15 minutes (plenty for real use).
const receiptLimiter = limiter("receipt", {
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => `technician-${req.technician.id}`,
  handler: (_req, res) => fail(res, "busy"),
});

// Open job card of this technician (or their child technicians)? Checked
// before the photo is read, and again (locked) when the job is closed.
const OPEN_JOB_SQL = (lock) => `SELECT jc.id FROM job_cards jc
  WHERE jc.arn = ? AND ${visibleToTechSql("jc")} AND jc.section = ? AND jc.status <> ? AND jc.assigned_at IS NOT NULL${lock ? " FOR UPDATE" : ""}`;
const openJobArgs = (arn, t) => [arn, t.id, t.id, t.section, STATUS.CLOSED];

// Upload the signed receipt; this closes the job card.
router.post("/job-cards/:arn/receipt", requireTechnician, receiptLimiter, (req, res, next) => {
  receiptUpload(req, res, async (uploadErr) => {
    const arn = arnFromParam(req.params.arn);
    let file = req.file;
    const discard = () => file && fs.promises.unlink(file.path).catch(() => {});

    if (uploadErr) { await discard(); return fail(res, "upload"); }
    if (!file) return fail(res, "nofile");

    try {
      const { rows: [own] } = await query(OPEN_JOB_SQL(false), openJobArgs(arn, req.technician));
      if (!own) { await discard(); return fail(res, "notfound"); }
      // Is the photo usable, and is it the receipt of this ARN?
      const problem = await checkReceiptPhoto(file.path, { arn });
      if (problem) { await discard(); return fail(res, "photo", problem); }
      file = await compressReceipt(file);

      const closed = await withTransaction(async (tx) => {
        // Lock the job card, and only if it is this technician's open job.
        const { rows } = await tx.query(OPEN_JOB_SQL(true), openJobArgs(arn, req.technician));
        if (!rows[0]) return false;
        await tx.query(
          "UPDATE job_cards SET status = ?, closed_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3) WHERE id = ?",
          [STATUS.CLOSED, rows[0].id],
        );
        await tx.query(
          `INSERT INTO job_card_attachments (job_card_id, original_name, stored_name, mime_type, size_bytes, kind)
           VALUES (?, ?, ?, ?, ?, 'SIGNED_RECEIPT')`,
          [rows[0].id, file.originalname.slice(0, 255), `receipts/${file.filename}`, file.mimetype, file.size],
        );
        return true;
      });
      if (!closed) {
        await discard();
        return fail(res, "notfound");
      }
      setFlash(res, { type: "done", arn });
      res.redirect("/technician");
    } catch (err) {
      await discard();
      next(err);
    }
  });
});

// Upload the signed receipt for a preventive service; this closes it.
router.post("/preventive-services/:ref/receipt", requireTechnician, receiptLimiter, (req, res, next) => {
  receiptUpload(req, res, async (uploadErr) => {
    const ref = arnFromParam(req.params.ref);
    let file = req.file;
    const discard = () => file && fs.promises.unlink(file.path).catch(() => {});

    if (uploadErr) { await discard(); return fail(res, "upload"); }
    if (!file) return fail(res, "nofile");

    try {
      const { rows: [own] } = await query(
        `SELECT id FROM preventive_services ps WHERE ps.ref = ? AND ${OWN_PS_SQL} AND ps.status = ?`,
        [ref, req.technician.id, req.technician.id, PS_STATUS.ASSIGNED],
      );
      if (!own) { await discard(); return fail(res, "notfound"); }
      // Preventive service receipts have no printed reference yet, so only the
      // photo quality is checked here (not the reference number).
      const problem = await checkReceiptPhoto(file.path, { arn: ref, checkArn: false });
      if (problem) { await discard(); return fail(res, "photo", problem); }
      file = await compressReceipt(file);

      const { rowCount } = await query(
        `UPDATE preventive_services
            SET status = ?, closed_at = UTC_TIMESTAMP(3),
                receipt_original_name = ?, receipt_stored_name = ?, receipt_mime_type = ?, receipt_size_bytes = ?
          WHERE ref = ? AND ${OWN_PS_SQL.replaceAll("ps.", "")} AND status = ?`,
        [PS_STATUS.CLOSED, file.originalname.slice(0, 255), `receipts/${file.filename}`, file.mimetype, file.size,
         ref, req.technician.id, req.technician.id, PS_STATUS.ASSIGNED],
      );
      if (!rowCount) {
        await discard();
        return fail(res, "notfound");
      }
      setFlash(res, { type: "done", arn: ref });
      res.redirect("/technician");
    } catch (err) {
      await discard();
      next(err);
    }
  });
});

export default router;
