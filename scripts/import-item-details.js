// Fill in item details (unit, make, registration date) from the item
// registration form export (columns: Submission Date, Type a question
// [= item code], Item Description, Unit of Measurement, Make/ Brand Name).
// Submission IP / Edit URL / ID are ignored.
//
//   node scripts/import-item-details.js "<path to CSV>"           (preview only)
//   node scripts/import-item-details.js "<path to CSV>" --apply   (write to the database)
//
// - Existing items: unit and make are set from the form (a blank unit or make
//   leaves the current value). The description is only filled in when the item
//   has none yet ("Item <code> (no description)"). The registration date
//   becomes the item's created date.
// - Items in the form but not in the inventory are added with 0 stock.
// - An item whose stock has decimals keeps allowing decimal quantities even if
//   its unit is a whole-number one.
import "dotenv/config";
import fs from "node:fs";
import { parse } from "csv-parse/sync";
import { pool, withTransaction, initDb } from "../src/db.js";
import { STORE_UNITS } from "../src/constants.js";

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/import-item-details.js "<path to CSV>" [--apply]');
  process.exit(1);
}
const apply = flag === "--apply";

// The form's free-text units -> the portal's units.
const UNIT_MAP = {
  "number": "Nos", "units (number)": "Nos", "no.": "Nos", "no": "Nos", "nos": "Nos",
  "feet": "ft", "foot": "ft",
  "meeter": "m", "meter": "m", "metre": "m", "metre (m)": "m",
  "gram": "g",
  "kg": "kg", "kilogram (kg)": "kg", "kilogram": "kg",
  "inch": "inch",
  "squre inch": "sq inch", "square inch": "sq inch",
  "squre feet": "sq ft", "square feet": "sq ft", "sq. foot": "sq ft", "sq. feet": "sq ft",
  "squre meter": "sq m", "square meter": "sq m", "square metre": "sq m",
  "packet": "Packets", "packets": "Packets",
};
const unitOf = (text) => STORE_UNITS.find((u) => u.value === UNIT_MAP[text.trim().toLowerCase()]);

// "30.09.2024" (dd.mm.yyyy), "04-30-2025" (mm-dd-yyyy) or "2026-08-11 15:20:54" (IST).
function parseDate(text) {
  let m = text.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], 4, 30)); // 10:00 IST
  m = text.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (m) return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2], 4, 30));
  m = text.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 330 * 60 * 1000);
  return null;
}

const records = parse(fs.readFileSync(file, "utf8"), {
  columns: true, bom: true, skip_empty_lines: true, trim: true, relax_column_count: true,
});
const pick = (r, ...names) => {
  for (const n of names) {
    const k = Object.keys(r).find((key) => key.toLowerCase() === n.toLowerCase());
    if (k !== undefined) return r[k] ?? "";
  }
  return "";
};

const problems = [];
const rows = [];
for (const [i, r] of records.entries()) {
  const code = pick(r, "Item Code", "Type a question");
  if (!/^\d{6}$/.test(code)) { problems.push(`line ${i + 2}: item code "${code}" is not 6 digits`); continue; }
  const unitText = pick(r, "Unit of Measurement");
  const unit = unitText ? unitOf(unitText) : null;
  if (unitText && !unit) problems.push(`${code}: unknown unit "${unitText}" (unit left as it is)`);
  rows.push({
    code,
    name: pick(r, "Item Description").slice(0, 255),
    unit,
    make: pick(r, "Make/ Brand Name", "Make").slice(0, 120),
    date: parseDate(pick(r, "Submission Date")),
  });
}

await initDb();
try {
  await withTransaction(async (tx) => {
    const { rows: items } = await tx.query("SELECT id, item_code, item_name, unit, make, quantity FROM inventory_items FOR UPDATE");
    const byCode = new Map(items.map((i) => [i.item_code, i]));
    const stats = { updated: 0, added: [], named: [], makes: 0, units: {} };

    for (const r of rows) {
      const item = byCode.get(r.code);
      const unit = r.unit ?? STORE_UNITS.find((u) => u.value === (item?.unit ?? "Nos"));
      const fractional = item ? Math.round(Number(item.quantity) * 1000) % 1000 !== 0 : false;
      const decimal = unit.decimal || fractional ? 1 : 0;
      stats.units[unit.value] = (stats.units[unit.value] ?? 0) + 1;
      if (r.make) stats.makes++;

      if (!item) {
        if (!r.name) { problems.push(`${r.code}: not in inventory and has no description; skipped`); continue; }
        stats.added.push(`${r.code} ${r.name}`);
        if (apply) {
          await tx.query(
            `INSERT INTO inventory_items (item_code, item_name, make, unit, decimal_allowed, quantity, created_at, updated_at)
             VALUES (?,?,?,?,?,0, COALESCE(?, UTC_TIMESTAMP(3)), UTC_TIMESTAMP(3))`,
            [r.code, r.name, r.make || null, unit.value, decimal, r.date],
          );
        }
        continue;
      }
      const fillName = /\(no description\)$/.test(item.item_name) && r.name;
      if (fillName) stats.named.push(`${r.code} -> ${r.name}`);
      stats.updated++;
      if (apply) {
        await tx.query(
          `UPDATE inventory_items
              SET unit = ?, decimal_allowed = ?, make = COALESCE(?, make), item_name = ?,
                  created_at = COALESCE(?, created_at), updated_at = UTC_TIMESTAMP(3)
            WHERE id = ?`,
          [unit.value, decimal, r.make || null, fillName ? r.name : item.item_name, r.date, item.id],
        );
      }
    }

    console.log(`${records.length} rows read. ${stats.updated} items to update, ${stats.added.length} to add.`);
    console.log(`Makes filled in: ${stats.makes}. Units:`, stats.units);
    if (stats.added.length) console.log("New items (0 stock):\n  " + stats.added.join("\n  "));
    if (stats.named.length) console.log("Descriptions filled in:\n  " + stats.named.join("\n  "));
    if (problems.length) console.log("Notes:\n  " + problems.join("\n  "));
    console.log(apply ? "\nDone." : "\nPreview only. Run again with --apply to write the changes.");
  });
} finally {
  await pool.end();
}
