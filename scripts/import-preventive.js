// Import preventive services from the old form export ("Preventive Service of
// Air Conditioning - Form Responses").
//
//   node scripts/import-preventive.js "<path to CSV>"           (preview only)
//   node scripts/import-preventive.js "<path to CSV>" --apply   (write to the database)
//
// - ARN (WS/AC/P/02900) becomes the reference; refs already in the portal are skipped.
// - Serial Number 5 -> IACS/CREW/AC/00005. "Details of Work" gives the service
//   number (Preventive Service 1..4).
// - Status "Completed" -> completed; anything else -> technician assigned.
// - "Assigned To" is kept as text (those technicians have no portal account).
// - Dates: Submission Date ("April 1, 2026"), Assigned Date and Completion
//   Date (dd.mm.yyyy). The signed ARN receipt is a Google Drive link.
// - IP, timer and submission ID are ignored; AC details come from the AC database.
// - New preventive services raised in the portal continue the WS/AC/P numbering.
import "dotenv/config";
import fs from "node:fs";
import { parse } from "csv-parse/sync";
import { pool, withTransaction, initDb } from "../src/db.js";
import { PS_STATUS } from "../src/constants.js";

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/import-preventive.js "<path to CSV>" [--apply]');
  process.exit(1);
}
const apply = flag === "--apply";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const IST = 330 * 60 * 1000;
// 10:00 IST on a calendar date (no time is given in the sheet).
const at10 = (y, m, d) => new Date(Date.UTC(y, m - 1, d, 10, 0) - IST);
function longDate(v) { // "April 1, 2026"
  const m = String(v).trim().match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/);
  const mo = m && MONTHS.indexOf(m[1].toLowerCase()) + 1;
  return mo ? at10(+m[3], mo, +m[2]) : null;
}
function dotDate(v) { // "01.04.2026"
  const m = String(v).trim().match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  return m ? at10(+m[3], +m[2], +m[1]) : null;
}
const driveLink = (v) => (/^https:\/\/drive\.google\.com\/[^\s"<>]+$/.test(v) && v.length <= 500 ? v : null);
const clip = (v, n) => String(v ?? "").trim().slice(0, n);

const records = parse(fs.readFileSync(file, "utf8"), { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true });

const problems = [];
const rows = [];
for (const [i, r] of records.entries()) {
  const ref = clip(r.ARN, 32);
  const where = `row ${i + 1} (${ref || "no ARN"})`;
  if (!/^WS\/AC\/P\/\d{5}$/.test(ref)) { problems.push(`${where}: ARN is not like WS/AC/P/02900`); continue; }
  const sr = String(r["Serial Number"] ?? "").trim();
  if (!/^\d{1,5}$/.test(sr)) { problems.push(`${where}: serial number "${sr}" is not a number`); continue; }
  const type = Number(String(r["Details of Work"] ?? "").match(/Preventive Service\s*([1-4])/i)?.[1]);
  if (!type) { problems.push(`${where}: "Details of Work" is not Preventive Service 1-4`); continue; }
  const completed = /^completed$/i.test(String(r.Status ?? "").trim());
  const created = longDate(r["Submission Date"]);
  const assigned = dotDate(r["Assigned Date"]) ?? created;
  if (!created || !assigned) { problems.push(`${where}: unreadable submission/assigned date`); continue; }
  rows.push({
    ref,
    crew: `IACS/CREW/AC/${sr.padStart(5, "0")}`,
    type,
    status: completed ? PS_STATUS.CLOSED : PS_STATUS.ASSIGNED,
    name: clip(r["Name of Indentor"], 255) || "Unknown",
    email: clip(r["Email ID"], 255),
    contact: clip(r["Extension Number"], 32),
    department: clip(r["School / Department / Section / Unit"], 255),
    technician: clip(String(r["Assigned To"] ?? "").replace(/\s*\r?\n\s*/g, " / "), 255) || "Not recorded",
    created,
    assigned,
    closed: completed ? dotDate(r["Completion Date"]) : null,
    receipt: driveLink(String(r["Signed ARN Receipt"] ?? "").trim()),
  });
}

await initDb();
try {
  await withTransaction(async (tx) => {
    const { rows: acs } = await tx.query("SELECT crew_serial_number FROM ac_units");
    const haveAc = new Set(acs.map((a) => a.crew_serial_number));
    const { rows: existing } = await tx.query("SELECT ref FROM preventive_services");
    const haveRef = new Set(existing.map((e) => e.ref));
    const toAdd = [];
    for (const r of rows) {
      if (!haveAc.has(r.crew)) { problems.push(`${r.ref}: ${r.crew} is not in the AC database`); continue; }
      if (haveRef.has(r.ref)) continue;
      haveRef.add(r.ref);
      toAdd.push(r);
    }
    const done = toAdd.filter((r) => r.status === PS_STATUS.CLOSED).length;
    console.log(`${records.length} rows read: ${toAdd.length} to add (${done} completed, ${toAdd.length - done} open), ${rows.length - toAdd.length} skipped.`);
    console.log(`Completed without a completion date: ${toAdd.filter((r) => r.status === PS_STATUS.CLOSED && !r.closed).length}. With a receipt link: ${toAdd.filter((r) => r.receipt).length}.`);
    if (problems.length) console.log("Notes:\n  " + problems.join("\n  "));
    if (!apply) { console.log("\nPreview only. Run again with --apply to import."); return; }

    for (const r of toAdd) {
      await tx.query(
        `INSERT INTO preventive_services
           (ref, crew_serial_number, service_type, status, requester_name, requester_email, requester_contact,
            requester_department, technician_id, technician_name, technician_phone, assigned_at, closed_at, receipt_url, created_at)
         VALUES (?,?,?,?,?,?,?,?,NULL,?,'',?,?,?,?)`,
        [r.ref, r.crew, r.type, r.status, r.name, r.email, r.contact, r.department, r.technician,
          r.assigned, r.closed, r.receipt, r.created],
      );
    }
    console.log(`\nImported ${toAdd.length} preventive services.`);
  });
} finally {
  await pool.end();
}
