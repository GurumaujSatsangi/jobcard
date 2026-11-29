// Import memos from the old memo form export (columns: Type a question [= memo
// number, e.g. WS/2025-26/0001], Item Description [= memo text], Memo Date
// [mm-dd-yyyy], Submission ID [ignored]).
//
//   node scripts/import-memos.js "<path to CSV>"           (preview only)
//   node scripts/import-memos.js "<path to CSV>" --apply   (write to the database)
//
// - Test entries (text exactly "test") are skipped.
// - Memo numbers already in the portal are skipped.
// - Each memo year's counter is moved up to its highest imported number, so the
//   next memo continues from there (e.g. WS/2026-27/0077).
import "dotenv/config";
import fs from "node:fs";
import { parse } from "csv-parse/sync";
import { pool, withTransaction, initDb } from "../src/db.js";

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/import-memos.js "<path to CSV>" [--apply]');
  process.exit(1);
}
const apply = flag === "--apply";

const records = parse(fs.readFileSync(file, "utf8"), { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true });
const get = (r, ...names) => {
  for (const n of names) {
    const k = Object.keys(r).find((key) => key.trim().toLowerCase() === n.toLowerCase());
    if (k !== undefined) return String(r[k] ?? "");
  }
  return "";
};

const problems = [];
const tests = [];
const rows = [];
for (const [i, r] of records.entries()) {
  const no = get(r, "Memo Number", "Type a question").trim();
  const text = get(r, "Description", "Item Description").replace(/\r\n/g, "\n").trim();
  const dateText = get(r, "Memo Date").trim();
  const m = no.match(/^WS\/(\d{4})-(\d{2})\/(\d{4})$/);
  if (!m || (Number(m[1]) + 1) % 100 !== Number(m[2])) { problems.push(`row ${i + 1}: memo number "${no}" is not like WS/2026-27/0001`); continue; }
  if (/^test$/i.test(text)) { tests.push(no); continue; }
  const d = dateText.match(/^(\d{2})-(\d{2})-(\d{4})$/); // mm-dd-yyyy
  if (!d) { problems.push(`${no}: memo date "${dateText}" is not mm-dd-yyyy`); continue; }
  const date = `${d[3]}-${d[1]}-${d[2]}`;
  if (Number.isNaN(Date.parse(`${date}T00:00:00Z`))) { problems.push(`${no}: invalid date ${dateText}`); continue; }
  if (!text) { problems.push(`${no}: no text`); continue; }
  rows.push({ no, start: Number(m[1]), serial: Number(m[3]), date, text: text.slice(0, 5000) });
}
const dupes = rows.map((r) => r.no).filter((n, i, a) => a.indexOf(n) !== i);
if (dupes.length) problems.push(`duplicate memo numbers (later ones skipped): ${[...new Set(dupes)].join(", ")}`);

await initDb();
try {
  await withTransaction(async (tx) => {
    const { rows: existing } = await tx.query("SELECT memo_no FROM store_memos WHERE memo_no IS NOT NULL");
    const have = new Set(existing.map((e) => e.memo_no));
    const toAdd = [];
    for (const r of rows) {
      if (have.has(r.no)) continue;
      have.add(r.no);
      toAdd.push(r);
    }
    const highest = new Map();
    for (const r of rows) highest.set(r.start, Math.max(highest.get(r.start) ?? 0, r.serial));

    console.log(`${records.length} rows read: ${toAdd.length} to add, ${rows.length - toAdd.length} already in the portal, ${tests.length} test entries skipped (${tests.join(", ") || "none"}).`);
    for (const [start, n] of highest) console.log(`  ${start}-${String((start + 1) % 100).padStart(2, "0")}: highest number ${String(n).padStart(4, "0")}`);
    if (problems.length) console.log("Notes:\n  " + problems.join("\n  "));
    if (!apply) { console.log("\nPreview only. Run again with --apply to import."); return; }

    for (const r of toAdd) {
      await tx.query(
        `INSERT INTO store_memos (memo_no, memo_date, description, added_by_name, created_at)
         VALUES (?,?,?, 'Memo book import', ?)`,
        [r.no, r.date, r.text, `${r.date} 04:30:00`], // 10:00 IST on the memo date
      );
    }
    for (const [start, n] of highest) {
      await tx.query(
        `INSERT INTO arn_counters (prefix, year, last_value) VALUES ('MEMO', ?, ?)
         ON DUPLICATE KEY UPDATE last_value = GREATEST(last_value, VALUES(last_value))`,
        [start, n],
      );
    }
    console.log(`\nImported ${toAdd.length} memos.`);
  });
} finally {
  await pool.end();
}
