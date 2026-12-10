import { Router } from "express";
import multer from "multer";
import { limiter } from "../rate-limit.js";
import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { query, cachedQuery, withTransaction, nextArnNumber } from "../db.js";
import { IMAGE_MIME, compressImage, tooLargeMessage } from "../image-pipeline.js";
import { notifySubmitted } from "../mailer.js";
import { techniciansOfJob } from "../assignments.js";
import {
  SECTIONS, AC_ITEM_TYPES, STATUS, REJECTION_REASONS, isAllowedEmail, emailRuleText, sectionLabel, itemTypeLabel, normalizeCrewSerial,
  arnFor, arnFromParam,
} from "../constants.js";

export const UPLOAD_DIR = path.resolve("uploads");

const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) =>
      cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase().slice(0, 10)}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, cb) =>
    ALLOWED_MIME.has(file.mimetype)
      ? cb(null, true)
      : cb(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "Only JPG, PNG, WEBP or PDF files are allowed.")),
});

const router = Router();

// DATE columns arrive as "YYYY-MM-DD"; format them without shifting the day.
const fmtDate = (d) =>
  d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }) : null;

// What the indentor sees to confirm it's the right AC.
function acView(row) {
  const capacity = row.capacity_tr ? `${row.capacity_tr}${/^[\d.]+$/.test(row.capacity_tr) ? " Ton" : ""}` : null;
  return {
    crewSerialNumber: row.crew_serial_number,
    brand: row.brand,
    type: [row.ac_type, capacity].filter(Boolean).join(", ") || null,
    inCharge: row.in_charge,
    school: row.school,
    roomNumber: row.room_number,
    warranty: row.under_warranty
      ? `Yes${row.warranty_end_date ? `, until ${fmtDate(row.warranty_end_date)}` : ""}`
      : row.under_warranty === 0 ? "No" : null,
    amc: row.amc,
    amcWorkOrderNo: row.amc_work_order_no,
    amcStartDate: fmtDate(row.amc_start_date),
    amcEndDate: fmtDate(row.amc_end_date),
  };
}

// "Forgot the CREW Serial Number?": find ACs by the faculty / staff / in-charge
// name. Every word typed must appear in the name, so "durga basak" matches
// "Prof. Durga Basak". Public, so rate-limited and capped at 50 results.
const nameSearchLimiter = limiter("ac-search", {
  windowMs: 60 * 1000,
  limit: 30,
  message: { error: "Too many searches. Please wait a minute and try again." },
});

router.get("/ac-search", nameSearchLimiter, async (req, res, next) => {
  try {
    const name = (typeof req.query.name === "string" ? req.query.name : "").replace(/\s+/g, " ").trim().slice(0, 80);
    const words = name.split(" ").filter((w) => w.replace(/[^\p{L}\p{N}]/gu, "").length > 0).slice(0, 5);
    if (words.join("").length < 3) {
      return res.status(400).json({ error: "Type at least 3 letters of the name." });
    }
    const like = (w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const { rows } = await cachedQuery(
      `SELECT crew_serial_number, in_charge, school, room_number, brand
         FROM ac_units
        WHERE ${words.map(() => "in_charge LIKE ?").join(" AND ")}
        ORDER BY in_charge, room_number, sr_no
        LIMIT 51`,
      words.map(like),
    );
    res.json({
      results: rows.slice(0, 50).map((r) => ({
        crewSerialNumber: r.crew_serial_number,
        inCharge: r.in_charge,
        school: r.school,
        roomNumber: r.room_number,
        brand: r.brand,
      })),
      more: rows.length > 50,
    });
  } catch (err) {
    next(err);
  }
});

// Check status by email: list an indentor's applications (ARN, name, date).
// Public, so rate-limited and limited to official addresses.
const emailSearchLimiter = limiter("email-search", {
  windowMs: 60 * 1000,
  limit: 20,
  message: { error: "Too many searches. Please wait a minute and try again." },
});

router.get("/job-cards-by-email", emailSearchLimiter, async (req, res, next) => {
  try {
    const email = (typeof req.query.email === "string" ? req.query.email : "").trim().toLowerCase().slice(0, 255);
    if (!isAllowedEmail(email)) {
      return res.status(400).json({ error: "Enter the email address used on the application." });
    }
    const { rows } = await cachedQuery(
      `SELECT arn, first_name, last_name, section, created_at
         FROM job_cards WHERE email = ?
        ORDER BY created_at DESC LIMIT 50`,
      [email],
    );
    res.json({
      results: rows.map((r) => ({
        arn: r.arn,
        indentor: `${r.first_name} ${r.last_name}`,
        section: sectionLabel(r.section),
        submittedOn: new Date(r.created_at).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" }),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// Look up an AC by its CREW serial number ("IACS/CREW/AC/00001", "00001" or "1").
// Public look-ups the pages make on their own (AC details while typing the
// CREW Serial Number, the home page statistics): a generous limit, enough for
// any person, that still stops a script.
const lookupLimiter = limiter("lookup", {
  windowMs: 60 * 1000,
  limit: 60,
  message: { error: "Too many requests. Please wait a minute and try again." },
});

router.get("/ac/:crew", lookupLimiter, async (req, res, next) => {
  try {
    const crew = normalizeCrewSerial(req.params.crew);
    const { rows } = await cachedQuery("SELECT * FROM ac_units WHERE crew_serial_number = ?", [crew]);
    if (!rows[0]) {
      return res.status(404).json({ error: "No Air Conditioner found for this CREW Serial Number." });
    }
    const active = await cachedQuery(
      "SELECT arn FROM job_cards WHERE crew_serial_number = ? AND status NOT IN (?, ?) LIMIT 1",
      [rows[0].crew_serial_number, STATUS.CLOSED, STATUS.REJECTED],
    );
    res.json({ ac: acView(rows[0]), activeArn: active.rows[0]?.arn ?? null });
  } catch (err) {
    next(err);
  }
});

// Counts for the home page charts (all time). Served from the memory cache
// until a job card or preventive service is added or removed.
router.get("/stats", lookupLimiter, async (_req, res, next) => {
  try {
    const { rows: bySection } = await cachedQuery("SELECT section, COUNT(*) AS n FROM job_cards GROUP BY section");
    const { rows: [ps] } = await cachedQuery("SELECT COUNT(*) AS n FROM preventive_services");
    const count = new Map(bySection.map((r) => [r.section, Number(r.n)]));
    res.set("Cache-Control", "no-store").json({
      updatedAt: new Date().toISOString(),
      ac: { jobCards: count.get("AC_REFRIGERATION") ?? 0, preventive: Number(ps.n) },
      sections: SECTIONS.map((s) => ({ value: s.value, label: s.label, count: count.get(s.value) ?? 0 })),
    });
  } catch (err) {
    next(err);
  }
});

// Check the status of a job card by ARN. Public, and ARNs run in sequence, so
// one connection may check at most 20 ARNs in 10 minutes and 200 in a day:
// plenty for people (a whole office shares one address), far too few for a
// script reading every job card. Counts are per IP address (see rate-limit.js).
const arnLookupBurst = limiter("arn-10min", {
  windowMs: 10 * 60 * 1000,
  limit: 20,
  message: { error: "Too many status checks from this connection. Please wait 10 minutes and try again." },
});
const arnLookupDaily = limiter("arn-day", {
  windowMs: 24 * 3600 * 1000,
  limit: 200,
  message: { error: "Too many status checks from this connection today. Please try again tomorrow, or contact the Help Desk." },
});

router.get("/job-cards/:arn", arnLookupDaily, arnLookupBurst, async (req, res, next) => {
  try {
    const arn = arnFromParam(req.params.arn);
    const { rows } = await cachedQuery(
      "SELECT jc.* FROM job_cards jc WHERE jc.arn = ?",
      [arn],
    );
    const jc = rows[0];
    if (!jc) {
      return res.status(404).json({ error: "No Job Card Application found for this ARN." });
    }
    const techs = await techniciansOfJob(jc.id);
    const ts = (d) =>
      d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : null;

    // A step counts as done once its timestamp is set.
    const steps = [
      { key: "submitted", title: "Application Submitted", at: ts(jc.created_at) },
      {
        key: "assigned",
        title: "Technician Assigned",
        at: ts(jc.assigned_at),
        // Assigned technicians: names only (the contact is in the email to the indentor).
        details: jc.assigned_at
          ? { technicians: techs.length ? techs.map((t) => ({ name: t.name })) : [{ name: jc.technician_name }] }
          : null,
      },
      {
        key: "material",
        title: "Material Issued by Store In-Charge",
        at: ts(jc.material_issued_at),
        details: jc.material_issued_at ? { materials: jc.materials_issued } : null,
      },
      { key: "closed", title: "Application Closed", at: ts(jc.closed_at) },
    ].map((s) => ({ ...s, done: Boolean(s.at) }));
    // A rejected job card: the steps it reached, then "Application Rejected".
    const rejected = jc.status === STATUS.REJECTED;
    if (rejected) {
      steps.splice(0, steps.length, ...steps.filter((s) => s.done && s.key !== "closed"), {
        key: "rejected",
        title: "Application Rejected",
        at: ts(jc.rejected_at),
        done: true,
        details: { reason: REJECTION_REASONS[jc.rejection_reason] ?? jc.rejection_reason, remarks: jc.rejection_remarks },
      });
    }

    res.json({
      arn: jc.arn,
      indentor: `${jc.first_name} ${jc.last_name}`,
      section: sectionLabel(jc.section),
      crewSerialNumber: jc.section === "AC_REFRIGERATION" ? jc.crew_serial_number : null,
      roomNumber: jc.room_number,
      labInCharge: jc.lab_in_charge,
      description: jc.description,
      status: jc.status,
      rejected,
      steps,
    });
  } catch (err) {
    next(err);
  }
});

function validate(rawBody) {
  // A request with no form fields (or not multipart) has no body: treat it as
  // empty so it gets "required" errors instead of crashing the server.
  const body = rawBody && typeof rawBody === "object" ? rawBody : {};
  const errors = {};
  const s = (k) => (typeof body[k] === "string" ? body[k].trim() : "");
  const data = {
    firstName: s("firstName"),
    lastName: s("lastName"),
    email: s("email").toLowerCase(),
    contactNumber: s("contactNumber"),
    department: s("department"),
    section: s("section"),
    itemType: s("itemType") || null,
    crewSerialNumber: s("crewSerialNumber") ? normalizeCrewSerial(s("crewSerialNumber")) : null,
    detailsCorrect: s("detailsCorrect"),
    description: s("description"),
    roomNumber: s("roomNumber"),
    labInCharge: s("labInCharge"),
  };

  if (!data.firstName) errors.firstName = "First name is required.";
  if (!data.lastName) errors.lastName = "Last name is required.";
  if (!isAllowedEmail(data.email)) errors.email = emailRuleText();
  if (!/^\d{1,4}$/.test(data.contactNumber)) errors.contactNumber = "Enter a valid IACS extension number (up to 4 digits).";
  if (!data.department) errors.department = "This field is required.";
  if (!SECTIONS.some((x) => x.value === data.section)) errors.section = "Please select a section.";
  if (data.description.length < 5) errors.description = "Please describe the issue.";

  if (data.section === "AC_REFRIGERATION") {
    if (!AC_ITEM_TYPES.some((x) => x.value === data.itemType)) errors.itemType = "Please select the item type.";
    if (data.itemType === "AIR_CONDITIONER") {
      if (!data.crewSerialNumber) errors.crewSerialNumber = "CREW Serial Number is required.";
      if (!["yes", "no"].includes(data.detailsCorrect)) errors.detailsCorrect = "Please confirm the details.";
    } else {
      data.crewSerialNumber = null;
    }
  } else {
    data.itemType = null;
    data.crewSerialNumber = null;
  }
  // Room / Lab number and Faculty / Guide / Lab In-Charge are required for every
  // job card except an AC with a CREW number (those details come from the AC database).
  const needsLocation = Boolean(data.section)
    && !(data.section === "AC_REFRIGERATION" && data.itemType === "AIR_CONDITIONER");
  if (needsLocation) {
    if (!data.roomNumber) errors.roomNumber = "Room Number / Lab Number is required.";
    else if (data.roomNumber.length > 64) errors.roomNumber = "Keep this under 64 characters.";
    if (!data.labInCharge) errors.labInCharge = "Faculty / Guide / Lab In-Charge is required.";
    else if (data.labInCharge.length > 255) errors.labInCharge = "Keep this under 255 characters.";
  } else {
    data.roomNumber = "";
    data.labInCharge = "";
  }
  for (const k of ["firstName", "lastName", "department"]) {
    if (data[k].length > 255 && !errors[k]) errors[k] = "Keep this under 255 characters.";
  }
  data.detailsCorrect = data.crewSerialNumber ? data.detailsCorrect === "yes" : null;
  return { data, errors };
}

const removeFiles = (files = []) =>
  Promise.all(files.map((f) => fs.unlink(f.path).catch(() => {})));

// Public form: at most 15 job cards per 15 minutes from one address (only
// successful submissions count).
const submitLimiter = limiter("submit", {
  windowMs: 15 * 60 * 1000,
  limit: 15,
  skipFailedRequests: true,
  message: { error: "Too many job cards submitted from this connection. Please wait 15 minutes and try again." },
});

// The form sends a random key with each new application; the same key again
// (a double click, or a retry after a timeout) gets the first job card's ARN
// instead of creating a second job card.
const SUBMISSION_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function arnForSubmission(key) {
  if (!key) return null;
  const { rows: [jc] } = await query("SELECT arn FROM job_cards WHERE submission_key = ?", [key]);
  return jc?.arn ?? null;
}

// Submit a new job card application.
router.post("/job-cards", submitLimiter, (req, res, next) => {
  upload.array("attachments", 5)(req, res, async (uploadErr) => {
    if (uploadErr) {
      await removeFiles(req.files);
      const msg =
        uploadErr.code === "LIMIT_FILE_SIZE" ? "Each file must be 10 MB or smaller."
        : uploadErr.code === "LIMIT_FILE_COUNT" ? "You can attach up to 5 files."
        : uploadErr.field || uploadErr.message;
      return res.status(400).json({ error: msg, errors: { attachments: msg } });
    }

    const { data, errors } = validate(req.body);
    if (Object.keys(errors).length) {
      await removeFiles(req.files);
      return res.status(400).json({ error: "Please correct the highlighted fields.", errors });
    }
    const submissionKey = typeof req.body?.submissionKey === "string" && SUBMISSION_KEY_RE.test(req.body.submissionKey)
      ? req.body.submissionKey.toLowerCase() : null;
    try {
      const already = await arnForSubmission(submissionKey);
      if (already) {
        await removeFiles(req.files);
        return res.status(200).json({ arn: already, repeated: true });
      }
    } catch (err) {
      await removeFiles(req.files);
      return next(err);
    }

    // Photos are shrunk and re-saved as JPEG (PDFs are kept as they are).
    try {
      for (const [i, f] of (req.files ?? []).entries()) {
        if (IMAGE_MIME.has(f.mimetype)) req.files[i] = await compressImage(f);
      }
    } catch (err) {
      await removeFiles(req.files);
      const msg = tooLargeMessage(err) ?? "One of the photos could not be read. Please attach it again (JPG, PNG or WEBP).";
      return res.status(400).json({ error: msg, errors: { attachments: msg } });
    }

    try {
      const arn = await withTransaction(async (tx) => {
        if (data.crewSerialNumber) {
          // Lock the AC row so two people can't open a job card for it at once.
          const ac = await tx.query("SELECT 1 FROM ac_units WHERE crew_serial_number = ? FOR UPDATE", [data.crewSerialNumber]);
          if (!ac.rowCount) {
            throw Object.assign(new Error("Invalid CREW Serial Number."), { status: 400, field: "crewSerialNumber" });
          }
          const active = await tx.query(
            "SELECT arn FROM job_cards WHERE crew_serial_number = ? AND status NOT IN (?, ?) LIMIT 1",
            [data.crewSerialNumber, STATUS.CLOSED, STATUS.REJECTED],
          );
          if (active.rowCount) {
            throw Object.assign(
              new Error(`A Job Card (${active.rows[0].arn}) for this Air Conditioner is already active and not yet completed.`),
              { status: 409, field: "crewSerialNumber" },
            );
          }
        }

        // WS/<section>/<7 digits>; each section has its own never-resetting counter.
        const code = SECTIONS.find((x) => x.value === data.section).arnCode;
        const newArn = arnFor(data.section, await nextArnNumber(tx, 0, code));

        const inserted = await tx.query(
          `INSERT INTO job_cards
            (arn, first_name, last_name, email, contact_number, department, section,
             item_type, crew_serial_number, details_correct, room_number, lab_in_charge, description, submission_key)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [newArn, data.firstName, data.lastName, data.email, data.contactNumber, data.department,
           data.section, data.itemType, data.crewSerialNumber, data.detailsCorrect,
           data.roomNumber || null, data.labInCharge || null, data.description, submissionKey],
        );

        for (const f of req.files ?? []) {
          await tx.query(
            `INSERT INTO job_card_attachments (job_card_id, original_name, stored_name, mime_type, size_bytes)
             VALUES (?,?,?,?,?)`,
            [inserted.insertId, f.originalname.slice(0, 255), f.filename, f.mimetype, f.size],
          );
        }
        return newArn;
      });
      // Confirmation email to the indentor (in the background; never blocks the reply).
      notifySubmitted({ ...data, arn });
      res.status(201).json({ arn });
    } catch (err) {
      await removeFiles(req.files);
      // The same form sent twice at the same moment: the other request saved it.
      if (err.code === "ER_DUP_ENTRY" && submissionKey && String(err.message).includes("job_cards_submission_uq")) {
        const arn = await arnForSubmission(submissionKey).catch(() => null);
        if (arn) return res.status(200).json({ arn, repeated: true });
      }
      if (err.status) {
        return res.status(err.status).json({ error: err.message, errors: err.field ? { [err.field]: err.message } : undefined });
      }
      next(err);
    }
  });
});

export default router;
