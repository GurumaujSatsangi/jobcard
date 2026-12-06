// Printable job card receipt (one A4 page, black and white, light on ink),
// available once a technician is assigned. Layout follows the Workshop's
// paper job card: header with QR code, applicant details, assignment, AC /
// AMC details (AC section), materials required + materials issued (store),
// remarks, signatures, AMC inspection, gate pass and the indentor's sign-off.
// Generated on request; nothing is stored.
//
// Ink: no filled areas except the small logo and the QR code; thin rules and
// light grey writing lines; black text only where it matters.
import path from "node:path";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { sectionLabel } from "./constants.js";

const LOGO = path.resolve("public", "img", "receipt", "iacs-seal-bw.png"); // IACS seal, greyscale
const INK = "#000000";
const SOFT = "#4d4d4d";   // labels
const LINE = "#8c8c8c";   // rules
const WRITE = "#b3b3b3";  // hand-writing lines

const M = 40;                         // page margin
const fmtLong = (d) => (d ? new Date(d).toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "long", year: "numeric" }) : "—");
const fmtDay = (d) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC" }).replace(/\//g, ".") : "—");
const val = (v) => (v === null || v === undefined || String(v).trim() === "" ? "—" : String(v));

// Link in the QR code: the portal's status page for this ARN (or just the ARN).
function qrText(arn) {
  const base = process.env.APP_URL?.trim().replace(/\/+$/, "");
  return base ? `${base}/dashboard?arn=${encodeURIComponent(String(arn).replaceAll("/", "-"))}` : String(arn);
}

export function drawQr(doc, text, x, y, size) {
  const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
  const n = qr.modules.size;
  const cell = size / n;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.modules.get(r, c)) doc.rect(x + c * cell, y + r * cell, cell + 0.02, cell + 0.02);
    }
  }
  doc.fill(INK);
}

/**
 * @param {object} jc job_cards row joined with ac_units (ac_*), plus techs: the assigned technicians [{ name, mobile, phone }]
 * @returns PDFDocument stream
 */
export function jobCardPdf(jc) {
  const doc = new PDFDocument({
    size: "A4", // 595.28 x 841.89 pt
    margins: { top: M, bottom: 0, left: M, right: M }, // bottom 0: never break onto a 2nd page
    info: { Title: `Job Card ${jc.arn}`, Author: "IACS Workshop Online Job Card System" },
  });
  const W = doc.page.width;
  const H = doc.page.height;
  const CW = W - M * 2;
  const isAc = jc.section === "AC_REFRIGERATION";
  const hasAc = isAc && jc.crew_serial_number;

  const hline = (x1, x2, y, { w = 0.5, color = LINE, dash = null } = {}) => {
    doc.save().moveTo(x1, y).lineTo(x2, y).lineWidth(w).strokeColor(color);
    if (dash) doc.dash(dash.len, { space: dash.space });
    doc.stroke().restore();
  };
  const text = (s, x, y, o = {}) => {
    doc.font(o.font ?? "Helvetica").fontSize(o.size ?? 9).fillColor(o.color ?? INK)
      .text(s, x, y, { width: o.width, align: o.align ?? "left", lineBreak: o.lineBreak ?? true, characterSpacing: o.spacing ?? 0, height: o.height, ellipsis: o.ellipsis });
  };

  // ---------------- header ----------------
  let y = 30;
  try { doc.image(LOGO, (W - 44) / 2, y, { width: 44 }); } catch { /* logo missing: carry on */ }
  const qrSize = 58;
  drawQr(doc, qrText(jc.arn), W - M - qrSize, y - 2, qrSize);
  text(jc.arn, W - M - qrSize - 20, y + qrSize + 1, { size: 6.2, width: qrSize + 20, align: "center", color: SOFT });

  y += 51;
  text("Indian Association for the Cultivation of Science", M, y, { size: 13.5, font: "Helvetica-Bold", width: CW, align: "center" });
  y += 18;
  text("Engineering Workshop  ·  Online Job Card System", M, y, { size: 9, color: SOFT, width: CW, align: "center" });
  y += 17;
  hline(M, W - M, y, { w: 1.3, color: INK });
  hline(M, W - M, y + 2.6, { w: 0.4, color: INK });
  y += 10;
  text(sectionLabel(jc.section).toUpperCase(), M, y, { size: 9, font: "Helvetica-Bold", width: CW, align: "center", spacing: 1 });
  y += 14;
  text(`Application Reference Number: ${jc.arn}`, M, y, { size: 14.5, font: "Helvetica-Bold", width: CW, align: "center" });
  y += 20;
  text(`JOB CARD  ·  Date of Application: ${fmtLong(jc.created_at)}`, M, y, { size: 7.6, color: SOFT, width: CW, align: "center", spacing: 0.4 });
  y += 11;

  // ---------------- section heading ----------------
  const heading = (label) => {
    y += 4;
    text(label.toUpperCase(), M, y, { size: 7.4, font: "Helvetica-Bold", spacing: 1.1 });
    y += 10;
    hline(M, W - M, y, { w: 0.6, color: INK });
    y += 6;
  };

  // A row of fields in a 3-column grid; span = number of columns used.
  const COL = CW / 3;
  const fieldRow = (fields) => {
    let x = M;
    let tallest = 0;
    for (const f of fields) {
      const w = COL * (f.span ?? 1) - 10;
      text(f.label, x, y, { size: 7, color: SOFT, width: w });
      const v = val(f.value);
      doc.font(f.bold ? "Helvetica-Bold" : "Helvetica").fontSize(9.4);
      const maxH = (f.maxLines ?? 2) * 11.5; // long values are cut with "…" so the page never overflows
      // minLines keeps room on the page even for a short value (e.g. Glass Blowing work details).
      const vh = Math.max(Math.min(doc.heightOfString(v, { width: w }), maxH), (f.minLines ?? 0) * 11.5);
      text(v, x, y + 9.5, { size: 9.4, font: f.bold ? "Helvetica-Bold" : "Helvetica", width: w, height: maxH, ellipsis: true });
      tallest = Math.max(tallest, 9.5 + vh);
      x += COL * (f.span ?? 1);
    }
    y += tallest + 7;
  };

  // ---------------- applicant ----------------
  heading("Applicant details");
  fieldRow([
    { label: "Name of Indentor", value: `${jc.first_name} ${jc.last_name}`, bold: true },
    { label: "Email", value: jc.email },
    { label: "Contact Number (Extension)", value: jc.contact_number },
  ]);
  fieldRow([
    { label: hasAc ? "Faculty / Staff / In-charge" : "Faculty / Guide / Lab In-Charge", value: hasAc ? jc.ac_in_charge : jc.lab_in_charge },
    { label: "School / Department / Section / Unit", value: jc.department },
    { label: hasAc ? "Room No." : "Room / Lab No.", value: hasAc ? jc.ac_room_number : jc.room_number },
  ]);
  fieldRow([
    // Glass Blowing work is described in detail (sizes, quantities), so it gets more room.
    { label: "Details of Work", value: jc.description, span: hasAc ? 2 : 3, ...(jc.section === "GLASS_BLOWING" ? { maxLines: 12, minLines: 8 } : { maxLines: 3 }) },
    ...(hasAc ? [{ label: "CREW Serial Number", value: jc.crew_serial_number, bold: true }] : []),
  ]);

  // ---------------- assignment ----------------
  heading("Assignment");
  // All assigned technicians, with their extension if they have one (no mobile numbers on receipts).
  const techs = jc.techs?.length ? jc.techs : jc.technician_name ? [{ name: jc.technician_name, phone: jc.technician_phone }] : [];
  const techLine = (t) => `${t.name}${t.phone ? ` (Ext. ${t.phone})` : ""}`;
  const techNames = techs.length ? techs.map(techLine).join(";  ") : "—";
  text(techs.length > 1 ? "Assigned to (technicians)" : "Assigned to", M, y, { size: 7, color: SOFT });
  // Up to two lines for several technicians.
  const twoLines = techs.length > 1;
  text(techNames, M, y + 9.5, { size: 9.4, font: "Helvetica-Bold", width: COL * 2 - 10, height: twoLines ? 23 : 11.5, ellipsis: true });
  text("Assigned Date", M + COL * 2, y, { size: 7, color: SOFT });
  text(fmtLong(jc.assigned_at), M + COL * 2, y + 9.5, { size: 9.4, width: COL - 10 });
  if (twoLines) {
    doc.font("Helvetica-Bold").fontSize(9.4);
    y += doc.heightOfString(techNames, { width: COL * 2 - 10 }) > 12 ? 12 : 0;
  }
  y += 24;

  // ---------------- AC / AMC ----------------
  if (hasAc) {
    heading("Air conditioner");
    const cols = [
      ["AMC", val(jc.ac_amc).toUpperCase(), 0.12],
      ["Brand", jc.ac_brand, 0.18],
      ["AMC Work Order No.", jc.ac_amc_work_order_no, 0.36],
      ["AMC Start Date", fmtDay(jc.ac_amc_start_date), 0.17],
      ["AMC End Date", fmtDay(jc.ac_amc_end_date), 0.17],
    ];
    let x = M;
    let tallest = 0;
    for (const [label, value, f] of cols) {
      const w = f * CW - 8;
      text(label, x, y, { size: 7, color: SOFT, width: w });
      doc.font("Helvetica-Bold").fontSize(8.8);
      const v = val(value);
      const vh = Math.min(doc.heightOfString(v, { width: w }), 22);
      text(v, x, y + 9.5, { size: 8.8, font: "Helvetica-Bold", width: w, height: 22, ellipsis: true });
      tallest = Math.max(tallest, 9.5 + vh);
      x += f * CW;
    }
    y += tallest + 8;
  }

  // ---------------- materials ----------------
  heading("Materials");
  const leftW = CW * 0.42;
  const rightX = M + CW * 0.47;
  const rightW = W - M - rightX;
  const mTop = y;

  // Left: materials required (written by the technician).
  text("Materials Required", M, y, { size: 8.6, font: "Helvetica-Bold" });
  text("(to be filled by the technician)", M, y + 11, { size: 6.8, color: SOFT });
  for (let i = 0; i < 6; i++) hline(M, M + leftW, y + 34 + i * 18, { w: 0.5, color: WRITE });

  // Right: materials issued (store).
  text("Materials Issued", rightX, y, { size: 8.6, font: "Helvetica-Bold" });
  text("(for store use only)", rightX, y + 11, { size: 6.8, color: SOFT });
  const cNo = rightX, cCode = rightX + 14, cQty = cCode + rightW * 0.36, cSlip = cQty + rightW * 0.16, cNa = W - M - 34;
  const th = y + 24;
  text("Item Code", cCode, th, { size: 6.8, color: SOFT });
  text("Qty.", cQty, th, { size: 6.8, color: SOFT });
  text("MR Slip No.", cSlip, th, { size: 6.8, color: SOFT });
  text("Not in\nstock", cNa - 2, th - 4, { size: 6, color: SOFT, width: 36, align: "center" });
  for (let i = 0; i < 5; i++) {
    const ry = th + 11 + i * 18;
    text(`${i + 1}.`, cNo, ry + 6, { size: 8 });
    hline(cCode, cQty - 6, ry + 15, { color: WRITE });
    hline(cQty, cSlip - 6, ry + 15, { color: WRITE });
    hline(cSlip, cNa - 8, ry + 15, { color: WRITE });
    doc.save().rect(cNa + 11, ry + 5, 9, 9).lineWidth(0.6).strokeColor(INK).stroke().restore();
  }
  y = Math.max(mTop + 34 + 5 * 18, th + 11 + 5 * 18) + 6;
  // Store sign-off under the issued table.
  hline(rightX, rightX + rightW * 0.55, y + 16, { w: 0.6, color: INK });
  text("Signature of Store In-charge", rightX, y + 19, { size: 7, color: SOFT, width: rightW * 0.55, align: "center" });
  text("Date:", rightX + rightW * 0.6, y + 8, { size: 7.5, color: SOFT, lineBreak: false });
  hline(rightX + rightW * 0.6 + 22, W - M, y + 16, { w: 0.6, color: INK });
  y += 30;

  // ---------------- sign-off ----------------
  heading("Remarks");
  // Signature lines; pushed towards the bottom of the page when there is room.
  const signTop = Math.max(y + 24, H - (isAc ? 170 : 128)); // the AC sign-off block is taller
  // Ruled lines for remarks in the space above the signatures.
  for (let ly = y + 14; ly <= signTop - 30; ly += 18) hline(M, W - M, ly, { color: WRITE });
  const sigs = isAc
    ? ["Signature of Technician", "Signature of In-charge\nAMC / Internal AC Section", "Signature of T.O. – Electrical"]
    : ["Signature of Technician", "Signature of Section In-charge"];
  const sw = CW / sigs.length;
  sigs.forEach((label, i) => {
    const x = M + i * sw;
    hline(x + 10, x + sw - 10, signTop, { w: 0.6, color: INK });
    text(label, x + 6, signTop + 4, { size: 7.4, color: SOFT, width: sw - 12, align: "center" });
  });
  y = signTop + 30;

  if (isAc) {
    // Left: gate pass. Right: AMC inspection statement + signature.
    const half = CW / 2;
    text("Gate Pass (if issued)", M, y, { size: 8, font: "Helvetica-Bold" });
    text("Gate Pass No.:", M, y + 20, { size: 8, color: SOFT, lineBreak: false });
    hline(M + 62, M + half - 24, y + 28, { color: WRITE });
    text("Service performed by AMC staff was found to be correct, and all replaced parts are genuine and certified.",
      M + half, y, { size: 7.6, width: half, color: SOFT });
    text("Inspected by AC Section, Workshop.", M + half, y + 21, { size: 7.8, font: "Helvetica-Bold", width: half });
    text("Signature:", M + half, y + 40, { size: 7.6, color: SOFT, lineBreak: false });
    hline(M + half + 40, W - M, y + 48, { w: 0.6, color: INK });
    y += 58;
  } else {
    text("Gate Pass No. (if issued):", M, y, { size: 8, color: SOFT, lineBreak: false });
    hline(M + 104, M + CW / 2 - 24, y + 8, { color: WRITE });
    y += 26;
  }

  // Indentor's confirmation.
  hline(M, W - M, y, { w: 0.4, color: LINE, dash: { len: 2, space: 2 } });
  y += 8;
  text("Work done successfully.", M, y + 6, { size: 8.6, font: "Helvetica-Bold", lineBreak: false });
  text("Signature of Indentor", M + CW * 0.36, y + 18, { size: 7.4, color: SOFT, width: CW * 0.34, align: "center" });
  hline(M + CW * 0.36, M + CW * 0.70, y + 15, { w: 0.6, color: INK });
  text("Date", M + CW * 0.76, y + 18, { size: 7.4, color: SOFT, width: CW * 0.24, align: "center" });
  hline(M + CW * 0.76, W - M, y + 15, { w: 0.6, color: INK });

  // Footer.
  doc.page.margins.bottom = 0;
  const generated = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
  text(`${jc.arn}  ·  Generated on ${generated}  ·  Engineering Workshop, IACS, Kolkata`, M, H - 22, { size: 6.4, color: SOFT, width: CW, align: "center", lineBreak: false });

  doc.end();
  return doc;
}
