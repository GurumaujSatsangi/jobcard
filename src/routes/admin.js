// Admin panel: sign-in, dashboard page and the JSON API behind its three cards
// (job cards, AC database, preventive services), plus protected file viewing.
import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import path from "node:path";
import fs from "node:fs";
import { query, withTransaction, nextArnNumber, nextPreventiveRef } from "../db.js";
import {
  SECTIONS, STATUS, PS_STATUS, STORE_UNITS, REJECTION_REASONS, PREVENTIVE_TYPES, sectionLabel, itemTypeLabel, normalizeCrewSerial, arnFromParam, arnPath,
} from "../constants.js";
import { AC_FIELDS, validateAc } from "../ac-fields.js";
import { analyseCsv, templateCsv } from "../ac-import.js";
import { keytagPdf } from "../keytag.js";
import { jobCardPdf } from "../jobcard-pdf.js";
import { preventivePdf } from "../preventive-pdf.js";
import { serviceHistoryPdf } from "../service-history-pdf.js";
import { verifyAdmin, startSession, endSession, getAdmin, requireAdmin } from "../auth/admin-auth.js";
import { sameOriginOnly } from "../auth/session-auth.js";
import { inventoryRouter } from "./store.js";
import { UPLOAD_DIR } from "./api.js";
import { listMemos, createMemo, resetMemoYear } from "../memos.js";
import { notifyAssigned, notifyRejected, sendVacationLink } from "../mailer.js";
import { newToken, vacationLink, vacationState, dayString, fmtDayLong, todayIst } from "../vacation.js";
import { techNamesSql, techniciansOfJob, techContact } from "../assignments.js";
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
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (_req, res) =>
    res.status(429).render("admin/login", { title, error: "Too many wrong attempts. Please wait 15 minutes and try again.", email: "" }),
});

router.get("/login", asyncRoute(async (req, res) => {
  if (await getAdmin(req, res)) return res.redirect("/admin");
  res.render("admin/login", { title, error: null, email: "" });
}));

router.post("/login", loginLimiter, asyncRoute(async (req, res) => {
  const email = text(req.body.email, 255);
  const admin = await verifyAdmin(email, String(req.body.password ?? ""));
  if (!admin) {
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

// Active technicians of a section for the assign pickers (parents first, each
// followed by its children).
async function techniciansFor(section) {
  const { rows } = await query(
    "SELECT id, name, phone, mobile, role, parent_id FROM technician_accounts WHERE section = ? AND active = 1 ORDER BY name",
    [section],
  );
  const list = rows.map((t) => ({
    id: t.id, name: t.name, phone: t.phone || null, mobile: t.mobile || null,
    role: t.role, parentId: t.parent_id,
  }));
  const ids = new Set(list.map((t) => t.id));
  // A child whose parent is inactive is listed on its own (top level).
  const isTop = (t) => t.role !== "CHILD" || !ids.has(t.parentId);
  return list.filter(isTop).flatMap((p) => [p, ...list.filter((c) => !isTop(c) && c.parentId === p.id)]);
}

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
  const { rows } = await query(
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
  const { rows } = await query(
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
  const { insertId } = await query(
    `INSERT INTO technician_accounts
       (name, staff_type, amc_name, mobile, telegram_user_id, phone, contact_display, section, role, parent_id, passcode_lookup, passcode_hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [t.name, t.staffType, t.orgName || null, t.mobile, telegramUserId, t.extension, t.contactShown, section, t.role, t.parentId,
      code ? passcodeLookup(code) : null, code ? await hashPasscode(code) : null],
  );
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
  await query(
    `UPDATE technician_accounts
        SET name = ?, staff_type = ?, amc_name = ?, mobile = ?, telegram_user_id = ?, phone = ?, contact_display = ?, role = ?, parent_id = ? ${passcodeSql}
      WHERE id = ?`,
    [t.name, t.staffType, t.orgName || null, t.mobile, telegramUserId, t.extension, t.contactShown, t.role, t.parentId,
      ...(code ? [passcodeLookup(code), await hashPasscode(code)] : []), current.id],
  );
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
  await query("UPDATE technician_accounts SET passcode_lookup = ?, passcode_hash = ?, telegram_user_id = ? WHERE id = ?",
    [passcodeLookup(code), await hashPasscode(code), telegramUserId, t.id]);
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
  await query("UPDATE technician_accounts SET active = 1 WHERE id = ?", [t.id]);
  res.json({ technician: techJson(await findTechnician(t.id)) });
}));

// Delete: removed for good if they never had work; otherwise deactivated so
// old job cards keep their technician.
router.delete("/api/technicians/:id", asyncRoute(async (req, res) => {
  const t = await findTechnician(req.params.id);
  const kids = await activeChildren(t.id);
  if (kids.length) throw httpError(409, `${t.name} is the parent of ${kids.join(", ")}. Move or remove those child technicians first.`);
  const { rows: [use] } = await query(
    `SELECT (SELECT COUNT(*) FROM job_card_technicians WHERE technician_id = ?) + (SELECT COUNT(*) FROM job_cards WHERE technician_id = ?) AS jobs,
            (SELECT COUNT(*) FROM preventive_services WHERE technician_id = ?) AS services,
            (SELECT COUNT(*) FROM technician_accounts WHERE parent_id = ?) AS children`,
    [t.id, t.id, t.id, t.id],
  );
  await revokeAllTechnician(t.id);
  if (Number(use.jobs) || Number(use.services) || Number(use.children)) {
    await query("UPDATE technician_accounts SET active = 0 WHERE id = ?", [t.id]);
    return res.json({ deleted: false, deactivated: true,
      message: `${t.name} has job history (or had child technicians), so the account was deactivated instead of deleted.${t.role === "CHILD" ? "" : " They can no longer sign in."}` });
  }
  await query("DELETE FROM technician_sessions WHERE technician_id = ?", [t.id]);
  await query("DELETE FROM technician_accounts WHERE id = ?", [t.id]);
  res.json({ deleted: true, message: `${t.name} was deleted.` });
}));

const revokeAllTechnician = (id) =>
  query("UPDATE technician_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE technician_id = ? AND revoked_at IS NULL", [id]);

// ---------- memo record book (shared with the store) ----------

router.get("/api/memos", asyncRoute(async (_req, res) => res.json(await listMemos())));

router.post("/api/memos", asyncRoute(async (req, res) => {
  res.status(201).json(await createMemo(req.body, { addedBy: `${req.admin.name} (Admin)` }));
}));

// Admin only: start the next memo year (e.g. 2026-27 -> 2027-28); numbers restart at 0001.
router.post("/api/memos/reset", asyncRoute(async (_req, res) => res.json(await resetMemoYear())));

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
    return { code: item.item_code, unit: item.unit, from: String(Number(item.quantity)), to: String(Number(newQty)) };
  });
  res.json({ ...out, message: `${out.code}: quantity changed from ${out.from} to ${out.to} ${out.unit}.` });
}));

// Register items, add purchase records, keytags, issue records: the store's own routes.
router.use("/api/inventory", (req, _res, next) => {
  req.store = { id: null, name: `${req.admin.name} (Admin)` };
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
  const { insertId } = await query(
    "INSERT INTO vacations (token, email, start_date, end_date, admin_id, created_by) VALUES (?,?,?,?,?,?)",
    [token, email, startDate, endDate, req.admin.id, req.admin.name],
  );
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
  await query("UPDATE vacations SET email_status = ? WHERE id = ?", [emailStatus, v.id]);
  res.json(vacationJson({ ...v, email_status: emailStatus }, req));
}));

// Turn a link off before its end date (signs out anyone using it).
router.post("/api/vacations/:id/revoke", asyncRoute(async (req, res) => {
  const v = await findVacationById(req.params.id);
  if (!v.revoked_at) {
    await query("UPDATE vacations SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ?", [v.id]);
    await query("DELETE FROM vacation_sessions WHERE vacation_id = ?", [v.id]);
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

  const { rows: [{ n }] } = await query(`SELECT COUNT(*) AS n FROM job_cards jc ${whereSql}`, args);
  const { rows } = await query(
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
  jobCardPdf(jc).pipe(res);
}));

router.get("/api/job-cards/:arn", asyncRoute(async (req, res) => {
  const { rows } = await query(
    "SELECT jc.* FROM job_cards jc WHERE jc.arn = ?",
    [arnFromParam(req.params.arn)],
  );
  const jc = rows[0];
  if (!jc) throw httpError(404, "Job card not found.");
  const { rows: files } = await query(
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

// Assign one or more technicians (body.technicianIds; technicianId also
// accepted). A child technician brings its parent along.
router.post("/api/job-cards/:arn/assign", asyncRoute(async (req, res) => {
  const arn = arnFromParam(req.params.arn);
  const raw = Array.isArray(req.body?.technicianIds) ? req.body.technicianIds : [req.body?.technicianId];
  const wanted = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 20);
  if (!wanted.length) throw httpError(400, "Choose at least one technician.");

  const { result, jc, techs, added, removed } = await withTransaction(async (tx) => {
    const { rows: [jc] } = await tx.query(
      `SELECT jc.id, jc.arn, jc.section, jc.status, jc.technician_id, jc.first_name, jc.last_name, jc.contact_number,
              jc.email, jc.department, jc.crew_serial_number, jc.description, jc.lab_in_charge,
              COALESCE(a.room_number, jc.room_number) AS room_number
         FROM job_cards jc LEFT JOIN ac_units a ON a.crew_serial_number = jc.crew_serial_number
        WHERE jc.arn = ? FOR UPDATE`,
      [arn],
    );
    if (!jc) throw httpError(404, "Job card not found.");
    if (jc.status === STATUS.CLOSED) throw httpError(409, "This job card is already closed.");
    if (jc.status === STATUS.REJECTED) throw httpError(409, "This job card was rejected.");

    const load = async (ids) => (await tx.query(
      `SELECT id, name, phone, mobile, contact_display, amc_name, section, role, parent_id, telegram_user_id
         FROM technician_accounts WHERE id IN (${ids.map(() => "?").join(",")}) AND active = 1`, ids,
    )).rows;
    let techs = await load(wanted);
    if (techs.length !== wanted.length) throw httpError(400, "One of those technicians is not available.");
    // Add the parents of chosen children.
    const parents = [...new Set(techs.filter((t) => t.role === "CHILD" && t.parent_id && !wanted.includes(t.parent_id)).map((t) => t.parent_id))];
    if (parents.length) techs = [...techs, ...await load(parents)];
    if (techs.some((t) => t.section !== jc.section)) throw httpError(400, "Choose technicians of this job card's section.");
    // Order: parents first (each followed by its children), as on the form.
    const top = techs.filter((t) => t.role !== "CHILD" || !techs.some((p) => p.id === t.parent_id));
    techs = top.flatMap((p) => [p, ...techs.filter((c) => c.role === "CHILD" && c.parent_id === p.id)]);

    const before = await techniciansOfJob(jc.id, (sql, a) => tx.query(sql, a));
    const beforeIds = new Set(before.map((t) => t.id));
    if (!before.length && jc.technician_id) beforeIds.add(jc.technician_id);
    const nowIds = new Set(techs.map((t) => t.id));

    await tx.query("DELETE FROM job_card_technicians WHERE job_card_id = ?", [jc.id]);
    for (const [i, t] of techs.entries()) {
      await tx.query("INSERT INTO job_card_technicians (job_card_id, technician_id, sort_order) VALUES (?,?,?)", [jc.id, t.id, i]);
    }
    // A newly assigned job moves to TECHNICIAN ASSIGNED; a job already further
    // along (e.g. material issued) keeps its status when reassigned.
    const lead = techs[0];
    const nextStatus = jc.status === STATUS.SUBMITTED ? STATUS.TECHNICIAN_ASSIGNED : jc.status;
    await tx.query(
      `UPDATE job_cards
          SET technician_id = ?, technician_name = ?, technician_phone = ?, technician_amc_name = ?, assigned_at = UTC_TIMESTAMP(3),
              status = ?, updated_at = UTC_TIMESTAMP(3)
        WHERE id = ?`,
      [lead.id, techs.map((t) => t.name).join(", ").slice(0, 255), lead.phone, lead.amc_name, nextStatus, jc.id],
    );
    const removedIds = [...beforeIds].filter((id) => !nowIds.has(id));
    const { rows: removed } = removedIds.length
      ? await tx.query(`SELECT telegram_user_id FROM technician_accounts WHERE id IN (${removedIds.map(() => "?").join(",")})`, removedIds)
      : { rows: [] };
    return {
      result: { status: nextStatus, technicians: techs.map((t) => t.name) },
      jc, techs, added: techs.filter((t) => !beforeIds.has(t.id)), removed,
    };
  });

  // Telegram alerts to newly added technicians (after the change is saved; a
  // failed message doesn't undo it). Children usually have no Telegram: their
  // parent is on the job card too and gets the alert.
  const text = jobAssignedText({
    arn: jc.arn,
    sectionLabel: sectionLabel(jc.section),
    indentor: `${jc.first_name} ${jc.last_name}`,
    contact: jc.contact_number,
    department: jc.department,
    crewSerialNumber: jc.section === "AC_REFRIGERATION" ? jc.crew_serial_number : null,
    roomNumber: jc.room_number,
    inCharge: jc.lab_in_charge,
    description: jc.description,
    team: techs.map((t) => t.name),
  }, { reassigned: Boolean(jc.technician_id) });
  const telegramAlerts = [];
  for (const t of added) {
    telegramAlerts.push({ name: t.name, child: t.role === "CHILD", status: await sendTechnicianAlert(t.telegram_user_id, text) });
  }
  for (const r of removed) if (r.telegram_user_id) await sendTechnicianAlert(r.telegram_user_id, jobRemovedText(jc.arn));
  // Email the indentor who the technicians are (only when the team changed).
  if (added.length || removed.length) {
    notifyAssigned(
      { arn: jc.arn, email: jc.email, firstName: jc.first_name, lastName: jc.last_name, section: jc.section, description: jc.description },
      // Only the contact the admin chose for each technician (the other one if that is empty).
      techs.map((t) => (t.contact_display === "EXTENSION" && t.phone
        ? { name: t.name, mobile: null, phone: t.phone }
        : { name: t.name, mobile: t.mobile, phone: t.mobile ? null : t.phone })),
    );
  }
  res.json({ ...result, telegramAlerts });
}));

// Reject a job card (duplicate, wrong section, or on the indentor's request).
// Assigned technicians are taken off it (and told on Telegram) and the
// indentor gets an email with the reason and the admin's remarks.
router.post("/api/job-cards/:arn/reject", asyncRoute(async (req, res) => {
  const arn = arnFromParam(req.params.arn);
  const reasonKey = text(req.body?.reason, 32);
  const remarks = text(req.body?.remarks, 2001);
  if (!REJECTION_REASONS[reasonKey]) {
    throw Object.assign(httpError(400, "Choose the reason for rejection."), { errors: { reason: "Choose the reason for rejection." } });
  }
  if (remarks.length > 2000) {
    throw Object.assign(httpError(400, "Keep the remarks under 2000 characters."), { errors: { remarks: "Keep the remarks under 2000 characters." } });
  }
  const { jc, removed } = await withTransaction(async (tx) => {
    const { rows: [jc] } = await tx.query(
      "SELECT id, arn, status, email, first_name, last_name, technician_id FROM job_cards WHERE arn = ? FOR UPDATE",
      [arn],
    );
    if (!jc) throw httpError(404, "Job card not found.");
    if (jc.status === STATUS.REJECTED) throw httpError(409, "This job card was already rejected.");
    if (jc.status !== STATUS.SUBMITTED && jc.status !== STATUS.TECHNICIAN_ASSIGNED) {
      throw httpError(409, `A job card can't be rejected once it is "${jc.status}".`);
    }
    const before = await techniciansOfJob(jc.id, (sql, a) => tx.query(sql, a));
    const ids = new Set(before.map((t) => t.id));
    if (!before.length && jc.technician_id) ids.add(jc.technician_id);
    const { rows: removed } = ids.size
      ? await tx.query(`SELECT telegram_user_id FROM technician_accounts WHERE id IN (${[...ids].map(() => "?").join(",")})`, [...ids])
      : { rows: [] };
    await tx.query("DELETE FROM job_card_technicians WHERE job_card_id = ?", [jc.id]);
    await tx.query(
      `UPDATE job_cards
          SET status = ?, rejected_at = UTC_TIMESTAMP(3), rejection_reason = ?, rejection_remarks = ?, rejected_by = ?,
              technician_id = NULL, technician_name = NULL, technician_phone = NULL, technician_amc_name = NULL,
              updated_at = UTC_TIMESTAMP(3)
        WHERE id = ?`,
      [STATUS.REJECTED, reasonKey, remarks || null, req.admin.name, jc.id],
    );
    return { jc, removed };
  });
  for (const r of removed) if (r.telegram_user_id) await sendTechnicianAlert(r.telegram_user_id, jobRemovedText(jc.arn));
  notifyRejected(
    { arn: jc.arn, email: jc.email, firstName: jc.first_name, lastName: jc.last_name },
    { reason: REJECTION_REASONS[reasonKey], remarks },
  );
  res.json({ status: STATUS.REJECTED, message: `${jc.arn} was rejected. The indentor has been emailed.` });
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

// Highest SR No. + 1. FOR UPDATE locks the top of the index so two inserts in
// flight can't both read the same number.
async function nextSrNo(tx) {
  const { rows } = await tx.query("SELECT COALESCE(MAX(sr_no), 0) AS n FROM ac_units FOR UPDATE");
  return Number(rows[0].n) + 1;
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
    // Lock the AC table's rows so numbering can't race with another import/add.
    const existing = new Set((await tx.query("SELECT sr_no FROM ac_units FOR UPDATE")).rows.map((r) => Number(r.sr_no)));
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
    return { added: added.length, updated, newFrom: added.length ? crewFor(Math.min(...added)) : null, newTo: added.length ? crewFor(Math.max(...added)) : null };
  });
  res.json(outcome);
}));

// Printable keytag (PDF with a QR code of the CREW serial number). Not stored.
router.get("/api/ac-units/:sr/keytag.pdf", asyncRoute(async (req, res) => {
  const { rows: [ac] } = await query("SELECT crew_serial_number FROM ac_units WHERE sr_no = ?", [Number(req.params.sr) || 0]);
  if (!ac) throw httpError(404, "AC not found.");
  const file = `keytag-${ac.crew_serial_number.replace(/\//g, "-")}.pdf`;
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${file}"` });
  keytagPdf(ac.crew_serial_number).pipe(res);
}));

// Service history PDF: AC details plus every job card for it. Not stored.
router.get("/api/ac-units/:sr/history.pdf", asyncRoute(async (req, res) => {
  const { rows: [ac] } = await query("SELECT * FROM ac_units WHERE sr_no = ?", [Number(req.params.sr) || 0]);
  if (!ac) throw httpError(404, "AC not found.");
  const { rows: jobs } = await query(
    `SELECT arn, created_at, closed_at, status, description, materials_issued
       FROM job_cards WHERE crew_serial_number = ? ORDER BY created_at DESC`,
    [ac.crew_serial_number],
  );
  const file = `ac-data-${ac.crew_serial_number.replace(/\//g, "-")}.pdf`;
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${file}"` });
  serviceHistoryPdf(ac, jobs).pipe(res);
}));

// The number the next new AC will get (shown in the Add AC form).
router.get("/api/ac-units/next", asyncRoute(async (_req, res) => {
  const { rows } = await query("SELECT COALESCE(MAX(sr_no), 0) + 1 AS n FROM ac_units");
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

router.get("/api/ac-units", asyncRoute(async (req, res) => {
  const { sql, args } = acSearch(text(req.query.q));
  const page = pageOf(req);
  const { rows: [{ n }] } = await query(`SELECT COUNT(*) AS n FROM ac_units WHERE 1=1 ${sql}`, args);
  const { rows } = await query(
    `SELECT sr_no, crew_serial_number, brand, ac_type, capacity_tr, room_number, in_charge, school, amc
       FROM ac_units WHERE 1=1 ${sql}
      ORDER BY sr_no LIMIT ? OFFSET ?`,
    [...args, PAGE_SIZE, (page - 1) * PAGE_SIZE],
  );
  res.json(paged(rows, Number(n), page));
}));

router.get("/api/ac-units/:sr", asyncRoute(async (req, res) => {
  const { rows: [ac] } = await query("SELECT * FROM ac_units WHERE sr_no = ?", [Number(req.params.sr) || 0]);
  if (!ac) throw httpError(404, "AC not found.");
  res.json(ac);
}));

const acErrors = (errors) => Object.assign(httpError(400, "Please correct the highlighted fields."), { errors });
const EDIT_COLS = AC_FIELDS.map((f) => f.key).filter((k) => k !== "sr_no");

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
  const { rowCount } = await query(
    `UPDATE ac_units SET ${EDIT_COLS.map((k) => `${k} = ?`).join(", ")}, updated_at = UTC_TIMESTAMP(3) WHERE sr_no = ?`,
    [...EDIT_COLS.map((k) => data[k]), srNo],
  );
  if (!rowCount) throw httpError(404, "AC not found.");
  res.json({ ok: true });
}));

router.delete("/api/ac-units/:sr", asyncRoute(async (req, res) => {
  const { rows: [ac] } = await query("SELECT crew_serial_number FROM ac_units WHERE sr_no = ?", [Number(req.params.sr) || 0]);
  if (!ac) throw httpError(404, "AC not found.");
  const { rows: [use] } = await query(
    `SELECT (SELECT COUNT(*) FROM job_cards WHERE crew_serial_number = ?) AS jobs,
            (SELECT COUNT(*) FROM preventive_services WHERE crew_serial_number = ?) AS services`,
    [ac.crew_serial_number, ac.crew_serial_number],
  );
  if (Number(use.jobs) || Number(use.services)) {
    throw httpError(409, `${ac.crew_serial_number} has ${use.jobs} job card(s) and ${use.services} preventive service(s), so it can't be deleted. Edit it instead.`);
  }
  await query("DELETE FROM ac_units WHERE crew_serial_number = ?", [ac.crew_serial_number]);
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
  const { rows: [{ n }] } = await query(`SELECT COUNT(*) AS n FROM ac_units a ${amcSql}`, args);
  const { rows } = await query(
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
  preventivePdf(ps).pipe(res);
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
  const { rows: [{ n }] } = await query(`SELECT COUNT(*) AS n FROM preventive_services ps ${where}`, args);
  const { rows } = await query(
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

const CSV_COLUMNS = [
  ["Reference", "ref"], ["CREW SR No.", "crew_serial_number"], ["Room No.", "room_number"], ["School", "school"],
  ["In-charge", "in_charge"], ["Service type", "service_type_label"], ["Status", "status_label"],
  ["Technician", "technician_name"], ["Technician phone", "technician_phone"],
  ["Requested by", "requester_name"], ["Requester email", "requester_email"], ["Requester extension", "requester_contact"],
  ["Requester department", "requester_department"], ["Requested on (IST)", "created_at_ist"],
  ["Assigned on (IST)", "assigned_at_ist"], ["Completed on (IST)", "closed_at_ist"],
  ["Receipt file", "receipt_stored_name"], ["Receipt link", "receipt_url"],
];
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
         FROM preventive_services ps JOIN ac_units a ON a.crew_serial_number = ps.crew_serial_number
        ORDER BY ps.created_at FOR UPDATE`,
    );
    const lines = [CSV_COLUMNS.map(([h]) => csvCell(h)).join(",")];
    for (const r of rows) {
      const row = {
        ...r, service_type_label: `Preventive Service ${r.service_type}`, status_label: psStatusLabel(r.status),
        created_at_ist: fmt(r.created_at), assigned_at_ist: fmt(r.assigned_at), closed_at_ist: fmt(r.closed_at),
      };
      lines.push(CSV_COLUMNS.map(([, k]) => csvCell(row[k])).join(","));
    }
    const body = `﻿${lines.join("\r\n")}\r\n`; // BOM so Excel reads UTF-8
    // Keep a copy on the server before anything is deleted.
    fs.writeFileSync(path.join(EXPORT_DIR, fileName), body);
    await tx.query("DELETE FROM preventive_services");
    await tx.query(
      "INSERT INTO preventive_service_resets (admin_id, admin_name, rows_removed, export_file) VALUES (?,?,?,?)",
      [req.admin.id, req.admin.name, rows.length, fileName],
    );
    return body;
  });

  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${fileName}"` });
  res.send(csv);
}));

// JSON errors for the admin API.
router.use((err, req, res, next) => {
  if (!req.path.startsWith("/api/") && !req.path.startsWith("/files/")) return next(err);
  if (err.expose) return res.status(err.status).json({ error: err.message, errors: err.errors, ...err.extra });
  console.error(err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

export default router;
