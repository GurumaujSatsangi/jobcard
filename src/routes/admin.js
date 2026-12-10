// Admin panel: sign-in, dashboard page and the JSON API behind its three cards
// (job cards, AC database, preventive services), plus protected file viewing.
import { sendPdf } from "../send-pdf.js";
import express, { Router } from "express";
import { limiter, emailKey } from "../rate-limit.js";
import path from "node:path";
import fs from "node:fs";
import { query, cachedQuery, withTransaction, nextArnNumber, nextPreventiveRef, PREVENTIVE_COLUMNS } from "../db.js";
import {
  SECTIONS, STATUS, PS_STATUS, STORE_UNITS, REJECTION_REASONS, PREVENTIVE_TYPES, sectionLabel, itemTypeLabel, normalizeCrewSerial, arnFromParam, arnPath,
} from "../constants.js";
import { AC_FIELDS, validateAc } from "../ac-fields.js";
import { analyseCsv, templateCsv } from "../ac-import.js";
import { keytagPdf, keytagSheetPdf } from "../keytag.js";
import { jobCardPdf } from "../jobcard-pdf.js";
import { preventivePdf } from "../preventive-pdf.js";
import { serviceHistoryPdf } from "../service-history-pdf.js";
import { verifyAdmin, startSession, endSession, getAdmin, requireAdmin, adminAuth } from "../auth/admin-auth.js";
import { technicianAuth } from "../auth/technician-auth.js";
import { storeAuth } from "../auth/store-auth.js";
import { loginActivityRouter } from "./login-activity.js";
import { sameOriginOnly } from "../auth/session-auth.js";
import { inventoryRouter } from "./store.js";
import { UPLOAD_DIR } from "./api.js";
import { listMemos, createMemo, resetMemoYear } from "../memos.js";
import { sendVacationLink } from "../mailer.js";
import { techniciansFor, assignTechnicians, rejectJobCard } from "../job-actions.js";
import { newToken, vacationLink, vacationState, dayString, fmtDayLong, todayIst } from "../vacation.js";
import { techNamesSql, techniciansOfJob, techContact } from "../assignments.js";
import { logActivity, changesBetween, memoLog, assignLog, rejectLog, ACTIONS, ROLE_LABELS } from "../activity-log.js";
import { describeDevice } from "../login-history.js";
import crypto from "node:crypto";
import { passcodeLookup, hashPasscode } from "../auth/technician-auth.js";
import {
  normalizeMobile, findTelegramUser, sendTechnicianAlert, jobAssignedText, jobRemovedText, serviceAssignedText,
  passcodeText, botUsernameForLinks,
} from "../telegram.js";

export const EXPORT_DIR = path.resolve("exports");
fs.mkdirSync(EXPORT_DIR, { recursive: true });

const router = Router();
const PAGE_SIZE = 20;

router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
router.use(sameOriginOnly);

// ---------- helpers ----------

const IST = { timeZone: "Asia/Kolkata" };
const fmt = (d) => (d ? new Date(d).toLocaleString("en-IN", { ...IST, dateStyle: "medium", timeStyle: "short" }) : null);
const fmtDay = (d) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", dateStyle: "medium" }) : null);
const likeArg = (s) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const pageOf = (req) => Math.max(1, Math.min(10000, Number.parseInt(req.query.page, 10) || 1));
const text = (v, max = 100) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const paged = (items, total, page) => ({ items, total, page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) });

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

// ---------- sign in / out ----------

const title = "Admin Login";
// Wrong passwords: at most 10 in 15 minutes from one connection, and 10 in 15
// minutes for one account from anywhere (so a guesser with many addresses is
// stopped too). Only failed attempts count. The counts are shared by every
// portal process and survive restarts (see rate-limit.js).
const lockedOut = (message) => (req, res) => {
  adminAuth.record(req, "LOCKED", null, { identifier: text(req.body?.email, 255) });
  res.status(429).render("admin/login", { title, error: message, email: "" });
};
const loginLimiter = limiter("admin-login-ip", {
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  handler: lockedOut("Too many wrong attempts. Please wait 15 minutes and try again."),
});
const accountLimiter = limiter("admin-login-account", {
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: emailKey,
  handler: lockedOut("Too many wrong passwords for this account. Sign-in to it is paused for 15 minutes."),
});

router.get("/login", asyncRoute(async (req, res) => {
  if (await getAdmin(req, res)) return res.redirect("/admin");
  res.render("admin/login", { title, error: adminAuth.endedNotice(req, res), email: "" });
}));

router.post("/login", loginLimiter, accountLimiter, asyncRoute(async (req, res) => {
  const email = text(req.body.email, 255);
  const admin = await verifyAdmin(email, String(req.body.password ?? ""));
  if (!admin) {
    // Link the attempt to the account when the email exists, so its owner sees it.
    const { rows: [known] } = await query("SELECT id, name FROM admin_accounts WHERE email = ?", [email.toLowerCase()]);
    await adminAuth.record(req, "FAILED", known ?? null, { identifier: email });
    return res.status(401).render("admin/login", { title, error: "Wrong email or password.", email });
  }
  await startSession(res, admin, req);
  res.redirect("/admin");
}));

router.post("/logout", asyncRoute(async (req, res) => {
  await endSession(req, res);
  res.redirect("/admin/login");
}));

// Everything below needs a signed-in admin.
router.use(requireAdmin);
router.use("/api/login-activity", loginActivityRouter(adminAuth, { all: { admin: adminAuth, technician: technicianAuth, store: storeAuth } }));

router.get("/", asyncRoute(async (req, res) => {
  res.render("admin/dashboard", {
    telegramBot: await botUsernameForLinks(),
    title: "Admin",
    hideNotice: true,
    acFields: AC_FIELDS,
    preventiveTypes: PREVENTIVE_TYPES,
    STORE_UNITS,
  });
}));

// ---------- technicians ----------

const STAFF_TYPES = { IACS: "IACS Staff", AMC: "AMC Staff", AGENCY: "Agency Staff" };
const ORG_LABEL = { AMC: "AMC", AGENCY: "Agency" };

const techJson = (t, parents = new Map()) => ({
  id: t.id,
  name: t.name,
  section: t.section,
  staffType: t.staff_type,
  staffLabel: STAFF_TYPES[t.staff_type] ?? t.staff_type,
  orgName: t.amc_name,
  role: t.role === "CHILD" ? "CHILD" : "PARENT",
  parentId: t.parent_id,
  parentName: t.parent_id ? parents.get(t.parent_id) ?? null : null,
  mobile: t.mobile,
  extension: t.phone || null,
  contactShown: t.contact_display === "EXTENSION" ? "EXTENSION" : "MOBILE",
  telegramLinked: Boolean(t.telegram_user_id),
  hasPasscode: Boolean(t.passcode_hash),
  active: Boolean(t.active),
  createdAt: fmt(t.created_at),
});

async function uniquePasscode() {
  for (let i = 0; i < 50; i++) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    const { rowCount } = await query("SELECT 1 FROM technician_accounts WHERE passcode_lookup = ?", [passcodeLookup(code)]);
    if (!rowCount) return code;
  }
  throw new Error("Could not generate a unique passcode.");
}

// Validate the technician form. Section comes from the URL/body on create only.
function readTechnician(body) {
  const b = body ?? {};
  const data = {
    name: text(b.name, 256),
    staffType: Object.hasOwn(STAFF_TYPES, b.staffType) ? b.staffType : "",
    orgName: text(b.orgName ?? b.amcName, 121),
    role: b.role === "CHILD" ? "CHILD" : b.role === "PARENT" ? "PARENT" : "",
    parentId: Number(b.parentId) || null,
    mobile: normalizeMobile(b.mobile),
    extension: text(b.extension, 17),
    contactShown: b.contactShown === "EXTENSION" ? "EXTENSION" : b.contactShown === "MOBILE" ? "MOBILE" : "",
  };
  const errors = {};
  if (!data.name) errors.name = "Name of the technician is required.";
  else if (data.name.length > 255) errors.name = "Keep the name under 255 characters.";
  if (!data.staffType) errors.staffType = "Choose IACS Staff, AMC Staff or Agency Staff.";
  const org = ORG_LABEL[data.staffType];
  if (org && !data.orgName) errors.orgName = `Enter the name of the ${org}.`;
  else if (data.orgName.length > 120) errors.orgName = `Keep the ${org ?? "AMC"} name under 120 characters.`;
  if (!data.role) errors.role = "Choose Parent or Child technician.";
  if (data.role === "CHILD" && !data.parentId) errors.parentId = "Choose the parent technician.";
  if (!text(b.mobile, 20)) errors.mobile = "Mobile number is required.";
  else if (!data.mobile) errors.mobile = "Enter a valid 10-digit mobile number.";
  if (data.extension && !/^\d{1,4}$/.test(data.extension)) errors.extension = "Enter a valid IACS extension number (up to 4 digits).";
  if (!data.contactShown) errors.contactShown = "Choose which contact is shown in the email to the indentor.";
  else if (data.contactShown === "EXTENSION" && !data.extension && !errors.extension) errors.extension = "Enter the extension number, or show the mobile number instead.";
  if (!org) data.orgName = "";
  if (data.role !== "CHILD") data.parentId = null;
  if (Object.keys(errors).length) throw Object.assign(httpError(400, Object.values(errors)[0]), { errors });
  return data;
}

// A child's parent: an active parent technician of the same section.
async function checkParent(parentId, section, selfId = 0) {
  const { rows: [p] } = await query(
    "SELECT id, role, section, active FROM technician_accounts WHERE id = ?", [parentId],
  );
  if (!p || !p.active || p.role === "CHILD" || p.section !== section || p.id === selfId) {
    throw Object.assign(httpError(400, "Choose an active parent technician of this section."),
      { errors: { parentId: "Choose an active parent technician of this section." } });
  }
}

async function activeChildren(id) {
  const { rows } = await query("SELECT name FROM technician_accounts WHERE parent_id = ? AND active = 1 ORDER BY name", [id]);
  return rows.map((r) => r.name);
}

async function ensureMobileFree(mobile, exceptId = 0) {
  const { rows: [other] } = await query(
    "SELECT id, name, section FROM technician_accounts WHERE mobile = ? AND id <> ?",
    [mobile, exceptId],
  );
  if (other) {
    throw Object.assign(httpError(409, `Mobile number ${mobile} already belongs to ${other.name} (${sectionLabel(other.section)}).`),
      { errors: { mobile: "This mobile number is already used by another technician." } });
  }
}

// The unique key catches two saves of the same number at the same moment.
function mobileClash(err, mobile) {
  if (err.code === "ER_DUP_ENTRY" && String(err.message).includes("technician_mobile_uq")) {
    return Object.assign(httpError(409, `Mobile number ${mobile} already belongs to another technician.`),
      { errors: { mobile: "This mobile number is already used by another technician." } });
  }
  return err;
}

// A parent account is only created/updated once the technician has shared
// their mobile number with the Telegram bot, so job alerts can reach them.
async function requireTelegram(mobile) {
  const check = await findTelegramUser(mobile);
  if (!check.ok) {
    throw Object.assign(httpError(409, check.message), { extra: { telegram: check.reason, retryAfter: 120 } });
  }
  return check.telegramUserId;
}

// A child doesn't need Telegram; if its number happens to be linked, keep it.
async function optionalTelegram(mobile) {
  const check = await findTelegramUser(mobile).catch(() => ({ ok: false }));
  return check.ok ? check.telegramUserId : null;
}

// The five sections with how many technicians each has.
router.get("/api/sections", asyncRoute(async (_req, res) => {
  const { rows } = await cachedQuery(
    `SELECT section, SUM(active = 1) AS active, SUM(active = 1 AND role = 'CHILD') AS children
       FROM technician_accounts GROUP BY section`,
  );
  const by = new Map(rows.map((r) => [r.section, r]));
  res.json(SECTIONS.map((s) => ({
    value: s.value, label: s.label, icon: s.icon, extension: s.extension,
    technicians: Number(by.get(s.value)?.active ?? 0), childTechnicians: Number(by.get(s.value)?.children ?? 0),
  })));
}));

router.get("/api/sections/:section/technicians", asyncRoute(async (req, res) => {
  if (!SECTIONS.some((s) => s.value === req.params.section)) throw httpError(404, "Unknown section.");
  const { rows } = await cachedQuery(
    "SELECT * FROM technician_accounts WHERE section = ? ORDER BY active DESC, name",
    [req.params.section],
  );
  const names = new Map(rows.map((r) => [r.id, r.name]));
  // Parents first, each followed by its children.
  const json = rows.map((r) => techJson(r, names));
  const ids = new Set(json.map((t) => t.id));
  const isTop = (t) => t.role !== "CHILD" || !ids.has(t.parentId);
  res.json(json.filter(isTop).flatMap((p) => [p, ...json.filter((c) => !isTop(c) && c.parentId === p.id)]));
}));

router.post("/api/technicians", asyncRoute(async (req, res) => {
  const section = text(req.body?.section, 32);
  if (!SECTIONS.some((s) => s.value === section)) throw httpError(400, "Unknown section.");
  const t = readTechnician(req.body);
  if (t.role === "CHILD") await checkParent(t.parentId, section);
  await ensureMobileFree(t.mobile);
  // Parents: Telegram required and a passcode is made. Children: neither.
  const parent = t.role === "PARENT";
  const telegramUserId = parent ? await requireTelegram(t.mobile) : await optionalTelegram(t.mobile);
  const code = parent ? await uniquePasscode() : null;
  const codeHash = code ? await hashPasscode(code) : null;
  const insertId = await withTransaction(async (tx) => {
    const { insertId: id } = await tx.query(
      `INSERT INTO technician_accounts
         (name, staff_type, amc_name, mobile, telegram_user_id, phone, contact_display, section, role, parent_id, passcode_lookup, passcode_hash)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [t.name, t.staffType, t.orgName || null, t.mobile, telegramUserId, t.extension, t.contactShown, section, t.role, t.parentId,
        code ? passcodeLookup(code) : null, codeHash],
    );
    await logActivity(tx, req, {
      action: "TECH_ADD", target: t.name,
      summary: `Added ${t.role === "CHILD" ? "child technician" : "technician"} ${t.name} (${sectionLabel(section)}, ${t.staffType}${t.orgName ? `, ${t.orgName}` : ""}), mobile ${t.mobile}.`,
      details: { technicianId: id, section, role: t.role, parentId: t.parentId, staffType: t.staffType, organisation: t.orgName || null, mobile: t.mobile, extension: t.extension || null },
    });
    return id;
  }).catch((err) => { throw mobileClash(err, t.mobile); });
  const row = await findTechnician(insertId);
  // The passcode is also sent to the technician on Telegram.
  const passcodeSent = code ? await sendTechnicianAlert(telegramUserId, passcodeText(t.name, code)) : null;
  res.status(201).json({ technician: techJson(row), passcode: code, passcodeSent });
}));

async function findTechnician(id) {
  const { rows: [t] } = await query("SELECT * FROM technician_accounts WHERE id = ?", [Number(id) || 0]);
  if (!t) throw httpError(404, "That technician doesn't exist.");
  return t;
}

router.put("/api/technicians/:id", asyncRoute(async (req, res) => {
  const current = await findTechnician(req.params.id);
  const t = readTechnician(req.body);
  if (t.role === "CHILD") {
    await checkParent(t.parentId, current.section, current.id);
    const kids = await activeChildren(current.id);
    if (kids.length) {
      throw Object.assign(httpError(409, `${current.name} is the parent of ${kids.join(", ")}. Move or remove those child technicians first.`),
        { errors: { role: "This technician has child technicians." } });
    }
  }
  await ensureMobileFree(t.mobile, current.id);
  const parent = t.role === "PARENT";
  // A child that was given a passcode (it can sign in) keeps it, and like a
  // parent needs Telegram. Parent -> child: the passcode is removed.
  const toChild = !parent && current.role !== "CHILD";
  const signsIn = parent || (!toChild && Boolean(current.passcode_hash));
  // Accounts that sign in: check Telegram again when the number changes (or was never checked).
  const telegramUserId = !signsIn ? (t.mobile === current.mobile && current.telegram_user_id) || await optionalTelegram(t.mobile)
    : t.mobile !== current.mobile || !current.telegram_user_id ? await requireTelegram(t.mobile)
    : current.telegram_user_id;
  // Child -> parent: give a passcode (unless it already has one). Parent -> child: remove it and sign out.
  const code = parent && !current.passcode_hash ? await uniquePasscode() : null;
  const passcodeSql = code ? ", passcode_lookup = ?, passcode_hash = ?" : toChild ? ", passcode_lookup = NULL, passcode_hash = NULL" : "";
  const codeHash = code ? await hashPasscode(code) : null;
  await withTransaction(async (tx) => {
    await tx.query(
      `UPDATE technician_accounts
          SET name = ?, staff_type = ?, amc_name = ?, mobile = ?, telegram_user_id = ?, phone = ?, contact_display = ?, role = ?, parent_id = ? ${passcodeSql}
        WHERE id = ?`,
      [t.name, t.staffType, t.orgName || null, t.mobile, telegramUserId, t.extension, t.contactShown, t.role, t.parentId,
        ...(code ? [passcodeLookup(code), codeHash] : []), current.id],
    );
    const after = { name: t.name, staff_type: t.staffType, amc_name: t.orgName || null, mobile: t.mobile, phone: t.extension, contact_display: t.contactShown, role: t.role, parent_id: t.parentId };
    const { changes, text: changed } = changesBetween(current, after, TECH_LABELS);
    const extra = code ? " A passcode was given." : toChild ? " Its passcode was removed." : "";
    await logActivity(tx, req, {
      action: "TECH_EDIT", target: t.name,
      summary: `Edited technician ${current.name}: ${changed || "no changes"}.${extra}`,
      details: { technicianId: current.id, changes },
    });
  }).catch((err) => { throw mobileClash(err, t.mobile); });
  if (toChild) await revokeAllTechnician(current.id);
  const passcodeSent = code ? await sendTechnicianAlert(telegramUserId, passcodeText(t.name, code)) : null;
  res.json({ technician: techJson(await findTechnician(current.id)), passcode: code, passcodeSent });
}));

router.post("/api/technicians/:id/reset-passcode", asyncRoute(async (req, res) => {
  const t = await findTechnician(req.params.id);
  if (!t.active) throw httpError(409, `${t.name} is inactive. Reactivate the account first.`);
  // A child can be given a passcode later (it stays a child): like a parent it
  // must first share its mobile number with the Telegram bot.
  const telegramUserId = t.role === "CHILD" ? await requireTelegram(t.mobile) : t.telegram_user_id;
  const first = !t.passcode_hash;
  const code = await uniquePasscode();
  const codeHash = await hashPasscode(code);
  await withTransaction(async (tx) => {
    await tx.query("UPDATE technician_accounts SET passcode_lookup = ?, passcode_hash = ?, telegram_user_id = ? WHERE id = ?",
      [passcodeLookup(code), codeHash, telegramUserId, t.id]);
    await logActivity(tx, req, {
      action: "TECH_PASSCODE", target: t.name,
      summary: `${first ? "Gave" : "Reset"} the passcode of ${t.name}; it was sent on Telegram and the technician was signed out.`,
      details: { technicianId: t.id },
    });
  });
  await revokeAllTechnician(t.id);
  const passcodeSent = await sendTechnicianAlert(telegramUserId, passcodeText(t.name, code, { reset: !first }));
  res.json({ passcode: code, passcodeSent });
}));

router.post("/api/technicians/:id/reactivate", asyncRoute(async (req, res) => {
  const t = await findTechnician(req.params.id);
  if (t.role === "CHILD" && t.parent_id) {
    const p = await findTechnician(t.parent_id);
    if (!p.active) throw httpError(409, `Reactivate the parent technician (${p.name}) first.`);
  }
  await withTransaction(async (tx) => {
    await tx.query("UPDATE technician_accounts SET active = 1 WHERE id = ?", [t.id]);
    await logActivity(tx, req, { action: "TECH_REACTIVATE", target: t.name, summary: `Reactivated technician ${t.name}.`, details: { technicianId: t.id } });
  });
  res.json({ technician: techJson(await findTechnician(t.id)) });
}));

// Delete: removed for good if they never had work; otherwise deactivated so
// old job cards keep their technician.
router.delete("/api/technicians/:id", asyncRoute(async (req, res) => {
  const t = await findTechnician(req.params.id);
  const kids = await activeChildren(t.id);
  if (kids.length) throw httpError(409, `${t.name} is the parent of ${kids.join(", ")}. Move or remove those child technicians first.`);
  // Checked and changed in one transaction with the account row locked, so a
  // job assigned at the same moment can't slip in between.
  const deleted = await withTransaction(async (tx) => {
    const { rows: [locked] } = await tx.query("SELECT id FROM technician_accounts WHERE id = ? FOR UPDATE", [t.id]);
    if (!locked) throw httpError(404, "That technician doesn't exist.");
    const { rows: [use] } = await tx.query(
      `SELECT (SELECT COUNT(*) FROM job_card_technicians WHERE technician_id = ?) + (SELECT COUNT(*) FROM job_cards WHERE technician_id = ?) AS jobs,
              (SELECT COUNT(*) FROM preventive_services WHERE technician_id = ?) AS services,
              (SELECT COUNT(*) FROM preventive_services_archive WHERE technician_id = ?) AS archived,
              (SELECT COUNT(*) FROM technician_accounts WHERE parent_id = ?) AS children`,
      [t.id, t.id, t.id, t.id, t.id],
    );
    if (Number(use.jobs) || Number(use.services) || Number(use.archived) || Number(use.children)) {
      await tx.query("UPDATE technician_accounts SET active = 0 WHERE id = ?", [t.id]);
      await logActivity(tx, req, {
        action: "TECH_DEACTIVATE", target: t.name,
        summary: `Deactivated technician ${t.name} (${sectionLabel(t.section)}); kept because of their job history.`,
        details: { technicianId: t.id, jobs: Number(use.jobs), services: Number(use.services) + Number(use.archived) },
      });
      return false;
    }
    await tx.query("DELETE FROM technician_sessions WHERE technician_id = ?", [t.id]);
    await tx.query("DELETE FROM technician_accounts WHERE id = ?", [t.id]);
    await logActivity(tx, req, {
      action: "TECH_DELETE", target: t.name,
      summary: `Deleted technician ${t.name} (${sectionLabel(t.section)}, mobile ${t.mobile ?? "none"}).`,
      details: { technicianId: t.id, section: t.section, role: t.role, mobile: t.mobile, staffType: t.staff_type },
    });
    return true;
  }).catch((err) => {
    if (err.code === "ER_ROW_IS_REFERENCED_2") throw httpError(409, `${t.name} was just given work, so the account can't be deleted. Try again to deactivate it.`);
    throw err;
  });
  await revokeAllTechnician(t.id);
  if (!deleted) {
    return res.json({ deleted: false, deactivated: true,
      message: `${t.name} has job history (or had child technicians), so the account was deactivated instead of deleted.${t.role === "CHILD" ? "" : " They can no longer sign in."}` });
  }
  res.json({ deleted: true, message: `${t.name} was deleted.` });
}));

const TECH_LABELS = {
  name: "Name", staff_type: "Staff type", amc_name: "AMC / agency", mobile: "Mobile", phone: "Extension",
  contact_display: "Contact shown", role: "Role", parent_id: "Parent technician (id)",
};

const revokeAllTechnician = (id) =>
  query("UPDATE technician_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE technician_id = ? AND revoked_at IS NULL", [id]);

// ---------- memo record book (shared with the store) ----------

router.get("/api/memos", asyncRoute(async (_req, res) => res.json(await listMemos())));

router.post("/api/memos", asyncRoute(async (req, res) => {
  res.status(201).json(await createMemo(req.body, { addedBy: `${req.admin.name.slice(0, 247)} (Admin)`, log: memoLog(req) }));
}));

// Admin only: start the next memo year (e.g. 2026-27 -> 2027-28); numbers restart at 0001.
router.post("/api/memos/reset", asyncRoute(async (req, res) => {
  const fromYear = typeof req.body?.fromYear === "string" ? req.body.fromYear : undefined;
  res.json(await resetMemoYear(fromYear, {
    log: (tx, y) => logActivity(tx, req, {
      action: "MEMO_YEAR", target: y.to, summary: `Started the memo year ${y.to} (was ${y.from}); memo numbers restart at 0001.`, details: y,
    }),
  }));
}));

// ---------- inventory (same as the store's, plus "edit quantity") ----------

// Admin only: set an item's stock to a corrected figure. The change is kept in
// inventory_adjustments.
router.put("/api/inventory/items/:id/quantity", asyncRoute(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const qty = text(req.body?.quantity, 20);
  const reason = text(req.body?.reason, 500);
  const out = await withTransaction(async (tx) => {
    const { rows: [item] } = await tx.query("SELECT * FROM inventory_items WHERE id = ? FOR UPDATE", [id]);
    if (!item) throw httpError(404, "That item doesn't exist.");
    const ok = (item.decimal_allowed ? /^\d{1,11}(\.\d{1,3})?$/ : /^\d{1,11}$/).test(qty);
    if (!ok) {
      throw Object.assign(httpError(400, item.decimal_allowed
        ? "Enter the quantity as a number of 0 or more (up to 3 decimal places)."
        : `Enter the quantity as a whole number of 0 or more (${item.unit}).`), { errors: { quantity: "Check the quantity." } });
    }
    const newQty = Number(qty).toFixed(3);
    await tx.query("UPDATE inventory_items SET quantity = ?, updated_at = UTC_TIMESTAMP(3) WHERE id = ?", [newQty, item.id]);
    await tx.query(
      "INSERT INTO inventory_adjustments (item_id, old_quantity, new_quantity, reason, admin_id, admin_name) VALUES (?,?,?,?,?,?)",
      [item.id, item.quantity, newQty, reason || null, req.admin.id, req.admin.name],
    );
    await logActivity(tx, req, {
      action: "ITEM_QTY", target: item.item_code,
      summary: `Corrected the stock of ${item.item_code} ${item.item_name} from ${Number(item.quantity)} to ${Number(newQty)} ${item.unit}${reason ? ` (reason: ${reason})` : ""}.`,
      details: { itemId: item.id, from: Number(item.quantity), to: Number(newQty), unit: item.unit, reason: reason || null },
    });
    return { code: item.item_code, unit: item.unit, from: String(Number(item.quantity)), to: String(Number(newQty)) };
  });
  res.json({ ...out, message: `${out.code}: quantity changed from ${out.from} to ${out.to} ${out.unit}.` });
}));

// Register items, add purchase records, keytags, issue records: the store's own routes.
router.use("/api/inventory", (req, _res, next) => {
  req.store = { id: null, name: `${req.admin.name.slice(0, 247)} (Admin)` };
  next();
}, inventoryRouter);

// ---------- vacation mode (admin profile) ----------

const vacationJson = (v, req) => ({
  id: v.id,
  email: v.email,
  startDate: dayString(v.start_date),
  endDate: dayString(v.end_date),
  startLabel: fmtDayLong(dayString(v.start_date)),
  endLabel: fmtDayLong(dayString(v.end_date)),
  state: vacationState(v),
  link: vacationLink(v.token, req),
  emailStatus: v.email_status,
  createdBy: v.created_by,
  createdAt: fmt(v.created_at),
  revokedAt: fmt(v.revoked_at),
});

router.get("/api/vacations", asyncRoute(async (req, res) => {
  const { rows } = await query("SELECT * FROM vacations ORDER BY created_at DESC, id DESC LIMIT 500");
  res.json(rows.map((v) => vacationJson(v, req)));
}));

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d) => DAY_RE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

// Turn on vacation mode: a new link for this email and these dates, emailed
// to them (copy to the portal mailbox).
router.post("/api/vacations", asyncRoute(async (req, res) => {
  const email = text(req.body?.email, 256).toLowerCase();
  const startDate = text(req.body?.startDate, 10);
  const endDate = text(req.body?.endDate, 10);
  const errors = {};
  if (!email) errors.email = "Enter the email address the link is sent to.";
  else if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errors.email = "Enter a valid email address.";
  if (!validDay(startDate)) errors.startDate = "Choose the start date.";
  if (!validDay(endDate)) errors.endDate = "Choose the end date.";
  else if (validDay(startDate) && endDate < startDate) errors.endDate = "The end date can't be before the start date.";
  else if (endDate < todayIst()) errors.endDate = "The end date has already passed.";
  if (!errors.endDate && validDay(startDate) && (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000 > 366) {
    errors.endDate = "Keep the vacation to one year or less.";
  }
  if (Object.keys(errors).length) throw Object.assign(httpError(400, Object.values(errors)[0]), { errors });

  const token = newToken();
  const insertId = await withTransaction(async (tx) => {
    const { insertId: id } = await tx.query(
      "INSERT INTO vacations (token, email, start_date, end_date, admin_id, created_by) VALUES (?,?,?,?,?,?)",
      [token, email, startDate, endDate, req.admin.id, req.admin.name],
    );
    await logActivity(tx, req, {
      action: "VAC_ON", target: email,
      summary: `Turned on vacation mode: link for ${email} from ${fmtDayLong(startDate)} to ${fmtDayLong(endDate)}.`,
      details: { vacationId: id, email, startDate, endDate },
    });
    return id;
  });
  const emailStatus = await sendVacationLink({
    email, startDate: fmtDayLong(startDate), endDate: fmtDayLong(endDate), link: vacationLink(token, req),
  });
  await query("UPDATE vacations SET email_status = ? WHERE id = ?", [emailStatus, insertId]);
  const { rows: [v] } = await query("SELECT * FROM vacations WHERE id = ?", [insertId]);
  res.status(201).json(vacationJson(v, req));
}));

async function findVacationById(id) {
  const { rows: [v] } = await query("SELECT * FROM vacations WHERE id = ?", [Number(id) || 0]);
  if (!v) throw httpError(404, "That vacation doesn't exist.");
  return v;
}

// Email the link again.
router.post("/api/vacations/:id/resend", asyncRoute(async (req, res) => {
  const v = await findVacationById(req.params.id);
  const state = vacationState(v);
  if (state === "REVOKED" || state === "EXPIRED") throw httpError(409, `This link is ${state.toLowerCase()}; it can't be sent again.`);
  const emailStatus = await sendVacationLink({
    email: v.email, startDate: fmtDayLong(dayString(v.start_date)), endDate: fmtDayLong(dayString(v.end_date)), link: vacationLink(v.token, req),
  });
  await withTransaction(async (tx) => {
    await tx.query("UPDATE vacations SET email_status = ? WHERE id = ?", [emailStatus, v.id]);
    await logActivity(tx, req, {
      action: "VAC_RESEND", target: v.email, summary: `Emailed the vacation link to ${v.email} again.`, details: { vacationId: v.id, emailStatus },
    });
  });
  res.json(vacationJson({ ...v, email_status: emailStatus }, req));
}));

// Turn a link off before its end date (signs out anyone using it).
router.post("/api/vacations/:id/revoke", asyncRoute(async (req, res) => {
  const v = await findVacationById(req.params.id);
  if (!v.revoked_at) {
    await withTransaction(async (tx) => {
      const { rowCount } = await tx.query("UPDATE vacations SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ? AND revoked_at IS NULL", [v.id]);
      if (!rowCount) return;
      await tx.query("DELETE FROM vacation_sessions WHERE vacation_id = ?", [v.id]);
      await logActivity(tx, req, {
        action: "VAC_OFF", target: v.email, summary: `Turned off the vacation link for ${v.email} (${fmtDayLong(dayString(v.start_date))} to ${fmtDayLong(dayString(v.end_date))}).`,
        details: { vacationId: v.id },
      });
    });
  }
  res.json(vacationJson(await findVacationById(v.id), req));
}));

// ---------- job cards ----------

router.get("/api/job-cards", asyncRoute(async (req, res) => {
  const where = [];
  const args = [];
  const section = text(req.query.section, 32);
  if (SECTIONS.some((s) => s.value === section)) { where.push("jc.section = ?"); args.push(section); }

  const status = text(req.query.status, 16);
  if (status === "open") { where.push("jc.status NOT IN (?, ?)"); args.push(STATUS.CLOSED, STATUS.REJECTED); }
  else if (status === "unassigned") { where.push("jc.technician_id IS NULL AND jc.status NOT IN (?, ?)"); args.push(STATUS.CLOSED, STATUS.REJECTED); }
  else if (status === "closed") { where.push("jc.status = ?"); args.push(STATUS.CLOSED); }
  else if (status === "rejected") { where.push("jc.status = ?"); args.push(STATUS.REJECTED); }

  const q = text(req.query.q);
  if (q) {
    where.push("(jc.arn LIKE ? OR jc.crew_serial_number LIKE ? OR jc.crew_serial_number = ?)");
    args.push(likeArg(q), likeArg(q), normalizeCrewSerial(q));
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const page = pageOf(req);

  const { rows: [{ n }] } = await cachedQuery(`SELECT COUNT(*) AS n FROM job_cards jc ${whereSql}`, args);
  const { rows } = await cachedQuery(
    `SELECT jc.arn, jc.created_at, jc.first_name, jc.last_name, jc.department, jc.section,
            jc.crew_serial_number, jc.status, jc.technician_id, jc.assigned_at, ${techNamesSql()} AS technician
       FROM job_cards jc
       ${whereSql}
      ORDER BY jc.created_at DESC
      LIMIT ? OFFSET ?`,
    [...args, PAGE_SIZE, (page - 1) * PAGE_SIZE],
  );
  res.json(paged(rows.map((r) => ({
    arn: r.arn,
    submittedOn: fmt(r.created_at),
    indentor: `${r.first_name} ${r.last_name}`,
    department: r.department,
    section: sectionLabel(r.section),
    crewSerialNumber: r.crew_serial_number,
    status: r.status,
    technician: r.technician,
    receiptUrl: r.assigned_at ? `/admin/api/job-cards/${arnPath(r.arn)}/jobcard.pdf` : null,
  })), Number(n), page));
}));

// Printable job card (with the Materials Issued Sheet), once a technician is assigned.
router.get("/api/job-cards/:arn/jobcard.pdf", asyncRoute(async (req, res) => {
  const { rows: [jc] } = await query(
    `SELECT jc.*,
            a.in_charge AS ac_in_charge, a.room_number AS ac_room_number, a.brand AS ac_brand, a.amc AS ac_amc,
            a.amc_work_order_no AS ac_amc_work_order_no, a.amc_start_date AS ac_amc_start_date, a.amc_end_date AS ac_amc_end_date
       FROM job_cards jc
       LEFT JOIN ac_units a ON a.crew_serial_number = jc.crew_serial_number
      WHERE jc.arn = ?`,
    [arnFromParam(req.params.arn)],
  );
  if (!jc) throw httpError(404, "Job card not found.");
  if (!jc.assigned_at) throw httpError(409, "Assign a technician first; the job card PDF is available after that.");
  jc.techs = await techniciansOfJob(jc.id);
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="jobcard-${jc.arn.replaceAll("/", "-")}.pdf"` });
  sendPdf(res, jobCardPdf(jc));
}));

router.get("/api/job-cards/:arn", asyncRoute(async (req, res) => {
  const { rows } = await cachedQuery(
    "SELECT jc.* FROM job_cards jc WHERE jc.arn = ?",
    [arnFromParam(req.params.arn)],
  );
  const jc = rows[0];
  if (!jc) throw httpError(404, "Job card not found.");
  const { rows: files } = await cachedQuery(
    "SELECT id, original_name, mime_type, size_bytes, kind, uploaded_at FROM job_card_attachments WHERE job_card_id = ? ORDER BY id",
    [jc.id],
  );
  const assigned = await techniciansOfJob(jc.id);
  res.json({
    arn: jc.arn,
    status: jc.status,
    closed: jc.status === STATUS.CLOSED,
    rejected: jc.status === STATUS.REJECTED,
    // A job card can be rejected until material is issued against it.
    canReject: jc.status === STATUS.SUBMITTED || jc.status === STATUS.TECHNICIAN_ASSIGNED,
    rejection: jc.rejected_at
      ? { reason: REJECTION_REASONS[jc.rejection_reason] ?? jc.rejection_reason, remarks: jc.rejection_remarks, by: jc.rejected_by, at: fmt(jc.rejected_at) }
      : null,
    rejectionReasons: Object.entries(REJECTION_REASONS).map(([value, label]) => ({ value, label })),
    section: jc.section,
    sectionLabel: sectionLabel(jc.section),
    indentor: `${jc.first_name} ${jc.last_name}`,
    email: jc.email,
    contact: jc.contact_number,
    department: jc.department,
    itemType: jc.item_type ? itemTypeLabel(jc.item_type) : null,
    crewSerialNumber: jc.crew_serial_number,
    roomNumber: jc.room_number,
    labInCharge: jc.lab_in_charge,
    detailsCorrect: jc.details_correct === null ? null : Boolean(jc.details_correct),
    description: jc.description,
    submittedOn: fmt(jc.created_at),
    // Assigned technicians (old rows without the link table: the saved name).
    assigned: assigned.length
      ? assigned.map((t) => ({ id: t.id, name: t.name, contact: techContact(t), child: t.role === "CHILD" }))
      : jc.technician_name ? [{ id: jc.technician_id, name: jc.technician_name, contact: jc.technician_phone ? `Ext. ${jc.technician_phone}` : null }] : [],
    assignedAt: fmt(jc.assigned_at),
    materials: jc.materials_issued,
    materialIssuedAt: fmt(jc.material_issued_at),
    closedAt: fmt(jc.closed_at),
    receiptUrl: jc.assigned_at ? `/admin/api/job-cards/${arnPath(jc.arn)}/jobcard.pdf` : null,
    files: files.map((f) => ({
      url: `/admin/files/attachment/${f.id}`,
      name: f.original_name,
      kind: f.kind === "SIGNED_RECEIPT" ? "Signed receipt" : "Indentor upload",
      sizeKb: Math.ceil(f.size_bytes / 1024),
    })),
    technicians: await techniciansFor(jc.section),
  });
}));

// Assign one or more technicians (body.technicianIds). A child technician brings its parent along.
router.post("/api/job-cards/:arn/assign", asyncRoute(async (req, res) => {
  res.json(await assignTechnicians(arnFromParam(req.params.arn), req.body, { log: assignLog(req) }));
}));

// Reject a job card; the indentor is emailed.
router.post("/api/job-cards/:arn/reject", asyncRoute(async (req, res) => {
  res.json(await rejectJobCard(arnFromParam(req.params.arn), req.body, req.admin.name, { log: rejectLog(req) }));
}));

// ---------- protected files ----------

function sendStored(res, storedName, mime, originalName) {
  const full = path.resolve(UPLOAD_DIR, storedName);
  if (!full.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(full)) throw httpError(404, "File not found.");
  res.set({
    "Content-Type": mime,
    "Content-Disposition": `inline; filename="${encodeURIComponent(originalName)}"`,
    "Content-Security-Policy": "sandbox", // never run anything inside an uploaded file
  });
  res.sendFile(full);
}

router.get("/files/attachment/:id", asyncRoute(async (req, res) => {
  const { rows: [f] } = await query(
    "SELECT stored_name, mime_type, original_name FROM job_card_attachments WHERE id = ?",
    [Number(req.params.id) || 0],
  );
  if (!f) throw httpError(404, "File not found.");
  sendStored(res, f.stored_name, f.mime_type, f.original_name);
}));

router.get("/files/preventive/:ref", asyncRoute(async (req, res) => {
  const { rows: [ps] } = await query(
    "SELECT receipt_stored_name, receipt_mime_type, receipt_original_name FROM preventive_services WHERE ref = ?",
    [arnFromParam(req.params.ref)],
  );
  if (!ps?.receipt_stored_name) throw httpError(404, "File not found.");
  sendStored(res, ps.receipt_stored_name, ps.receipt_mime_type, ps.receipt_original_name);
}));

// ---------- AC database ----------

const crewFor = (srNo) => `IACS/CREW/AC/${String(srNo).padStart(5, "0")}`;

// Highest SR No. + 1. FOR UPDATE on the last index entry locks the top of the
// index (and the gap after it), so two inserts in flight can't both use the same
// number. (MAX() with FOR UPDATE may be answered from the index without locking.)
async function nextSrNo(tx) {
  const { rows } = await tx.query("SELECT sr_no FROM ac_units ORDER BY sr_no DESC LIMIT 1 FOR UPDATE");
  return Number(rows[0]?.sr_no ?? 0) + 1;
}

// ---- Bulk import from CSV ----

router.get("/api/ac-units/template.csv", (_req, res) => {
  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="ac-units-import-template.csv"' });
  res.send(templateCsv());
});

const csvBody = express.text({ type: ["text/csv", "text/plain", "application/vnd.ms-excel"], limit: "5mb" });
const readCsv = (req) => {
  if (typeof req.body !== "string" || !req.body.trim()) throw httpError(400, "Choose a CSV file to upload.");
  return req.body;
};
const allSrNos = async (q) => new Set((await q("SELECT sr_no FROM ac_units")).rows.map((r) => Number(r.sr_no)));

// Check a file and show what would happen; nothing is written.
router.post("/api/ac-units/import/preview", csvBody, asyncRoute(async (req, res) => {
  const result = analyseCsv(readCsv(req), await allSrNos(query));
  if (result.fatal) throw httpError(400, result.fatal);
  res.json({
    counts: result.counts,
    problems: result.problems.slice(0, 200),
    moreProblems: Math.max(0, result.problems.length - 200),
    unknownColumns: result.unknownColumns,
    missingColumns: result.missingColumns,
    total: result.rows.length,
    sample: result.rows.slice(0, 100).map((r) => ({
      line: r.line,
      action: r.action,
      crewSerialNumber: r.srNo ? crewFor(r.srNo) : null,
      brand: r.data.brand,
      roomNumber: r.data.room_number,
      inCharge: r.data.in_charge,
      school: r.data.school,
      amc: r.data.amc,
    })),
  });
}));

// Import for real: all rows or none. Re-checks the file inside the transaction.
router.post("/api/ac-units/import/commit", csvBody, asyncRoute(async (req, res) => {
  const text = readCsv(req);
  const outcome = await withTransaction(async (tx) => {
    // Lock only the top of the numbering, so new numbers can't race with another
    // import or add; the rows being updated are locked by their own UPDATE. (The
    // whole table used to be locked, holding up job card submissions meanwhile.)
    await tx.query("SELECT sr_no FROM ac_units ORDER BY sr_no DESC LIMIT 1 FOR UPDATE");
    const existing = new Set((await tx.query("SELECT sr_no FROM ac_units")).rows.map((r) => Number(r.sr_no)));
    const result = analyseCsv(text, existing);
    if (result.fatal) throw httpError(400, result.fatal);
    if (result.counts.error) throw httpError(400, `${result.counts.error} row(s) have problems. Fix them and preview again.`);

    let next = Math.max(0, ...existing, ...result.rows.map((r) => r.srNo ?? 0)) + 1;
    const insertCols = ["crew_serial_number", "sr_no", ...EDIT_COLS];
    const added = [];
    let updated = 0;
    for (const r of result.rows) {
      if (r.action === "update") {
        if (!r.provided.length) continue;
        await tx.query(
          `UPDATE ac_units SET ${r.provided.map((k) => `${k} = ?`).join(", ")}, updated_at = UTC_TIMESTAMP(3) WHERE sr_no = ?`,
          [...r.provided.map((k) => r.data[k]), r.srNo],
        );
        updated++;
      } else {
        const srNo = r.srNo ?? next++;
        await tx.query(
          `INSERT INTO ac_units (${insertCols.join(", ")}) VALUES (${insertCols.map(() => "?").join(", ")})`,
          [crewFor(srNo), srNo, ...EDIT_COLS.map((k) => r.data[k])],
        );
        added.push(srNo);
      }
    }
    const out = { added: added.length, updated, newFrom: added.length ? crewFor(Math.min(...added)) : null, newTo: added.length ? crewFor(Math.max(...added)) : null };
    const range = !out.newFrom ? null : out.newFrom === out.newTo ? out.newFrom : `${out.newFrom} to ${out.newTo}`;
    await logActivity(tx, req, {
      action: "AC_IMPORT", target: range,
      summary: `Imported the AC list from a CSV file: ${added.length} added${range ? ` (${range})` : ""}, ${updated} updated.`,
      details: { ...out, updatedSrNos: result.rows.filter((r) => r.action === "update" && r.provided.length).map((r) => r.srNo).slice(0, 2000) },
    });
    return out;
  }).catch((err) => {
    if (err.code === "ER_DUP_ENTRY") throw httpError(409, "Another change to the AC list was saved at the same time. Preview the file again and import.");
    throw err;
  });
  res.json(outcome);
}));

// Printable keytag (PDF with a QR code of the CREW serial number). Not stored.
router.get("/api/ac-units/:sr/keytag.pdf", asyncRoute(async (req, res) => {
  const { rows: [ac] } = await query("SELECT crew_serial_number FROM ac_units WHERE sr_no = ?", [Number(req.params.sr) || 0]);
  if (!ac) throw httpError(404, "AC not found.");
  const file = `keytag-${ac.crew_serial_number.replace(/\//g, "-")}.pdf`;
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${file}"` });
  sendPdf(res, keytagPdf(ac.crew_serial_number));
}));

// Service history PDF: AC details plus every job card for it. Not stored.
router.get("/api/ac-units/:sr/history.pdf", asyncRoute(async (req, res) => {
  const { rows: [ac] } = await cachedQuery("SELECT * FROM ac_units WHERE sr_no = ?", [Number(req.params.sr) || 0]);
  if (!ac) throw httpError(404, "AC not found.");
  const { rows: jobs } = await query(
    `SELECT arn, created_at, closed_at, status, description, materials_issued
       FROM job_cards WHERE crew_serial_number = ? ORDER BY created_at DESC`,
    [ac.crew_serial_number],
  );
  const file = `ac-data-${ac.crew_serial_number.replace(/\//g, "-")}.pdf`;
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${file}"` });
  sendPdf(res, serviceHistoryPdf(ac, jobs));
}));

// The number the next new AC will get (shown in the Add AC form).
router.get("/api/ac-units/next", asyncRoute(async (_req, res) => {
  const { rows } = await cachedQuery("SELECT COALESCE(MAX(sr_no), 0) + 1 AS n FROM ac_units");
  res.json({ srNo: Number(rows[0].n), crewSerialNumber: crewFor(Number(rows[0].n)) });
}));

// Search ACs by CREW number (full or just the number), room, in-charge, school or brand.
// `t` is an optional table alias such as "a.".
function acSearch(q, t = "") {
  if (!q) return { sql: "", args: [] };
  const like = likeArg(q);
  return {
    sql: `AND (${t}crew_serial_number LIKE ? OR ${t}crew_serial_number = ? OR ${t}room_number LIKE ?
              OR ${t}in_charge LIKE ? OR ${t}school LIKE ? OR ${t}brand LIKE ?)`,
    args: [like, normalizeCrewSerial(q), like, like, like, like],
  };
}

// SR numbers of every AC matching the search ("Select all matching" for keytags).
router.get("/api/ac-units/ids", asyncRoute(async (req, res) => {
  const { sql, args } = acSearch(text(req.query.q));
  const { rows } = await cachedQuery(`SELECT sr_no FROM ac_units WHERE 1=1 ${sql} ORDER BY sr_no LIMIT 5000`, args);
  res.json(rows.map((r) => r.sr_no));
}));

// Keytags of several ACs, 4 per A4 page. POSTed from a form (the list can be long).
// At most KEYTAG_MAX (100 pages) at a time: the PDF is drawn on the server's
// only thread, and a much bigger one would hold up every other user meanwhile.
const KEYTAG_MAX = 400;
router.post("/api/ac-units/keytags.pdf", asyncRoute(async (req, res) => {
  const ids = String(req.body?.ids ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) throw httpError(400, "Select at least one AC.");
  if (ids.length > KEYTAG_MAX) throw httpError(400, `At most ${KEYTAG_MAX} keytags can be downloaded at a time. Please download them in batches.`);
  const { rows } = await query(
    `SELECT crew_serial_number FROM ac_units WHERE sr_no IN (${ids.map(() => "?").join(",")}) ORDER BY sr_no`, ids,
  );
  if (!rows.length) throw httpError(404, "None of the selected ACs exist.");
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="ac-keytags-${rows.length}.pdf"` });
  sendPdf(res, keytagSheetPdf(rows.map((r) => r.crew_serial_number)));
}));

router.get("/api/ac-units", asyncRoute(async (req, res) => {
  const { sql, args } = acSearch(text(req.query.q));
  const page = pageOf(req);
  const { rows: [{ n }] } = await cachedQuery(`SELECT COUNT(*) AS n FROM ac_units WHERE 1=1 ${sql}`, args);
  const { rows } = await cachedQuery(
    `SELECT sr_no, crew_serial_number, brand, ac_type, capacity_tr, room_number, in_charge, school, amc
       FROM ac_units WHERE 1=1 ${sql}
      ORDER BY sr_no LIMIT ? OFFSET ?`,
    [...args, PAGE_SIZE, (page - 1) * PAGE_SIZE],
  );
  res.json(paged(rows, Number(n), page));
}));

router.get("/api/ac-units/:sr", asyncRoute(async (req, res) => {
  const { rows: [ac] } = await cachedQuery("SELECT * FROM ac_units WHERE sr_no = ?", [Number(req.params.sr) || 0]);
  if (!ac) throw httpError(404, "AC not found.");
  res.json(ac);
}));

const acErrors = (errors) => Object.assign(httpError(400, "Please correct the highlighted fields."), { errors });
const EDIT_COLS = AC_FIELDS.map((f) => f.key).filter((k) => k !== "sr_no");
const AC_LABELS = Object.fromEntries(AC_FIELDS.filter((f) => f.key !== "sr_no").map((f) => [f.key, f.label]));

// New ACs get the next number after the highest one in the database (like an
// auto-increment id): if the last is IACS/CREW/AC/00190 the next is ...00191.
// Two admins adding at the same moment can collide on the unique key, so retry.
router.post("/api/ac-units", asyncRoute(async (req, res) => {
  const { data, errors } = validateAc({ ...(req.body ?? {}), sr_no: "" });
  if (Object.keys(errors).length) throw acErrors(errors);
  const cols = ["crew_serial_number", "sr_no", ...EDIT_COLS];
  for (let attempt = 1; ; attempt++) {
    try {
      const created = await withTransaction(async (tx) => {
        const srNo = await nextSrNo(tx);
        await tx.query(
          `INSERT INTO ac_units (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          [crewFor(srNo), srNo, ...EDIT_COLS.map((k) => data[k])],
        );
        await logActivity(tx, req, {
          action: "AC_ADD", target: crewFor(srNo),
          summary: `Added AC ${crewFor(srNo)}: ${[data.brand, data.ac_type, data.capacity_tr && `${data.capacity_tr} TR`].filter(Boolean).join(" ") || "no details"}${data.room_number ? `, room ${data.room_number}` : ""}${data.in_charge ? `, ${data.in_charge}` : ""}.`,
          details: { srNo, data },
        });
        return { crewSerialNumber: crewFor(srNo), srNo };
      });
      return res.status(201).json(created);
    } catch (err) {
      if (err.code !== "ER_DUP_ENTRY" || attempt >= 3) throw err;
    }
  }
}));

router.put("/api/ac-units/:sr", asyncRoute(async (req, res) => {
  const srNo = Number(req.params.sr) || 0;
  const { data, errors } = validateAc({ ...(req.body ?? {}), sr_no: String(srNo) });
  if (Object.keys(errors).length) throw acErrors(errors);
  await withTransaction(async (tx) => {
    const { rows: [before] } = await tx.query("SELECT * FROM ac_units WHERE sr_no = ? FOR UPDATE", [srNo]);
    if (!before) throw httpError(404, "AC not found.");
    await tx.query(
      `UPDATE ac_units SET ${EDIT_COLS.map((k) => `${k} = ?`).join(", ")}, updated_at = UTC_TIMESTAMP(3) WHERE sr_no = ?`,
      [...EDIT_COLS.map((k) => data[k]), srNo],
    );
    const { changes, text: changed } = changesBetween(before, data, AC_LABELS);
    if (!changed) return; // saved without changes: nothing to record
    await logActivity(tx, req, {
      action: "AC_EDIT", target: before.crew_serial_number,
      summary: `Edited AC ${before.crew_serial_number}: ${changed}.`,
      details: { srNo, changes },
    });
  });
  res.json({ ok: true });
}));

router.delete("/api/ac-units/:sr", asyncRoute(async (req, res) => {
  // Checked and deleted in one transaction with the AC row locked (a job card
  // for this AC locks the same row first, so it can't be raised in between).
  await withTransaction(async (tx) => {
    const { rows: [ac] } = await tx.query("SELECT * FROM ac_units WHERE sr_no = ? FOR UPDATE", [Number(req.params.sr) || 0]);
    if (!ac) throw httpError(404, "AC not found.");
    const { rows: [use] } = await tx.query(
      `SELECT (SELECT COUNT(*) FROM job_cards WHERE crew_serial_number = ?) AS jobs,
              (SELECT COUNT(*) FROM preventive_services WHERE crew_serial_number = ?)
                + (SELECT COUNT(*) FROM preventive_services_archive WHERE crew_serial_number = ?) AS services`,
      [ac.crew_serial_number, ac.crew_serial_number, ac.crew_serial_number],
    );
    if (Number(use.jobs) || Number(use.services)) {
      throw httpError(409, `${ac.crew_serial_number} has ${use.jobs} job card(s) and ${use.services} preventive service(s), so it can't be deleted. Edit it instead.`);
    }
    await tx.query("DELETE FROM ac_units WHERE crew_serial_number = ?", [ac.crew_serial_number]);
    await logActivity(tx, req, {
      action: "AC_DELETE", target: ac.crew_serial_number,
      summary: `Deleted AC ${ac.crew_serial_number}${ac.brand ? ` (${ac.brand}${ac.room_number ? `, room ${ac.room_number}` : ""})` : ""}.`,
      details: { deleted: Object.fromEntries(EDIT_COLS.map((k) => [k, ac[k] instanceof Date ? ac[k].toISOString() : ac[k] ?? null])) },
    });
  }).catch((err) => {
    if (err.code === "ER_ROW_IS_REFERENCED_2") throw httpError(409, "This AC has records now, so it can't be deleted. Edit it instead.");
    throw err;
  });
  res.json({ ok: true });
}));

// ---------- preventive services ----------

const psStatusLabel = (s) => (s === PS_STATUS.CLOSED ? "Completed" : "Technician Assigned");

router.get("/api/technicians", asyncRoute(async (req, res) => {
  const section = text(req.query.section, 32);
  if (!SECTIONS.some((s) => s.value === section)) throw httpError(400, "Unknown section.");
  res.json(await techniciansFor(section));
}));

// ACs under AMC, with the service types already raised this year.
// Filters for the preventive service lists: ps = 1..4 (service), psStatus =
// none (not raised) | open (raised, not completed) | done (completed).
function psFilters(req) {
  const ps = [1, 2, 3, 4].includes(Number(req.query.ps)) ? Number(req.query.ps) : null;
  const status = ["none", "open", "done"].includes(req.query.psStatus) ? req.query.psStatus : null;
  return { ps, status };
}

// SQL for "this AC's PS<type> is <status>" (matches the badge colours: a type
// counts as completed if any of its records is completed).
function acPsCondition(type, status) {
  const has = `EXISTS (SELECT 1 FROM preventive_services x WHERE x.crew_serial_number = a.crew_serial_number AND x.service_type = ${type}`;
  const raised = `${has})`;
  const completed = `${has} AND x.status = '${PS_STATUS.CLOSED}')`;
  if (status === "none") return `NOT ${raised}`;
  if (status === "open") return `(${raised} AND NOT ${completed})`;
  if (status === "done") return completed;
  return raised; // a service picked without a status: raised (pending or completed)
}

router.get("/api/preventive/acs", asyncRoute(async (req, res) => {
  const { sql, args } = acSearch(text(req.query.q), "a.");
  const page = pageOf(req);
  const f = psFilters(req);
  // No service picked: the status applies to any of PS1-PS4.
  const psSql = f.ps ? `AND ${acPsCondition(f.ps, f.status)}`
    : f.status ? `AND (${[1, 2, 3, 4].map((t) => acPsCondition(t, f.status)).join(" OR ")})` : "";
  const amcSql = `WHERE a.amc = 'Yes' ${sql} ${psSql}`;
  const { rows: [{ n }] } = await cachedQuery(`SELECT COUNT(*) AS n FROM ac_units a ${amcSql}`, args);
  const { rows } = await cachedQuery(
    `SELECT a.sr_no, a.crew_serial_number, a.brand, a.capacity_tr, a.room_number, a.in_charge, a.school,
            a.amc_end_date, GROUP_CONCAT(DISTINCT ps.service_type ORDER BY ps.service_type) AS done,
            GROUP_CONCAT(DISTINCT IF(ps.status = '${PS_STATUS.CLOSED}', ps.service_type, NULL) ORDER BY ps.service_type) AS completed
       FROM ac_units a LEFT JOIN preventive_services ps ON ps.crew_serial_number = a.crew_serial_number
       ${amcSql}
      GROUP BY a.crew_serial_number
      ORDER BY a.sr_no LIMIT ? OFFSET ?`,
    [...args, PAGE_SIZE, (page - 1) * PAGE_SIZE],
  );
  res.json(paged(rows.map((r) => ({
    crewSerialNumber: r.crew_serial_number,
    brand: r.brand,
    capacity: r.capacity_tr,
    roomNumber: r.room_number,
    inCharge: r.in_charge,
    school: r.school,
    amcEnd: fmtDay(r.amc_end_date),
    done: r.done ? String(r.done).split(",").map(Number) : [],
    completed: r.completed ? String(r.completed).split(",").map(Number) : [],
  })), Number(n), page));
}));

router.post("/api/preventive/services", asyncRoute(async (req, res) => {
  const crew = normalizeCrewSerial(req.body?.crewSerialNumber);
  const serviceType = Number(req.body?.serviceType);
  const technicianId = Number(req.body?.technicianId);
  const errors = {};
  if (!PREVENTIVE_TYPES.some((t) => t.value === serviceType)) errors.serviceType = "Choose the preventive service type.";
  if (!Number.isInteger(technicianId) || technicianId < 1) errors.technicianId = "Choose a technician.";
  if (Object.keys(errors).length) throw Object.assign(httpError(400, "Please complete the form."), { errors });

  const admin = req.admin;
  const { ref, ac, tech } = await withTransaction(async (tx) => {
    const { rows: [ac] } = await tx.query("SELECT crew_serial_number, amc, room_number, school FROM ac_units WHERE crew_serial_number = ? FOR UPDATE", [crew]);
    if (!ac) throw httpError(404, "AC not found.");
    if (ac.amc !== "Yes") throw httpError(400, "This AC is not under AMC.");
    const { rows: [tech] } = await tx.query(
      `SELECT t.id, t.name, t.phone, t.amc_name, t.section, t.role, t.telegram_user_id, p.telegram_user_id AS parent_telegram
         FROM technician_accounts t LEFT JOIN technician_accounts p ON p.id = t.parent_id AND t.role = 'CHILD'
        WHERE t.id = ? AND t.active = 1`, [technicianId],
    );
    if (!tech || tech.section !== "AC_REFRIGERATION") {
      throw Object.assign(httpError(400, "Choose an AC & Refrigeration technician."), { errors: { technicianId: "Choose an AC & Refrigeration technician." } });
    }
    const { rowCount: done } = await tx.query(
      "SELECT 1 FROM preventive_services WHERE crew_serial_number = ? AND service_type = ?", [crew, serviceType],
    );
    if (done) {
      throw Object.assign(httpError(409, `Preventive Service ${serviceType} has already been raised for this AC.`), { errors: { serviceType: "Already raised for this AC." } });
    }
    const newRef = await nextPreventiveRef(tx);
    await tx.query(
      `INSERT INTO preventive_services
         (ref, crew_serial_number, service_type, status, requested_by_admin_id, requester_name, requester_email,
          requester_contact, requester_department, technician_id, technician_name, technician_phone)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [newRef, crew, serviceType, PS_STATUS.ASSIGNED, admin.id, admin.name, admin.email,
       admin.contact_number, admin.department, tech.id, tech.name, tech.phone],
    );
    await logActivity(tx, req, {
      action: "PS_RAISE", target: newRef,
      summary: `Raised ${newRef}: Preventive Service ${serviceType} for ${crew}${ac.room_number ? ` (room ${ac.room_number})` : ""}, assigned to ${tech.name}.`,
      details: { ref: newRef, crewSerialNumber: crew, serviceType, technician: tech.name },
    });
    return { ref: newRef, ac, tech };
  });
  const msg = serviceAssignedText({
    ref, serviceType: `Preventive Service ${serviceType}`, crewSerialNumber: ac.crew_serial_number,
    roomNumber: ac.room_number, school: ac.school, requestedBy: admin.name,
    technician: tech.role === "CHILD" ? tech.name : null,
  });
  // A child technician's work shows in the parent's login, so the parent is alerted.
  let telegramAlert = await sendTechnicianAlert(tech.telegram_user_id, msg);
  if (tech.role === "CHILD" && tech.parent_telegram) {
    const toParent = await sendTechnicianAlert(tech.parent_telegram, msg);
    if (telegramAlert !== "sent") telegramAlert = toParent;
  }
  res.status(201).json({ ref, telegramAlert, printUrl: `/admin/api/preventive/services/${arnPath(ref)}/receipt.pdf` });
}));

// Printable preventive service receipt (landscape, three columns).
router.get("/api/preventive/services/:ref/receipt.pdf", asyncRoute(async (req, res) => {
  const { rows: [ps] } = await query(
    `SELECT ps.*, t.phone AS tech_phone,
            a.in_charge AS ac_in_charge, a.school AS ac_school, a.room_number AS ac_room_number, a.brand AS ac_brand,
            a.amc AS ac_amc, a.amc_start_date AS ac_amc_start_date, a.amc_end_date AS ac_amc_end_date,
            a.amc_work_order_no AS ac_amc_work_order_no
       FROM preventive_services ps
       JOIN ac_units a ON a.crew_serial_number = ps.crew_serial_number
       LEFT JOIN technician_accounts t ON t.id = ps.technician_id
      WHERE ps.ref = ?`,
    [arnFromParam(req.params.ref)],
  );
  if (!ps) throw httpError(404, "Preventive service not found.");
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="preventive-${ps.ref.replaceAll("/", "-")}.pdf"` });
  sendPdf(res, preventivePdf(ps));
}));

router.get("/api/preventive/services", asyncRoute(async (req, res) => {
  const q = text(req.query.q);
  const f = psFilters(req);
  const conds = [];
  const args = [];
  if (q) { conds.push("(ps.ref LIKE ? OR ps.crew_serial_number LIKE ? OR ps.crew_serial_number = ?)"); args.push(likeArg(q), likeArg(q), normalizeCrewSerial(q)); }
  if (f.ps) { conds.push("ps.service_type = ?"); args.push(f.ps); }
  if (f.status === "open") conds.push(`ps.status <> '${PS_STATUS.CLOSED}'`);
  if (f.status === "done") conds.push(`ps.status = '${PS_STATUS.CLOSED}'`);
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const page = pageOf(req);
  const { rows: [{ n }] } = await cachedQuery(`SELECT COUNT(*) AS n FROM preventive_services ps ${where}`, args);
  const { rows } = await cachedQuery(
    `SELECT ps.*, a.room_number, a.school
       FROM preventive_services ps JOIN ac_units a ON a.crew_serial_number = ps.crew_serial_number
       ${where}
      ORDER BY (ps.ref LIKE 'WS/AC/P/%') DESC, CAST(SUBSTRING_INDEX(ps.ref, '/', -1) AS UNSIGNED) DESC, ps.created_at DESC, ps.id DESC
      LIMIT ? OFFSET ?`,
    [...args, PAGE_SIZE, (page - 1) * PAGE_SIZE],
  );
  res.json(paged(rows.map((r) => ({
    ref: r.ref,
    printUrl: `/admin/api/preventive/services/${arnPath(r.ref)}/receipt.pdf`,
    crewSerialNumber: r.crew_serial_number,
    place: [r.room_number, r.school].filter(Boolean).join(", "),
    serviceType: `Preventive Service ${r.service_type}`,
    status: psStatusLabel(r.status),
    completed: r.status === PS_STATUS.CLOSED,
    technician: r.technician_name,
    requestedBy: r.requester_name,
    requestedOn: fmt(r.created_at),
    closedOn: fmt(r.closed_at),
    receiptUrl: r.receipt_stored_name ? `/admin/files/preventive/${arnPath(r.ref)}` : r.receipt_url || null,
  })), Number(n), page));
}));

// --- reset (download as CSV + empty the table) ---
//
// Available any time there is something to reset; the admin confirms by
// typing RESET. A copy of the CSV is also kept in exports/ on the server.

function resetWindow(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000); // shift so UTC getters read India time
  const y = ist.getUTCFullYear();
  const fyYear = ist.getUTCMonth() >= 3 ? y : y - 1;
  const fyStartUtc = new Date(Date.UTC(fyYear, 3, 1) - 5.5 * 3600 * 1000); // 1 April 00:00 IST
  return { inApril: ist.getUTCMonth() === 3, fyYear, fyStartUtc, fyLabel: `${fyYear}-${String((fyYear + 1) % 100).padStart(2, "0")}` };
}

async function resetStatus() {
  const w = resetWindow();
  const { rows: [last] } = await query(
    "SELECT reset_at, admin_name, rows_removed FROM preventive_service_resets ORDER BY reset_at DESC LIMIT 1",
  );
  const { rows: [counts] } = await query(
    "SELECT COUNT(*) AS total, SUM(status <> ?) AS open FROM preventive_services", [PS_STATUS.CLOSED],
  );
  const reason = Number(counts.total) ? null : "There are no preventive service applications to reset.";
  return {
    enabled: !reason,
    reason,
    fyLabel: w.fyLabel,
    total: Number(counts.total),
    open: Number(counts.open ?? 0),
    lastReset: last ? { at: fmt(last.reset_at), by: last.admin_name, rows: last.rows_removed } : null,
  };
}

router.get("/api/preventive/reset-status", asyncRoute(async (_req, res) => {
  res.json(await resetStatus());
}));

// The readable columns first, then every stored column as it is in the
// database (UTC times), so the file alone can rebuild the records.
const CSV_COLUMNS = [
  ["Reference", "ref"], ["CREW SR No.", "crew_serial_number"], ["Room No.", "room_number"], ["School", "school"],
  ["In-charge", "in_charge"], ["Service type", "service_type_label"], ["Status", "status_label"],
  ["Technician", "technician_name"], ["Technician phone", "technician_phone"],
  ["Requested by", "requester_name"], ["Requester email", "requester_email"], ["Requester extension", "requester_contact"],
  ["Requester department", "requester_department"], ["Requested on (IST)", "created_at_ist"],
  ["Assigned on (IST)", "assigned_at_ist"], ["Completed on (IST)", "closed_at_ist"],
  ["Receipt file", "receipt_stored_name"], ["Receipt link", "receipt_url"],
  ...PREVENTIVE_COLUMNS.map((c) => [`db.${c}`, `db_${c}`]),
];
const csvValue = (v) => (v instanceof Date ? v.toISOString() : v);
function csvCell(v) {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.post("/api/preventive/reset", asyncRoute(async (req, res) => {
  const status = await resetStatus();
  if (!status.enabled) throw httpError(403, status.reason);
  if (req.body?.confirm !== "RESET") throw httpError(400, "Type RESET to confirm.");

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `preventive-services-FY${status.fyLabel}-${stamp}.csv`;

  const csv = await withTransaction(async (tx) => {
    const { rows } = await tx.query(
      `SELECT ps.*, a.room_number, a.school, a.in_charge
         FROM preventive_services ps LEFT JOIN ac_units a ON a.crew_serial_number = ps.crew_serial_number
        ORDER BY ps.created_at FOR UPDATE`,
    );
    const lines = [CSV_COLUMNS.map(([h]) => csvCell(h)).join(",")];
    for (const r of rows) {
      const row = {
        ...r, service_type_label: `Preventive Service ${r.service_type}`, status_label: psStatusLabel(r.status),
        created_at_ist: fmt(r.created_at), assigned_at_ist: fmt(r.assigned_at), closed_at_ist: fmt(r.closed_at),
        ...Object.fromEntries(PREVENTIVE_COLUMNS.map((c) => [`db_${c}`, csvValue(r[c])])),
      };
      lines.push(CSV_COLUMNS.map(([, k]) => csvCell(row[k])).join(","));
    }
    const body = `﻿${lines.join("\r\n")}\r\n`; // BOM so Excel reads UTF-8
    // Keep a copy on the server before anything is removed.
    fs.writeFileSync(path.join(EXPORT_DIR, fileName), body);
    const { insertId: resetId } = await tx.query(
      "INSERT INTO preventive_service_resets (admin_id, admin_name, rows_removed, export_file) VALUES (?,?,?,?)",
      [req.admin.id, req.admin.name, rows.length, fileName],
    );
    // Move the records to the archive table (same transaction): nothing is lost.
    const cols = PREVENTIVE_COLUMNS.join(", ");
    const { rowCount: archived } = await tx.query(
      `INSERT INTO preventive_services_archive (reset_id, ${cols}) SELECT ?, ${cols} FROM preventive_services`, [resetId],
    );
    if (archived !== rows.length) throw new Error(`Archive copied ${archived} of ${rows.length} preventive services; reset cancelled.`);
    await tx.query("DELETE FROM preventive_services");
    await logActivity(tx, req, {
      action: "PS_RESET", target: `FY ${status.fyLabel}`,
      summary: `Reset the preventive service register for FY ${status.fyLabel}: ${rows.length} record(s) moved to the archive and saved as ${fileName}.`,
      details: { resetId, removed: rows.length, exportFile: fileName },
    });
    return body;
  });

  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${fileName}"` });
  res.send(csv);
}));

// ---------- log book (every admin, store and vacation-link change) ----------

const LOG_PAGE = 50;
const LOG_DAY = /^\d{4}-\d{2}-\d{2}$/;
// "2026-12-10" (India time) -> the UTC moment that day starts.
const istDayStart = (d) => new Date(`${d}T00:00:00+05:30`);

function logFilters(req) {
  const where = [];
  const args = [];
  const who = text(req.query.who, 40);
  const m = /^(admin|store|vacation)(?::(\d+))?$/.exec(who);
  if (m) {
    where.push("l.role = ?"); args.push(m[1]);
    if (m[2]) { where.push("l.account_id = ?"); args.push(Number(m[2])); }
  }
  const action = text(req.query.action, 32);
  if (ACTIONS[action]) { where.push("l.action = ?"); args.push(action); }
  const from = text(req.query.from, 10);
  if (LOG_DAY.test(from) && validDay(from)) { where.push("l.created_at >= ?"); args.push(istDayStart(from)); }
  const to = text(req.query.to, 10);
  if (LOG_DAY.test(to) && validDay(to)) { where.push("l.created_at < ? + INTERVAL 1 DAY"); args.push(istDayStart(to)); }
  const q = text(req.query.q, 100);
  if (q) {
    const like = likeArg(q);
    where.push("(l.target LIKE ? OR l.summary LIKE ? OR l.account_name LIKE ? OR l.ip LIKE ?)");
    args.push(like, like, like, like);
  }
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
}

const parseDetails = (d) => { try { return d ? JSON.parse(d) : null; } catch { return null; } };
const logJson = (l) => ({
  id: Number(l.id),
  at: fmt(l.created_at),
  role: l.role,
  roleLabel: ROLE_LABELS[l.role] ?? l.role,
  who: l.account_name,
  action: l.action,
  actionLabel: ACTIONS[l.action] ?? l.action,
  target: l.target,
  summary: l.summary,
  details: parseDetails(l.details),
  ip: l.ip,
  device: l.user_agent ? describeDevice(l.user_agent) : null,
});

router.get("/api/log-book", asyncRoute(async (req, res) => {
  const { sql, args } = logFilters(req);
  const page = pageOf(req);
  const { rows: [{ n }] } = await query(`SELECT COUNT(*) AS n FROM activity_log l ${sql}`, args);
  const { rows } = await query(
    `SELECT l.* FROM activity_log l ${sql} ORDER BY l.created_at DESC, l.id DESC LIMIT ? OFFSET ?`,
    [...args, LOG_PAGE, (page - 1) * LOG_PAGE],
  );
  res.json({ items: rows.map(logJson), total: Number(n), page, pages: Math.max(1, Math.ceil(Number(n) / LOG_PAGE)) });
}));

// Filter choices: everyone who has an entry, and the kinds of action.
router.get("/api/log-book/filters", asyncRoute(async (_req, res) => {
  const { rows } = await query(
    `SELECT role, account_id, MAX(account_name) AS name, MAX(created_at) AS last
       FROM activity_log GROUP BY role, account_id ORDER BY role, name`,
  );
  res.json({
    people: rows.map((r) => ({
      value: r.role === "vacation" ? "vacation" : `${r.role}:${r.account_id ?? 0}`,
      label: r.role === "vacation" ? "Vacation links" : `${r.name} (${ROLE_LABELS[r.role] ?? r.role})`,
    })).filter((p, i, all) => all.findIndex((x) => x.value === p.value) === i),
    actions: Object.entries(ACTIONS).map(([value, label]) => ({ value, label })),
  });
}));

// The filtered log book as a CSV file (up to 50,000 entries).
router.get("/api/log-book.csv", asyncRoute(async (req, res) => {
  const { sql, args } = logFilters(req);
  const { rows } = await query(`SELECT l.* FROM activity_log l ${sql} ORDER BY l.created_at DESC, l.id DESC LIMIT 50000`, args);
  const head = ["Time (India)", "User type", "User", "Action", "Concerning", "What was done", "Details", "IP address", "Device"];
  const lines = [head.map(csvCell).join(",")];
  for (const r of rows) {
    const j = logJson(r);
    lines.push([j.at, j.roleLabel, j.who, j.actionLabel, j.target, j.summary, r.details ?? "", j.ip, j.device].map(csvCell).join(","));
  }
  const stamp = new Date().toISOString().slice(0, 10);
  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="log-book-${stamp}.csv"` });
  res.send(`﻿${lines.join("\r\n")}\r\n`);
}));

// JSON errors for the admin API.
router.use((err, req, res, next) => {
  if (!req.path.startsWith("/api/") && !req.path.startsWith("/files/")) return next(err);
  if (res.headersSent) return next(err); // e.g. a PDF that failed half-way: the main handler ends it
  if (err.expose) return res.status(err.status).json({ error: err.message, errors: err.errors, ...err.extra });
  console.error(err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

export default router;
