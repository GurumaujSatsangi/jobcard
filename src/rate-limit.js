// Rate limits shared by every portal process and kept across restarts.
//
// express-rate-limit's default store keeps counts in the memory of one
// process. On cPanel the portal is stopped after 5 minutes without visitors,
// so every count was lost then, and a slow guesser was never stopped. Here
// the counts live in MySQL (table rate_limits). If MySQL can't be reached the
// limiter falls back to memory for that moment (it never blocks a visitor
// because of its own failure).
//
// Keys are hashed before they are stored: no IP address or email ends up in
// rate_limits.
import crypto from "node:crypto";
import rateLimit, { MemoryStore } from "express-rate-limit";
import { plainQuery } from "./db.js";

let lastErrorLog = 0;
function logError(err) {
  if (Date.now() - lastErrorLog < 60_000) return;
  lastErrorLog = Date.now();
  console.error(`Rate limits: MySQL not available (${err.message}); counting in memory for now.`);
}

class MySqlStore {
  localKeys = false;
  prefix;

  constructor(name) {
    this.prefix = name;
    this.memory = new MemoryStore();
  }

  init(options) {
    this.windowMs = options.windowMs;
    this.memory.init(options);
  }

  hash(key) {
    return crypto.createHash("sha256").update(`${this.prefix}\0${key}`).digest("hex");
  }

  async increment(key) {
    const k = this.hash(key);
    try {
      // A new window starts once the old one has ended. (In ON DUPLICATE KEY
      // UPDATE, reset_at's IF sees the new hits: 1 means the window restarted.)
      await plainQuery(
        `INSERT INTO rate_limits (k, hits, reset_at) VALUES (?, 1, UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND)
         ON DUPLICATE KEY UPDATE
           hits = IF(reset_at <= UTC_TIMESTAMP(3), 1, hits + 1),
           reset_at = IF(hits = 1, VALUES(reset_at), reset_at)`,
        [k, this.windowMs * 1000],
      );
      const { rows: [r] } = await plainQuery(
        "SELECT hits, TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), reset_at) AS left_us FROM rate_limits WHERE k = ?",
        [k],
      );
      return { totalHits: Number(r?.hits ?? 1), resetTime: new Date(Date.now() + Math.max(0, Number(r?.left_us ?? 0)) / 1000) };
    } catch (err) {
      logError(err);
      return this.memory.increment(key);
    }
  }

  async decrement(key) {
    try {
      await plainQuery("UPDATE rate_limits SET hits = GREATEST(hits, 1) - 1 WHERE k = ? AND reset_at > UTC_TIMESTAMP(3)", [this.hash(key)]);
    } catch (err) {
      logError(err);
      await this.memory.decrement(key);
    }
  }

  async resetKey(key) {
    try {
      await plainQuery("DELETE FROM rate_limits WHERE k = ?", [this.hash(key)]);
    } catch (err) {
      logError(err);
    }
    await this.memory.resetKey(key);
  }
}

/**
 * A rate limiter whose counts are shared and survive restarts.
 * @param {string} name unique per limiter (it separates their counts)
 * @param {import("express-rate-limit").Options} options
 */
export function limiter(name, options) {
  return rateLimit({
    standardHeaders: "draft-8",
    legacyHeaders: false,
    ...options,
    store: new MySqlStore(name),
  });
}

/** The email typed on a sign-in form, for per-account limits. */
export const emailKey = (req) =>
  (typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 255) : "") || "(none)";

/** Delete counts whose window ended more than a day ago (run daily). */
export async function pruneRateLimits() {
  try {
    await plainQuery("DELETE FROM rate_limits WHERE reset_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY");
    await plainQuery("DELETE FROM request_keys WHERE created_at < UTC_TIMESTAMP(3) - INTERVAL 7 DAY");
  } catch (err) {
    if (err?.errno !== 1146) console.error("Pruning rate limits failed:", err.message);
  }
}
