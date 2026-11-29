// Image processing for uploads.
//
//   compressImage(file)            every uploaded photo: fix rotation, shrink to at
//                                  most 2000 px, re-encode as JPEG under ~400 KB.
//   checkReceiptPhoto(file, opts)  technician receipts: is the photo usable (sharp,
//                                  bright enough, not blank), and does the ARN
//                                  printed on it match the job being closed?
//
// PDFs are left as they are. Everything runs on the server (sharp for images,
// tesseract.js for reading text); nothing is sent anywhere.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import sharp from "sharp";
import { createWorker } from "tesseract.js";

sharp.cache(false);
sharp.concurrency(1); // shared hosting: keep memory use low

export const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_SIDE = 2000;                // px; plenty to read a printed A4 page
const TARGET_BYTES = 400 * 1024;      // re-encode until under this

// ---------- compression ----------

/**
 * Re-encode an uploaded image in place (as .jpg). Returns the new file details.
 * @param {{path: string, filename: string, originalname: string}} file multer file
 */
export async function compressImage(file) {
  const input = await fs.promises.readFile(file.path);
  let side = MAX_SIDE;
  let out;
  for (;;) {
    const base = sharp(input, { failOn: "error", limitInputPixels: 80e6 })
      .rotate() // apply the phone's EXIF orientation
      .resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" });
    for (const quality of [82, 74, 66, 58]) {
      out = await base.clone().jpeg({ quality, mozjpeg: true, chromaSubsampling: "4:2:0" }).toBuffer();
      if (out.length <= TARGET_BYTES) break;
    }
    if (out.length <= TARGET_BYTES || side <= 1200) break;
    side -= 400; // still too big: make it a little smaller and try again
  }
  const filename = file.filename.replace(/\.[^.]*$/, "") + ".jpg";
  const target = path.join(path.dirname(file.path), filename);
  await fs.promises.writeFile(target, out);
  if (path.resolve(target) !== path.resolve(file.path)) await fs.promises.unlink(file.path).catch(() => {});
  return {
    path: target,
    filename,
    originalname: file.originalname.replace(/\.[^.]*$/, "") + ".jpg",
    mimetype: "image/jpeg",
    size: out.length,
  };
}

// ---------- photo quality ----------

/** Sharpness / brightness / contrast of a photo (on a 1000 px greyscale copy). */
export async function measurePhoto(buffer) {
  const meta = await sharp(buffer).rotate().metadata();
  const w = meta.autoOrient?.width ?? meta.width;
  const h = meta.autoOrient?.height ?? meta.height;
  const grey = await sharp(buffer).rotate().resize({ width: 1000, height: 1000, fit: "inside" }).greyscale().toBuffer();
  const { channels: [g] } = await sharp(grey).stats();
  // Laplacian: strong edges in sharp photos, weak in blurry ones. Offset 128 keeps negative values.
  const lap = await sharp(grey).convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0], offset: 128 }).stats();
  return { width: w, height: h, brightness: g.mean, contrast: g.stdev, sharpness: lap.channels[0].stdev ** 2 };
}

// Deliberately lenient, so only clearly unusable photos are refused here; a
// photo too blurry to read is caught when the ARN can't be read from it.
// (White paper is bright, so brightness only has a lower limit; a blank or
// washed-out photo shows up as almost no contrast.)
const LIMITS = { minSide: 700, minBrightness: 45, minContrast: 10, minSharpness: 40 };

function qualityProblem(m) {
  if (Math.min(m.width, m.height) < LIMITS.minSide) return "The photo is too small. Take it again closer to the receipt.";
  if (m.brightness < LIMITS.minBrightness) return "The photo is too dark. Take it again in better light.";
  if (m.contrast < LIMITS.minContrast) {
    return "The receipt can't be seen in the photo (it looks blank or washed out). Take it again so the whole page is visible.";
  }
  if (m.sharpness < LIMITS.minSharpness) return "The photo is blurry. Hold the phone steady and take it again.";
  return null;
}

// ---------- reading the ARN ----------

const require = createRequire(import.meta.url);
const LANG_DIR = path.dirname(require.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"));
let workerPromise = null;
function getWorker() {
  workerPromise ??= createWorker("eng", 1, { langPath: LANG_DIR, gzip: true, cacheMethod: "none" })
    .catch((err) => { workerPromise = null; throw err; });
  return workerPromise;
}

// OCR often confuses these with digits.
const toDigits = (s) => s.replace(/[OQD]/g, "0").replace(/[IL|!]/g, "1").replace(/Z/g, "2").replace(/S/g, "5").replace(/B/g, "8").replace(/G/g, "6");
const D = "[0-9OQDILZSBG|!]";
const SEP = "[/|\\\\1IL]?";
const PATTERNS = [
  // WS/AC/P/04441 (preventive service), WS/AC/0000001, WS/ELEC/0000001 ...
  { re: new RegExp(`W[S5]${SEP}(AC${SEP}P|AC|GB|ELEC|MECH|EPABX)${SEP}(${D}{5,7})`, "g"),
    make: (m) => { const p = m[1].startsWith("AC") && m[1].length > 2 ? "AC/P" : m[1]; const n = toDigits(m[2]); return p === "AC/P" ? `WS/AC/P/${n.slice(0, 5)}` : `WS/${p}/${n.slice(0, 7)}`; } },
  // Older ARNs: JC2026000001, PS2026000001
  { re: new RegExp(`(JC|PS)(${D}{10})`, "g"), make: (m) => `${m[1]}${toDigits(m[2])}` },
];

/** All ARN-like codes found in OCR text, normalised. */
export function findArns(text) {
  const compact = String(text).toUpperCase().replace(/[\\]/g, "/").replace(/\s+/g, "");
  const found = new Set();
  for (const { re, make } of PATTERNS) for (const m of compact.matchAll(re)) found.add(make(m));
  return [...found];
}

async function readArns(buffer) {
  const worker = await getWorker();
  const tried = [];
  for (const angle of [0, 90, 270, 180]) { // the page may be photographed sideways
    const img = await sharp(buffer).rotate().rotate(angle)
      .resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true })
      .greyscale().normalise().sharpen().png().toBuffer();
    const { data } = await worker.recognize(img);
    const arns = findArns(data.text);
    tried.push(...arns);
    if (arns.length) return arns;
  }
  return tried;
}

/**
 * Check a technician's receipt photo before it closes a job.
 * @returns {Promise<string|null>} a message for the technician if it is refused, else null
 */
export async function checkReceiptPhoto(filePath, { arn, checkArn = true }) {
  let buffer;
  try {
    buffer = await fs.promises.readFile(filePath);
    const problem = qualityProblem(await measurePhoto(buffer));
    if (problem) return problem;
  } catch {
    return "The photo could not be read. Take it again (JPG or PNG).";
  }
  if (!checkArn) return null;
  let arns;
  try {
    arns = await readArns(buffer);
  } catch (err) {
    console.error("Receipt OCR failed:", err.message);
    return null; // don't block the technician if the reader itself fails
  }
  if (arns.includes(arn)) return null;
  const other = arns.find((a) => a !== arn);
  if (other) return `This receipt is for ${other}, not ${arn}. Upload the signed receipt of ${arn}.`;
  return `The ARN ${arn} could not be read on the receipt. Take the photo again so the whole receipt is flat, in focus and the ARN at the top is clearly visible.`;
}
