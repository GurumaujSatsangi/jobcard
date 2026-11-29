// Import store items from the stock register CSV (columns: Item Code,
// Item Description, Quantity).
//
//   node scripts/import-inventory.js "<path to CSV>"           (preview only)
//   node scripts/import-inventory.js "<path to CSV>" --apply   (write to the database)
//
// - Item codes must be 6 digits. Codes already in the database are skipped.
// - The quantity becomes the stock in hand, recorded as a "Stock balance (import)"
//   entry so the item's history starts from it. Blank quantity = 0.
// - The CSV has no unit or make: items are added as "Nos"; items whose
//   quantity has decimals allow decimal quantities. Fix units and makes in
//   Store -> Manage inventory -> Edit.
// - New items registered later continue from the highest code.
import "dotenv/config";
import fs from "node:fs";
import { parse } from "csv-parse/sync";
import { pool, withTransaction, initDb, nextItemCode } from "../src/db.js";

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/import-inventory.js "<path to CSV>" [--apply]');
  process.exit(1);
}
const apply = flag === "--apply";

const records = parse(fs.readFileSync(file, "utf8"), { columns: true, bom: true, skip_empty_lines: true, trim: true });
const col = (r, name) => r[Object.keys(r).find((k) => k.toLowerCase() === name.toLowerCase())] ?? "";

const rows = [];
const problems = [];
for (const [i, r] of records.entries()) {
  const line = i + 2;
  const code = col(r, "Item Code");
  const name = col(r, "Item Description");
  const qtyText = col(r, "Quantity");
  if (!/^\d{6}$/.test(code)) { problems.push(`line ${line}: item code "${code}" is not 6 digits`); continue; }
  if (qtyText && !/^\d+(\.\d{1,3})?$/.test(qtyText)) { problems.push(`line ${line}: quantity "${qtyText}" is not a number`); continue; }
  rows.push({
    code,
    name: (name || `Item ${code} (no description)`).slice(0, 255),
    qty: qtyText ? Number(qtyText) : 0,
    decimal: /\./.test(qtyText),
    noDescription: !name,
  });
}
const seen = new Set();
for (const r of rows) {
  if (seen.has(r.code)) problems.push(`item code ${r.code} appears more than once`);
  seen.add(r.code);
}

await initDb();
try {
  await withTransaction(async (tx) => {
    const { rows: existing } = await tx.query("SELECT item_code FROM inventory_items");
    const have = new Set(existing.map((e) => e.item_code));
    const toAdd = rows.filter((r) => !have.has(r.code));
    const skipped = rows.filter((r) => have.has(r.code));

    console.log(`${records.length} rows read, ${toAdd.length} to add, ${skipped.length} skipped (code already exists).`);
    if (skipped.length) console.log("Skipped codes:", skipped.map((r) => r.code).join(", "));
    if (problems.length) console.log("Problems (not imported):\n  " + problems.join("\n  "));
    const noDesc = toAdd.filter((r) => r.noDescription);
    if (noDesc.length) console.log("No description (added as 'Item <code> (no description)'):", noDesc.map((r) => r.code).join(", "));
    console.log(`${toAdd.filter((r) => r.decimal).length} items allow decimal quantities (their stock has decimals).`);

    if (!apply) {
      console.log("\nPreview only. Run again with --apply to import.");
      return;
    }
    for (const r of toAdd) {
      const { insertId } = await tx.query(
        "INSERT INTO inventory_items (item_code, item_name, unit, decimal_allowed, quantity) VALUES (?,?,?,?,?)",
        [r.code, r.name, "Nos", r.decimal ? 1 : 0, r.qty.toFixed(3)],
      );
      if (r.qty > 0) {
        await tx.query(
          `INSERT INTO inventory_purchases (item_id, purchase_head, quantity, remarks, added_by_name)
           VALUES (?, 'Stock balance (import)', ?, 'Stock in hand when the stock register was imported into the portal; not a purchase.', 'Stock register import')`,
          [insertId, r.qty.toFixed(3)],
        );
      }
    }
    // Make sure the next registered item continues after the highest code.
    const next = await nextItemCode(tx);
    await tx.query("UPDATE arn_counters SET last_value = last_value - 1 WHERE prefix = 'ITEM' AND year = 0");
    console.log(`\nImported ${toAdd.length} items. The next new item will get code ${next}.`);
  });
} finally {
  await pool.end();
}
