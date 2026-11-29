// Barcode keytags for store items. The barcode (Code 128) stores the item
// code, printed underneath it. Generated on request; nothing is stored.
//   itemBarcodePng(code)    -> PNG of one keytag
//   keytagSheetPdf(items)   -> A4 sheet(s) with many keytags in a grid
import bwipjs from "bwip-js";
import PDFDocument from "pdfkit";

/** One keytag as a PNG (white background, quiet zone, code printed below). */
export function itemBarcodePng(code, { scale = 4 } = {}) {
  return bwipjs.toBuffer({
    bcid: "code128",
    text: String(code),
    scale,
    height: 14,            // bar height in mm (at scale 1 the module is ~0.33 mm wide)
    includetext: true,
    textxalign: "center",
    textsize: 11,
    textgaps: 2,
    paddingwidth: 10,
    paddingheight: 6,
    backgroundcolor: "FFFFFF",
  });
}

const MM = 72 / 25.4; // PDF points per mm

/**
 * A4 sheet(s): keytags in a grid with gaps and dashed cut lines.
 * @param {{item_code: string}[]} items
 */
export async function keytagSheetPdf(items) {
  const pngs = await Promise.all(items.map((it) => itemBarcodePng(it.item_code, { scale: 5 })));
  const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: "Item keytags", Author: "IACS Workshop Store" } });

  // 4 keytags per row on A4 (210 x 297 mm): 10 mm margins, 5 mm gaps.
  const margin = 10 * MM;
  const gap = 5 * MM;
  const cols = 4;
  const tagW = (doc.page.width - margin * 2 - gap * (cols - 1)) / cols; // ~43.75 mm
  const tagH = 24 * MM;
  const rows = Math.floor((doc.page.height - margin * 2 + gap) / (tagH + gap)); // 9 rows -> 36 per page
  const perPage = cols * rows;

  pngs.forEach((png, i) => {
    if (i > 0 && i % perPage === 0) doc.addPage({ size: "A4", margin: 0 });
    const slot = i % perPage;
    const x = margin + (slot % cols) * (tagW + gap);
    const y = margin + Math.floor(slot / cols) * (tagH + gap);
    // Cut line around each tag.
    doc.save().roundedRect(x, y, tagW, tagH, 2 * MM).dash(3, { space: 2 }).lineWidth(0.5).strokeColor("#999999").stroke().restore();
    // Barcode image, fitted inside with a little padding, centred.
    doc.image(png, x + 2.5 * MM, y + 2.5 * MM, { fit: [tagW - 5 * MM, tagH - 5 * MM], align: "center", valign: "center" });
  });

  doc.end();
  return doc;
}
