// Memo record book (used by the store and admin routes).
//
// Memo numbers are WS/<year>/<4-digit serial>, e.g. WS/2026-27/0076, assigned
// automatically. The memo year (e.g. 2026-27) is kept in app_settings; each
// year has its own counter (arn_counters prefix MEMO, year = start year), so a
// new year starts again from 0001. Only an admin can move to the next year.
import { query, cachedQuery, withTransaction, nextArnNumber } from "./db.js";

const fmt = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : null);
const yearLabel = (start) => `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
export const memoNumber = (start, n) => `WS/${yearLabel(start)}/${String(n).padStart(4, "0")}`;

// Financial year (April to March) of today in India, e.g. 2026 for 2026-27.
function currentFinancialYear() {
  const [y, m] = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }).split("-").map(Number);
  return m >= 4 ? y : y - 1;
}

async function getMemoYear(q = query, { lock = false } = {}) {
  const { rows: [row] } = await q(`SELECT value FROM app_settings WHERE name = 'memo_year' ${lock ? "FOR UPDATE" : ""}`);
  if (row) return Number(row.value);
  const start = currentFinancialYear();
  await q("INSERT IGNORE INTO app_settings (name, value) VALUES ('memo_year', ?)", [String(start)]);
  return start;
}

// Current memo year and the number the next memo will get.
export async function memoStatus() {
  const start = await getMemoYear();
  const { rows: [c] } = await query("SELECT last_value FROM arn_counters WHERE prefix = 'MEMO' AND year = ?", [start]);
  const last = Number(c?.last_value ?? 0);
  return { year: yearLabel(start), nextYear: yearLabel(start + 1), lastNumber: last ? memoNumber(start, last) : null, nextNumber: memoNumber(start, last + 1) };
}

const memoJson = (m) => ({
  id: m.id, memoNo: m.memo_no, memoDate: m.memo_date, description: m.description, addedBy: m.added_by_name, addedAt: fmt(m.created_at),
});

export async function listMemos() {
  const { rows } = await cachedQuery("SELECT * FROM store_memos ORDER BY memo_date DESC, id DESC");
  return { memos: rows.map(memoJson), status: await memoStatus() };
}

const httpError = (status, message, errors) => Object.assign(new Error(message), { status, expose: true, errors });

export function readMemo(body) {
  const date = typeof body?.memoDate === "string" ? body.memoDate.trim().slice(0, 11) : "";
  const description = typeof body?.description === "string" ? body.description.trim().slice(0, 5001) : "";
  const errors = {};
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`))
    && new Date(`${date}T00:00:00Z`).toISOString().startsWith(date);
  if (!date) errors.memoDate = "Memo date is required.";
  else if (!valid) errors.memoDate = "Enter a valid date.";
  if (!description) errors.description = "Description is required.";
  else if (description.length > 5000) errors.description = "Keep the description under 5000 characters.";
  if (Object.keys(errors).length) throw httpError(400, Object.values(errors)[0], errors);
  return { date, description };
}

/** Save a memo with the next number of the current memo year. */
export async function createMemo(body, { storeId = null, addedBy, log }) {
  const { date, description } = readMemo(body);
  const id = await withTransaction(async (tx) => {
    const start = await getMemoYear(tx.query, { lock: true }); // a reset can't happen mid-way
    const memoNo = memoNumber(start, await nextArnNumber(tx, start, "MEMO"));
    const { insertId } = await tx.query(
      "INSERT INTO store_memos (memo_no, memo_date, description, added_by_store_id, added_by_name) VALUES (?,?,?,?,?)",
      [memoNo, date, description, storeId, addedBy],
    );
    if (log) await log(tx, { memoNo, date, description });
    return insertId;
  });
  const { rows: [m] } = await query("SELECT * FROM store_memos WHERE id = ?", [id]);
  return memoJson(m);
}

/**
 * Admin: move to the next memo year; its numbering starts from 0001 (or after
 * the highest number already used in that year, e.g. imported memos, so a
 * number is never given out twice). `fromYear` is the year the admin saw
 * (e.g. "2026-27"): if the year has moved on since, nothing changes, so a
 * double click can't skip a year.
 */
export async function resetMemoYear(fromYear, { log } = {}) {
  await withTransaction(async (tx) => {
    const current = await getMemoYear(tx.query, { lock: true });
    if (fromYear !== undefined && fromYear !== yearLabel(current)) {
      throw httpError(409, `The memo year is already ${yearLabel(current)}. Reload to see it.`);
    }
    const start = current + 1;
    const { rows: [{ used }] } = await tx.query(
      "SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(memo_no, '/', -1) AS UNSIGNED)), 0) AS used FROM store_memos WHERE memo_no LIKE ?",
      [`WS/${yearLabel(start)}/%`],
    );
    await tx.query("UPDATE app_settings SET value = ? WHERE name = 'memo_year'", [String(start)]);
    await tx.query(
      `INSERT INTO arn_counters (prefix, year, last_value) VALUES ('MEMO', ?, ?)
       ON DUPLICATE KEY UPDATE last_value = GREATEST(last_value, VALUES(last_value))`,
      [start, Number(used)],
    );
    if (log) await log(tx, { from: yearLabel(current), to: yearLabel(start) });
  });
  return memoStatus();
}
