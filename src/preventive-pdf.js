// Printable preventive service receipt (one landscape A4 page, black and white,
// light on ink). Layout follows the Workshop's template: header with the IACS
// seal, reference and QR code, then three columns:
//   1. indentor, equipment & AMC details
//   2. assignment, materials required & store use
//   3. service checklist (dry / wet) & sign-off
// Generated on request; nothing is stored.
import path from "node:path";
import PDFDocument from "pdfkit";
import { drawQr } from "./jobcard-pdf.js";
import { PS_WORK_ORDER } from "./constants.js";

const IMG = (f) => path.resolve("public", "img", "receipt", f);
const INK = "#000000";
const SOFT = "#555555";   // labels
const LINE = "#9a9a9a";   // panel borders and rules
const WRITE = "#b3b3b3";  // hand-writing lines

const M = 30; // page margin
const fmtLong = (d) => (d ? new Date(d).toLocaleDateString("en-US", { timeZone: "Asia/Kolkata", day: "numeric", month: "long", year: "numeric" }) : "");
const fmtDay = (d) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC" }).replace(/\//g, ".") : "—");
const val = (v) => (v === null || v === undefined || String(v).trim() === "" ? "—" : String(v));
// Imported technician names carry a mobile number ("NAME-Firm, M 98xxxxxxxx"); receipts don't show mobiles.
const noMobile = (s) => String(s ?? "").replace(/,?\s*M\.?\s*:?\s*\+?\d[\d\s-]{8,}\d\s*$/i, "").trim();

const DRY = [
  "Air Filter Cleaning.", "Indoor Evaporator Coil Dry Cleaning.", "Blower Fan Cleaning.",
  "Outdoor Condenser Coil Dry Cleaning.", "Outdoor Fan Cleaning.", "Electrical Connections & PCB Checking.",
  "Capacitor Checking.", "Compressor & Fan Motor Checking.", "Refrigerant Leakage Inspection.",
  "Voltage & Running Current Checking.",
];
const WET = [
  "Air Filter Water Washing.", "Indoor Evaporator Coil Washing.", "Blower Fan Washing.", "Drain Tray Cleaning.",
  "Drain Pipe Flushing & Cleaning.", "Outdoor Condenser Coil Water Jet Cleaning.", "Outdoor Unit Washing.",
  "Indoor & Outdoor Unit Body Cleaning.", "Water Leakage Checking.", "Final Cooling Performance Testing.",
];

/**
 * @param {object} ps preventive_services row joined with ac_units (ac_*) and the technician's extension (tech_phone)
 * @returns PDFDocument stream
 */
export function preventivePdf(ps) {
  const doc = new PDFDocument({
    size: "A4", layout: "landscape", // 841.89 x 595.28 pt
    margins: { top: M, bottom: 0, left: M, right: M }, // bottom 0: never break onto a 2nd page
    info: { Title: `Preventive Service ${ps.ref}`, Author: "IACS Workshop Online Job Card System" },
  });
  const W = doc.page.width;
  const H = doc.page.height;

  const hline = (x1, x2, y, { w = 0.5, color = LINE } = {}) => {
    doc.save().moveTo(x1, y).lineTo(x2, y).lineWidth(w).strokeColor(color).stroke().restore();
  };
  const box = (x, y, w, h, { r = 0, color = LINE, lw = 0.6 } = {}) => {
    doc.save();
    (r ? doc.roundedRect(x, y, w, h, r) : doc.rect(x, y, w, h)).lineWidth(lw).strokeColor(color).stroke();
    doc.restore();
  };
  const text = (s, x, y, o = {}) => {
    doc.font(o.font ?? "Helvetica").fontSize(o.size ?? 9).fillColor(o.color ?? INK)
      .text(s, x, y, { width: o.width, align: o.align ?? "left", lineBreak: o.lineBreak ?? true, height: o.height, ellipsis: o.ellipsis, lineGap: o.lineGap ?? 0 });
  };
  const img = (f, x, y, o) => { try { doc.image(IMG(f), x, y, o); } catch { /* image missing: carry on */ } };

  // ---------------- header ----------------
  const leftW = 250;
  img("iacs-seal-bw.png", M + (leftW - 46) / 2, 22, { width: 46 });
  img("hi-iacs.png", M + (leftW - 150) / 2, 74, { width: 150 });
  text("Indian Association for the Cultivation of Science", M, 86, { size: 8.6, width: leftW, align: "center" });

  const midX = M + leftW + 10;
  const midW = W - M - 110 - midX;
  text("Workshop Online Job Card System", midX, 24, { size: 8.6, width: midW, align: "center" });
  img("hi-system.png", midX + (midW - 104) / 2, 35, { width: 104 });
  text(`Application Reference Number: ${ps.ref}`, midX, 52, { size: 11.5, font: "Helvetica-Bold", width: midW, align: "center" });
  text(`Preventive Service ${ps.service_type}`, midX, 67, { size: 9.5, font: "Helvetica-Bold", width: midW, align: "center" });
  if (PS_WORK_ORDER) text(`(Under AMC work order No. ${PS_WORK_ORDER})`, midX, 82, { size: 7.2, color: SOFT, width: midW, align: "center" });

  const qrSize = 64;
  drawQr(doc, ps.ref, W - M - qrSize - 8, 20, qrSize);
  text(ps.ref, W - M - qrSize - 28, 20 + qrSize + 2, { size: 6.4, font: "Helvetica-Bold", width: qrSize + 40, align: "center" });

  const top = 108;
  hline(M, W - M, top, { w: 1, color: INK });

  // ---------------- three panels ----------------
  const gap = 12;
  const PW = (W - M * 2 - gap * 2) / 3;
  const PT = top + 9;
  const PH = H - PT - 18;
  const pad = 9;
  const panel = (i, title) => {
    const x = M + i * (PW + gap);
    box(x, PT, PW, PH, { r: 6 });
    text(title, x + pad, PT + 7, { size: 8, font: "Helvetica-Bold" });
    hline(x, x + PW, PT + 21, { color: LINE });
    return { x: x + pad, w: PW - pad * 2, y: PT + 28 };
  };

  // Label + value field; returns the next y.
  const field = (label, value, x, y, w, { size = 10, rule = true } = {}) => {
    text(label, x, y, { size: 6.6, color: SOFT, width: w });
    text(val(value), x, y + 8.5, { size, font: "Helvetica-Bold", width: w, height: size * 2.4, ellipsis: true });
    doc.font("Helvetica-Bold").fontSize(size);
    const h = Math.min(doc.heightOfString(val(value), { width: w }), size * 2.4);
    const ny = y + 8.5 + h + 5;
    if (rule) hline(x, x + w, ny, { w: 0.4, color: WRITE });
    return ny + 6;
  };

  // 1. Indentor, equipment & AMC details
  {
    const p = panel(0, "INDENTOR, EQUIPMENT & AMC DETAILS");
    let y = p.y;
    const serial = String(ps.crew_serial_number ?? "").split("/").pop();
    y = field("Name of Indentor", ps.requester_name, p.x, y, p.w);
    y = field("Email ID", ps.requester_email, p.x, y, p.w);
    y = field("Extension Number", ps.requester_contact, p.x, y, p.w);
    y = field("School / Department / Section / Unit", ps.requester_department, p.x, y, p.w);
    y = field("Serial Number", serial, p.x, y, p.w);
    y = field("Faculty / Staff / In-charge", ps.ac_in_charge, p.x, y, p.w);
    y = field("School", ps.ac_school, p.x, y, p.w);
    y = field("Room No.", ps.ac_room_number, p.x, y, p.w);
    y = field("Brand", ps.ac_brand, p.x, y, p.w);
    const c3 = p.w / 3;
    const ys = [
      field("AMC", val(ps.ac_amc).toUpperCase(), p.x, y, c3 - 6, { rule: false }),
      field("AMC Start Date", fmtDay(ps.ac_amc_start_date), p.x + c3, y, c3 - 6, { rule: false }),
      field("AMC End Date", fmtDay(ps.ac_amc_end_date), p.x + c3 * 2, y, c3 - 6, { rule: false }),
    ];
    y = Math.max(...ys) - 6;
    hline(p.x, p.x + p.w, y, { w: 0.4, color: WRITE });
    field("AMC Work Order No.", ps.ac_amc_work_order_no, p.x, y + 6, p.w, { size: 9.4, rule: false });
  }

  // Grid table helper: cols = [{ title, w }], rows drawn as empty cells.
  const table = (x, y, cols, { headH, rowH, rows, cell }) => {
    const w = cols.reduce((s, c) => s + c.w, 0);
    box(x, y, w, headH + rowH * rows, { color: INK, lw: 0.5 });
    let cx = x;
    cols.forEach((c, i) => {
      if (i) doc.save().moveTo(cx, y).lineTo(cx, y + headH + rowH * rows).lineWidth(0.5).strokeColor(INK).stroke().restore();
      doc.font("Helvetica-Bold").fontSize(6.6);
      const th = doc.heightOfString(c.title, { width: c.w - 4, align: "center" });
      text(c.title, cx + 2, y + (headH - th) / 2, { size: 6.6, font: "Helvetica-Bold", width: c.w - 4, align: "center" });
      cx += c.w;
    });
    for (let r = 0; r < rows; r++) {
      const ry = y + headH + r * rowH;
      hline(x, x + w, ry, { w: 0.5, color: INK });
      text(String(r + 1), x + 4, ry + (rowH - 7) / 2, { size: 7.4 });
      cell?.(r, ry);
    }
    return y + headH + rowH * rows;
  };
  const checkbox = (x, y, s = 7.5) => box(x, y, s, s, { color: INK, lw: 0.6 });
  const signLine = (x, y, w, label, o = {}) => {
    hline(x, x + w, y, { w: 0.6, color: INK });
    text(label, x, y + 3, { size: 6.8, font: "Helvetica-Bold", color: SOFT, width: w, ...o });
  };

  // 2. Assignment, materials & store use
  {
    const p = panel(1, "ASSIGNMENT, MATERIALS & STORE USE");
    let y = p.y;
    text("Assigned To", p.x, y, { size: 6.6, color: SOFT });
    text(val(noMobile(ps.technician_name)), p.x, y + 8.5, { size: 10.5, font: "Helvetica-Bold", width: p.w, height: 26, ellipsis: true });
    y += 34;
    const c3 = p.w / 3;
    text("Phone Number", p.x, y, { size: 6.6, color: SOFT });
    text(val(ps.tech_phone || ps.technician_phone), p.x, y + 8.5, { size: 10, font: "Helvetica-Bold", width: c3 - 6 });
    text("Assigned Date", p.x + c3, y, { size: 6.6, color: SOFT });
    text(fmtLong(ps.assigned_at) || "—", p.x + c3, y + 8.5, { size: 9.4, font: "Helvetica-Bold", width: c3 + 10 });
    text("Completion Date", p.x + c3 * 2 + 10, y, { size: 6.6, color: SOFT });
    text(fmtLong(ps.closed_at), p.x + c3 * 2 + 10, y + 8.5, { size: 9.4, font: "Helvetica-Bold", width: c3 - 10 });
    y += 26;
    hline(p.x, p.x + p.w, y, { w: 0.4, color: WRITE });
    y += 7;

    text("Materials Required:", p.x, y, { size: 8, font: "Helvetica-Bold" });
    y += 12;
    const gw = 66, qw = 30, nw = 14;
    y = table(p.x, y, [
      { title: "#", w: nw }, { title: "Materials Required", w: p.w - nw - qw - gw }, { title: "Qty.", w: qw }, { title: "Gate pass required for repairing", w: gw },
    ], {
      headH: 20, rowH: 17, rows: 5,
      cell: (r, ry) => text("YES  /  NO", p.x + p.w - gw, ry + 5, { size: 7, color: SOFT, width: gw, align: "center" }),
    });
    signLine(p.x, y + 22, p.w * 0.5, "Signature of Technician");
    y += 40;

    text("FOR STORE USE ONLY.", p.x, y, { size: 8, font: "Helvetica-Bold" });
    y += 12;
    const naW = 42, sw = 52, qw2 = 30;
    y = table(p.x, y, [
      { title: "#", w: nw }, { title: "Item Code", w: p.w - nw - qw2 - sw - naW }, { title: "Qty.", w: qw2 }, { title: "MR Slip No.", w: sw }, { title: "Item Not Available in stock", w: naW },
    ], {
      headH: 24, rowH: 15, rows: 5,
      cell: (r, ry) => checkbox(p.x + p.w - naW / 2 - 4, ry + 3.8),
    });
    const sy = PT + PH - 22;
    signLine(p.x, sy, p.w * 0.5, "Signature of Store In-charge");
    text("Date:", p.x + p.w * 0.56, sy + 3, { size: 6.8, font: "Helvetica-Bold", color: SOFT, lineBreak: false });
    hline(p.x + p.w * 0.56, p.x + p.w, sy, { w: 0.6, color: INK });
  }

  // 3. Service checklist & sign-off
  {
    const p = panel(2, "SERVICE CHECKLIST & SIGN-OFF");
    let y = p.y;
    const half = (p.w - 6) / 2;
    const rowH = 18.5;
    const list = (title, items, x) => {
      box(x, y, half, 13 + items.length * rowH, { color: INK, lw: 0.5 });
      text(title, x + 4, y + 3.5, { size: 7, font: "Helvetica-Bold" });
      hline(x, x + half, y + 13, { w: 0.5, color: INK });
      items.forEach((it, i) => {
        const ry = y + 13 + i * rowH;
        if (i) hline(x, x + half, ry, { w: 0.4, color: WRITE });
        checkbox(x + 4, ry + 5.5, 7);
        doc.font("Helvetica").fontSize(6.6);
        const th = doc.heightOfString(it, { width: half - 18 });
        text(it, x + 15, ry + (rowH - th) / 2 + 0.5, { size: 6.6, width: half - 18 });
      });
    };
    list("DRY SERVICE", DRY, p.x);
    list("WET SERVICE", WET, p.x + half + 6);
    y += 13 + DRY.length * rowH + 30;

    signLine(p.x, y, half, "Technical Officer-Electrical\nSection");
    signLine(p.x + half + 6, y, half, "Inspected by AC Section\nWorkshop");
    y += 22;
    text("The service performed by AMC staff was found to be correct, and all replaced parts are genuine and certified.",
      p.x, y, { size: 6.8, font: "Helvetica-Oblique", color: SOFT, width: p.w });
    y += 40;
    signLine(p.x, y, half, "Signature of Incharge - AMC /\nInternal AC Section");
    signLine(p.x + half + 6, y, half, "Signature of T.O. - Electrical");
    y += 26;
    text("If Gate Pass Issued, GATE PASS NO.:", p.x, y, { size: 7, color: SOFT, lineBreak: false });
    hline(p.x + 128, p.x + p.w, y + 8, { w: 0.6, color: INK });
    y += 18;
    text("Work Done Successfully / Remarks (if any):", p.x, y, { size: 7, color: SOFT });
    const sy = PT + PH - 22;
    for (let ly = y + 20; ly <= sy - 18; ly += 15) hline(p.x, p.x + p.w, ly, { w: 0.4, color: WRITE });
    signLine(p.x, sy, half, "Signature of Indentor");
  }

  // Footer.
  const generated = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
  text(`${ps.ref}  ·  Generated on ${generated}  ·  Engineering Workshop, IACS, Kolkata`, M, H - 13, { size: 6, color: SOFT, width: W - M * 2, align: "center", lineBreak: false });

  doc.end();
  return doc;
}
