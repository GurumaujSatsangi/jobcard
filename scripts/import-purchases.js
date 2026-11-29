// Import past purchase (inventory) records from the old record book export
// (columns: Item Code, Item Description, Quantity, Rate, Head, PO Receipt,
// Invoice, Date, Time, Remarks).
//
//   node scripts/import-purchases.js "<path to CSV>"           (preview only)
//   node scripts/import-purchases.js "<path to CSV>" --apply   (write to the database)
//
// These are HISTORY ONLY: stock is not changed, because the stock register
// quantities (imported with import-inventory.js) already include them.
// - PO Receipt / Invoice are Google Drive links and are stored as links.
// - Date + Time (IST) become the record's date. A row with no date gets the
//   item's registration date and a note in the remarks.
// - If the record book names the item differently from the inventory, that
//   name is kept in the remarks.
// - Rows already imported (same item, date, quantity and head) are skipped,
//   so the script can be run again on an updated export.
import "dotenv/config";
import fs from "node:fs";
import { parse } from "csv-parse/sync";
import { pool, withTransaction, initDb } from "../src/db.js";

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/import-purchases.js "<path to CSV>" [--apply]');
  process.exit(1);
}
const apply = flag === "--apply";
const IMPORTER = "Record book import";

const records = parse(fs.readFileSync(file, "utf8"), {
  columns: true, bom: true, skip_empty_lines: true, trim: true, relax_column_count: true,
});
const get = (r, name) => r[Object.keys(r).find((k) => k.toLowerCase() === name.toLowerCase())] ?? "";
const driveLink = (v) => (/^https:\/\/drive\.google\.com\/[^\s"<>]+$/.test(v) && v.length <= 500 ? v : null);
const norm = (s) => s.toLowerCase().replace(/\s+/g, " ").trim();

await initDb();
try {
  await withTransaction(async (tx) => {
    const { rows: items } = await tx.query("SELECT id, item_code, item_name, created_at FROM inventory_items");
    const byCode = new Map(items.map((i) => [i.item_code, i]));
    const { rows: existing } = await tx.query(
      "SELECT item_id, quantity, purchase_head, created_at FROM inventory_purchases WHERE added_by_name = ?", [IMPORTER],
    );
    const seen = new Set(existing.map((e) => `${e.item_id}|${Number(e.quantity)}|${e.purchase_head}|${new Date(e.created_at).toISOString()}`));

    const problems = [];
    const notes = [];
    let added = 0, skipped = 0;
    for (const [i, r] of records.entries()) {
      const line = i + 2;
      const code = get(r, "Item Code");
      const item = byCode.get(code);
      if (!item) { problems.push(`line ${line}: item ${code} is not in the inventory`); continue; }
      const qty = get(r, "Quantity");
      if (!/^\d+(\.\d{1,3})?$/.test(qty) || Number(qty) <= 0) { problems.push(`line ${line}: quantity "${qty}" is not valid`); continue; }
      const rate = get(r, "Rate");
      if (rate && !/^\d{1,12}(\.\d{1,2})?$/.test(rate)) { problems.push(`line ${line}: rate "${rate}" is not valid`); continue; }
      const head = get(r, "Head").slice(0, 64) || "Not recorded";
      const date = get(r, "Date"), time = get(r, "Time") || "00:00:00";
      const remarks = [get(r, "Remarks")];
      let at;
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}:\d{2}$/.test(time)) {
        at = new Date(new Date(`${date}T${time}Z`).getTime() - 330 * 60 * 1000); // IST -> UTC
      } else {
        at = new Date(item.created_at);
        remarks.push("Date not recorded in the record book");
        notes.push(`${code}: no date, used the item's registration date`);
      }
      const desc = get(r, "Item Description");
      if (desc && norm(desc) !== norm(item.item_name)) {
        remarks.push(`Record book item name: ${desc}`);
        notes.push(`${code}: record book says "${desc}", inventory says "${item.item_name}"`);
      }
      const key = `${item.id}|${Number(qty)}|${head}|${at.toISOString()}`;
      if (seen.has(key)) { skipped++; continue; }
      seen.add(key);
      added++;
      if (apply) {
        await tx.query(
          `INSERT INTO inventory_purchases
             (item_id, purchase_head, quantity, rate, po_url, invoice_url, remarks, added_by_name, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          [item.id, head, Number(qty).toFixed(3), rate || null, driveLink(get(r, "PO Receipt")), driveLink(get(r, "Invoice")),
            remarks.filter(Boolean).join(". ").slice(0, 2000) || null, IMPORTER, at],
        );
      }
    }
    console.log(`${records.length} rows read: ${added} to add, ${skipped} already imported. Stock is not changed.`);
    if (notes.length) console.log("Notes:\n  " + notes.join("\n  "));
    if (problems.length) console.log("Not imported:\n  " + problems.join("\n  "));
    console.log(apply ? "\nDone." : "\nPreview only. Run again with --apply to write the records.");
  });
} finally {
  await pool.end();
}
