// Log book: every change made by admins and the store (and through the
// vacation link) is recorded in activity_log: when, who, from which IP
// address and device, what was done, to what, and the old and new values.
//
// - Each entry is written in the same database transaction as the change it
//   describes, so there is an entry if and only if the change was saved.
// - Entries are never changed or removed by the portal; where the database
//   allows it, triggers refuse UPDATE and DELETE on the table as well.
// - Passcodes, passwords and one-time codes are never recorded.
import { clientIp } from "./login-history.js";

export const ACTIONS = {
  JOB_ASSIGN: "Job card: technicians assigned",
  JOB_REJECT: "Job card: rejected",
  ISSUE_ADD: "Material issued",
  ISSUE_EDIT: "Material issue slip edited",
  TECH_ADD: "Technician added",
  TECH_EDIT: "Technician edited",
  TECH_PASSCODE: "Technician passcode reset",
  TECH_REACTIVATE: "Technician reactivated",
  TECH_DEACTIVATE: "Technician deactivated",
  TECH_DELETE: "Technician deleted",
  AC_ADD: "AC added",
  AC_EDIT: "AC edited",
  AC_DELETE: "AC deleted",
  AC_IMPORT: "AC list imported",
  PS_RAISE: "Preventive service raised",
  PS_RESET: "Preventive services reset (new year)",
  MEMO_ADD: "Memo added",
  MEMO_YEAR: "New memo year started",
  ITEM_ADD: "Inventory: item registered",
  ITEM_EDIT: "Inventory: item edited",
  ITEM_QTY: "Inventory: stock corrected",
  PURCHASE_ADD: "Inventory: purchase added",
  VAC_ON: "Vacation mode turned on",
  VAC_RESEND: "Vacation link emailed again",
  VAC_OFF: "Vacation link turned off",
};

export const ROLE_LABELS = { admin: "Admin", store: "Store", vacation: "Vacation link" };

/** Who is acting on this request. Admins using the store's inventory screens count as admins. */
export function actorOf(req) {
  if (req.admin) return { role: "admin", id: req.admin.id, name: req.admin.name, sid: req.admin.sid ?? null };
  if (req.store) return { role: "store", id: req.store.id, name: req.store.name, sid: req.store.sid ?? null };
  if (req.vacation) return { role: "vacation", id: req.vacation.id, name: `${req.vacation.email} (vacation link)`, sid: null };
  return { role: "system", id: null, name: "System", sid: null };
}

const cut = (v, n) => (v === null || v === undefined ? null : String(v).slice(0, n));

/**
 * Record one action. `tx` is the transaction making the change (required, so
 * the entry is saved together with the change).
 * @param {object} tx        { query } from withTransaction
 * @param {object} req       the request (who, IP address, device)
 * @param {object} e
 * @param {string} e.action  a key of ACTIONS
 * @param {string} [e.target] what it was done to: ARN, CREW number, item code, memo number...
 * @param {string} e.summary one plain sentence
 * @param {object} [e.details] extra facts, e.g. { changes: { field: { from, to } } }
 */
export async function logActivity(tx, req, { action, target = null, summary, details = null }) {
  if (!ACTIONS[action]) throw new Error(`Unknown log book action ${action}`);
  const a = actorOf(req);
  await tx.query(
    `INSERT INTO activity_log (role, account_id, account_name, action, target, summary, details, ip, user_agent, session_id)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [a.role, a.id ?? null, cut(a.name, 255) ?? "", action, cut(target, 128), cut(summary, 1000) ?? "",
      details ? JSON.stringify(details).slice(0, 60000) : null, cut(clientIp(req), 64), cut(req.get?.("user-agent"), 300), a.sid],
  );
}

const shown = (v) => (v === null || v === undefined || v === "" ? "(empty)" : String(v));
const same = (a, b) => shown(a) === shown(b) || (a !== null && b !== null && a !== "" && b !== "" && !Number.isNaN(Number(a)) && Number(a) === Number(b));

/**
 * The fields that changed between two versions of a record.
 * @param {object} before
 * @param {object} after
 * @param {Record<string,string>} labels  field -> label ("room_number": "Room")
 * @returns {{ changes: object, text: string }}  text like "Room: R-1 → R-2; Brand: (empty) → LG"
 */
export function changesBetween(before, after, labels) {
  const changes = {};
  for (const [key, label] of Object.entries(labels)) {
    const from = before?.[key] ?? null;
    const to = after?.[key] ?? null;
    if (!same(from, to)) changes[label] = { from: from instanceof Date ? from.toISOString() : from, to: to instanceof Date ? to.toISOString() : to };
  }
  const text = Object.entries(changes).map(([k, { from, to }]) => `${k}: ${shown(from)} → ${shown(to)}`).join("; ");
  return { changes, text };
}

// ---------- entries shared by several screens ----------

/** Memo added (admin or store). Passed to createMemo(). */
export const memoLog = (req) => (tx, m) => logActivity(tx, req, {
  action: "MEMO_ADD", target: m.memoNo, summary: `Added memo ${m.memoNo} dated ${m.date}: ${m.description}`, details: m,
});

/** Technicians assigned (admin or vacation link). Passed to assignTechnicians(). */
export const assignLog = (req) => (tx, c) => logActivity(tx, req, {
  action: "JOB_ASSIGN", target: c.jc.arn,
  summary: `Assigned ${c.techs.map((t) => t.name).join(", ")} to ${c.jc.arn}`
    + (c.added.length && c.added.length !== c.techs.length ? ` (added ${c.added.map((t) => t.name).join(", ")})` : "")
    + (c.removed.length ? `; removed ${c.removed.map((t) => t.name).join(", ")}` : "") + ".",
  details: { technicians: c.techs.map((t) => t.name), added: c.added.map((t) => t.name), removed: c.removed.map((t) => t.name), status: c.status },
});

/** Job card rejected (admin or vacation link). Passed to rejectJobCard(). */
export const rejectLog = (req) => (tx, c) => logActivity(tx, req, {
  action: "JOB_REJECT", target: c.jc.arn,
  summary: `Rejected ${c.jc.arn}: ${c.reason}${c.remarks ? ` (${c.remarks})` : ""}.`,
  details: { reason: c.reason, remarks: c.remarks || null, previousStatus: c.previousStatus },
});
