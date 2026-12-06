// Printable keytag for an AC: A6 PDF, black and white and light on ink (a
// black outline, no filled areas except the QR code). The QR code holds the
// CREW serial number; the number's digits are printed large underneath so the
// AC can be identified at a glance. Generated on request; nothing is stored.
// Several keytags can be printed together, 4 per A4 page.
import PDFDocument from "pdfkit";
import QRCode from "qrcode";

const INK = "#000000";

// Draws the QR as vector squares so it prints sharp at any size.
function drawQr(doc, text, x, y, size) {
  const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
  const n = qr.modules.size;
  const quiet = 2; // modules of white margin inside the box
  const cell = size / (n + quiet * 2);
  doc.save().fillColor(INK);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.modules.get(r, c)) {
        // Slight overlap avoids hairline gaps between squares in some viewers.
        doc.rect(x + (c + quiet) * cell, y + (r + quiet) * cell, cell + 0.15, cell + 0.15).fill();
      }
    }
  }
  doc.restore();
}

const A6 = { w: 297.64, h: 419.53 };

// One keytag drawn at (ox, oy), A6-sized.
function drawKeytag(doc, crewSerialNumber, ox = 0, oy = 0) {
  const W = A6.w;
  const H = A6.h;
  const inset = 12;
  const cardW = W - inset * 2;
  const cardH = H - inset * 2;
  const cx = ox + W / 2;
  const digits = String(crewSerialNumber).split("/").pop(); // IACS/CREW/AC/00001 -> 00001

  // Card: a single black border.
  doc.roundedRect(ox + inset, oy + inset, cardW, cardH, 14).lineWidth(2).strokeColor(INK).stroke();

  // Keyring hole marker.
  doc.circle(cx, oy + inset + 20, 6.5).lineWidth(1.2).strokeColor(INK).stroke();

  // Title.
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(14.5)
    .text("Workshop Online Job Card Portal", ox + inset, oy + inset + 38, { width: cardW, align: "center" });

  // Full CREW serial number in an outlined pill.
  doc.font("Helvetica-Bold").fontSize(15);
  const serialW = doc.widthOfString(crewSerialNumber) + 30;
  const serialX = cx - serialW / 2;
  const serialY = oy + inset + 64;
  doc.roundedRect(serialX, serialY, serialW, 28, 14).lineWidth(1).strokeColor(INK).stroke();
  doc.fillColor(INK).text(crewSerialNumber, serialX, serialY + 7.5, { width: serialW, align: "center", characterSpacing: 0.6 });

  // QR code with a thin black frame.
  const qrSize = 150;
  const qrX = cx - qrSize / 2;
  const qrY = serialY + 28 + 18;
  doc.roundedRect(qrX - 4, qrY - 4, qrSize + 8, qrSize + 8, 6).lineWidth(1).strokeColor(INK).stroke();
  drawQr(doc, crewSerialNumber, qrX, qrY, qrSize);

  // The serial number's digits, large.
  const numY = qrY + qrSize + 12;
  let size = 72;
  doc.font("Helvetica-Bold").fontSize(size);
  while (doc.widthOfString(digits, { characterSpacing: 2 }) > cardW - 30 && size > 30) doc.fontSize(--size);
  doc.fillColor(INK).text(digits, ox + inset, numY + (oy + H - inset - numY - size * 0.72) / 2 - size * 0.12,
    { width: cardW, align: "center", characterSpacing: 2, lineBreak: false });
}

/** One keytag on an A6 page. Returns a PDFDocument (a readable stream); pipe it to the response. */
export function keytagPdf(crewSerialNumber) {
  const doc = new PDFDocument({
    size: "A6", // 297.64 x 419.53 pt
    margin: 0,
    info: { Title: `Keytag ${crewSerialNumber}`, Author: "IACS Workshop Online Job Card Portal" },
  });
  drawKeytag(doc, crewSerialNumber);
  doc.end();
  return doc;
}

/** Several keytags, 4 per A4 page (2 x 2, each A6) with light cut lines. */
export function keytagSheetPdf(serials) {
  const doc = new PDFDocument({
    size: "A4", // 595.28 x 841.89 pt = 2 x 2 A6
    margin: 0,
    autoFirstPage: false,
    info: { Title: `Keytags (${serials.length})`, Author: "IACS Workshop Online Job Card Portal" },
  });
  serials.forEach((sr, i) => {
    const slot = i % 4;
    if (slot === 0) {
      doc.addPage();
      const W = doc.page.width;
      const H = doc.page.height;
      const top = (H - A6.h * 2) / 2;
      // Cut lines between the four tags (dashed, light grey).
      doc.save().dash(3, { space: 3 }).lineWidth(0.4).strokeColor("#999999");
      doc.moveTo(W / 2, 0).lineTo(W / 2, H).stroke();
      doc.moveTo(0, top + A6.h).lineTo(W, top + A6.h).stroke();
      doc.restore().undash();
    }
    const top = (doc.page.height - A6.h * 2) / 2;
    drawKeytag(doc, sr, (slot % 2) * A6.w, top + Math.floor(slot / 2) * A6.h);
  });
  doc.end();
  return doc;
}
