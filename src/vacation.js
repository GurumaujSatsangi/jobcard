// Vacation mode: an admin creates a temporary link for one email address and a
// date range. The link (/vacation/<token>) shows all job cards (every section)
// submitted in that range, from the start date until the end date (Indian
// time), and then expires by itself. Opening it needs a one-time code sent to
// that email; a verified visitor gets a one-hour session.
import crypto from "node:crypto";
import { query } from "./db.js";

export const OTP_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;
export const SESSION_MINUTES = 60;

const IST_OFFSET_MIN = 330; // UTC+05:30

// "2026-12-06" -> the UTC instant of 00:00 IST that day (+ days).
export function istDayStart(day, plusDays = 0) {
  const [y, m, d] = String(day).slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + plusDays) - IST_OFFSET_MIN * 60_000);
}

// Today's date in India as "YYYY-MM-DD".
export const todayIst = () => new Date(Date.now() + IST_OFFSET_MIN * 60_000).toISOString().slice(0, 10);

// mysql2 may return DATE columns as strings or Date objects.
export const dayString = (v) => (v instanceof Date
  ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`
  : String(v).slice(0, 10));

export const fmtDayLong = (day) => istDayStart(day).toLocaleDateString("en-IN", {
  timeZone: "Asia/Kolkata", day: "2-digit", month: "long", year: "numeric",
});

/** SCHEDULED (before the start date), ACTIVE, EXPIRED (after the end date) or REVOKED. */
export function vacationState(v, now = new Date()) {
  if (v.revoked_at) return "REVOKED";
  if (now < istDayStart(dayString(v.start_date))) return "SCHEDULED";
  if (now >= istDayStart(dayString(v.end_date), 1)) return "EXPIRED";
  return "ACTIVE";
}

export const newToken = () => crypto.randomBytes(32).toString("base64url"); // 43 characters

// One-way hash for OTPs and session tokens (keyed, so a leaked table is useless).
const key = () => crypto.createHmac("sha256", process.env.JWT_SECRET ?? "").update("vacation-mode").digest();
export const secretHash = (v) => crypto.createHmac("sha256", key()).update(String(v)).digest("hex");

export function vacationLink(token, req) {
  const base = process.env.APP_URL?.trim().replace(/\/+$/, "") || `${req.protocol}://${req.get("host")}`;
  return `${base}/vacation/${token}`;
}

export async function findVacation(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const { rows: [v] } = await query("SELECT * FROM vacations WHERE token = ?", [token]);
  return v ?? null;
}
