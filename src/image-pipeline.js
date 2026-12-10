// Image processing for uploads.
//
//   compressImage(file)            photos attached to job cards and purchases: fix
//                                  rotation, shrink to at most 2000 px, re-encode as
//                                  JPEG under ~400 KB.
//   compressReceipt(file)          technicians' receipt photos: greyscale, at most
//                                  1000 px, under RECEIPT_MAX_KB (default 50 KB).
//                                  Smaller than that the writing can't be read.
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
// Largest photo accepted, in pixels (a 50-megapixel phone camera fits). The
// decoded image takes 4 bytes a pixel in memory, so this caps one photo at
// about 200 MB; larger ones are refused instead of exhausting the memory.
const MAX_PIXELS = 52e6;
const SHARP_SECONDS = 20;             // give up on one image after this
const RECEIPT_BYTES = Math.max(10, Number(process.env.RECEIPT_MAX_KB) || 50) * 1024;

// One image at a time across the whole process: two large photos decoded at
// once could need twice the memory. Others wait their turn (each job is
// time-limited, so the wait is too).
let queue = Promise.resolve();
function oneAtATime(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

const open = (input) => sharp(input, { failOn: "error", limitInputPixels: MAX_PIXELS }).timeout({ seconds: SHARP_SECONDS });

/** A clear message for photos that are too large to process. */
export const tooLargeMessage = (err) =>
  /pixel limit/i.test(err?.message ?? "") ? "The photo is too large (too many pixels). Please take it again with the phone camera's normal setting." : null;

// ---------- compression ----------

/**
 * Re-encode an uploaded image in place (as .jpg). Returns the new file details.
 * @param {{path: string, filename: string, originalname: string}} file multer file
 */
export function compressImage(file) {
  return encode(file, { maxSide: MAX_SIDE, minSide: 1200, step: 400, target: TARGET_BYTES, qualities: [82, 74, 66, 58] });
}

/** Receipt photos: greyscale and small, still readable on screen. */
export function compressReceipt(file) {
  return encode(file, { maxSide: 1000, minSide: 700, step: 150, target: RECEIPT_BYTES, qualities: [60, 50, 42, 35, 28], grey: true });
}

const encode = (file, opts) => oneAtATime(async () => {
  const { maxSide, minSide, step, target: maxBytes, qualities, grey = false } = opts;
  const input = await fs.promises.readFile(file.path);
  let side = maxSide;
  let out;
  for (;;) {
    let base = open(input)
      .rotate() // apply the phone's EXIF orientation
      .resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" });
    if (grey) base = base.greyscale().toColourspace("b-w"); // one channel: smaller file
    for (const quality of qualities) {
      out = await base.clone().jpeg({ quality, mozjpeg: true, chromaSubsampling: "4:2:0" }).toBuffer();
      if (out.length <= maxBytes) break;
    }
    if (out.length <= maxBytes || side <= minSide) break;
    side -= step; // still too big: make it a little smaller and try again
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
});

// ---------- photo quality ----------

/** Sharpness / brightness / contrast of a photo (on a 1000 px greyscale copy). */
export async function measurePhoto(buffer) {
  const meta = await open(buffer).rotate().metadata();
  const w = meta.autoOrient?.width ?? meta.width;
  const h = meta.autoOrient?.height ?? meta.height;
  const grey = await open(buffer).rotate().resize({ width: 1000, height: 1000, fit: "inside" }).greyscale().toBuffer();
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
// The text reader takes 100-200 MB of memory. It is started on first use and
// stopped again after OCR_IDLE_MINUTES without receipts.
const OCR_SECONDS = 30;       // per receipt (all rotations); after that the ARN check is skipped
const OCR_IDLE_MINUTES = 10;
let workerPromise = null;
let idleTimer = null;
function getWorker() {
  workerPromise ??= createWorker("eng", 1, { langPath: LANG_DIR, gzip: true, cacheMethod: "none" })
    .catch((err) => { workerPromise = null; throw err; });
  return workerPromise;
}
function stopWorker() {
  const w = workerPromise;
  workerPromise = null;
  w?.then((worker) => worker.terminate()).catch(() => {});
}
function stopWhenIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(stopWorker, OCR_IDLE_MINUTES * 60_000);
  idleTimer.unref?.();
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

// Reads the ARNs on the photo, giving up after OCR_SECONDS (the reader is
// then restarted, so a stuck read doesn't hold up the next receipt).
async function readArns(buffer) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no result after ${OCR_SECONDS} s`)), OCR_SECONDS * 1000);
  });
  try {
    return await Promise.race([readArnsNow(buffer), timeout]);
  } catch (err) {
    if (/no result after/.test(err.message)) stopWorker();
    throw err;
  } finally {
    clearTimeout(timer);
    stopWhenIdle();
  }
}

async function readArnsNow(buffer) {
  const worker = await getWorker();
  const tried = [];
  for (const angle of [0, 90, 270, 180]) { // the page may be photographed sideways
    const img = await open(buffer).rotate().rotate(angle)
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
export const checkReceiptPhoto = (filePath, opts) => oneAtATime(() => checkReceiptNow(filePath, opts));

async function checkReceiptNow(filePath, { arn, checkArn = true }) {
  let buffer;
  try {
    buffer = await fs.promises.readFile(filePath);
    const problem = qualityProblem(await measurePhoto(buffer));
    if (problem) return problem;
  } catch (err) {
    return tooLargeMessage(err) ?? "The photo could not be read. Take it again (JPG or PNG).";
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
