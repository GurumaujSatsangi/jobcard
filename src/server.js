import "dotenv/config";
import express from "express";
import path from "node:path";
import fs from "node:fs";
import cookieParser from "cookie-parser";
import compression from "compression";
import crypto from "node:crypto";
import { initDb, pool, plainQuery } from "./db.js";
import { cacheStats } from "./cache.js";
import { pruneLoginEvents } from "./login-history.js";
import { pruneRateLimits, limiter } from "./rate-limit.js";
import { startOutbox, outboxStats, pruneOutbox, mailConfigured } from "./mailer.js";
import { startTelegram, handleTelegramWebhook, WEBHOOK_PATH, telegramConfigured, telegramHealth } from "./telegram.js";
import apiRouter, { UPLOAD_DIR } from "./routes/api.js";
import technicianRouter from "./routes/technician.js";
import adminRouter from "./routes/admin.js";
import storeRouter from "./routes/store.js";
import vacationRouter from "./routes/vacation.js";
import { SECTIONS, AC_ITEM_TYPES, HELPDESK, OFFICIAL_EMAIL_DOMAIN, REQUIRE_OFFICIAL_EMAIL, VIDEOS } from "./constants.js";

// Every log line starts with the time (stderr.log on cPanel has none).
for (const level of ["log", "info", "warn", "error"]) {
  const write = console[level].bind(console);
  console[level] = (...args) => write(new Date().toISOString(), ...args);
}
process.on("unhandledRejection", (err) => console.error("Unhandled promise rejection:", err));
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception, stopping:", err);
  process.exit(1);
});

const app = express();
const PORT = Number(process.env.PORT || 3000);

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// req.ip (rate limiting, login history) must be the visitor's address. On
// cPanel the app sits behind LiteSpeed on the same machine, so by default
// X-Forwarded-For is trusted only when the request comes from this machine
// ("loopback"); a visitor can't fake it. Behind a proxy on another machine
// set TRUST_PROXY (e.g. 1 = one proxy hop).
app.set("trust proxy", process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY : "loopback");
app.disable("x-powered-by");

app.set("view engine", "ejs");
app.set("views", path.resolve("views"));

app.use((_req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
  });
  next();
});
// Compress scripts, styles and vendor files (usually 70-80% smaller).
// Pages and JSON are left to the web server: on cPanel, LiteSpeed's firewall
// reads the pages the app sends and refused the (compressed) admin dashboard
// with a blank 403. LiteSpeed compresses them itself after checking them.
// Set COMPRESS_ALL=true to compress everything when not behind such a server.
const compress = compression();
if (process.env.COMPRESS_ALL === "true") app.use(compress);
else app.use(["/js", "/css", "/vendor"], compress);

// Key for signed cookies (one-time flash messages), derived from JWT_SECRET.
const cookieSecret = crypto.createHmac("sha256", process.env.JWT_SECRET ?? "").update("cookie-signing").digest("hex");
app.use(cookieParser(cookieSecret));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Until the database is ready (see the end of this file) pages that need it
// answer "starting up" instead of failing; the home page and files work.
let ready = false;
const whenReady = (req, res, next) => {
  if (ready) return next();
  res.set("Retry-After", "30");
  if (req.path.includes("/api/") || req.originalUrl.startsWith("/api") || req.method !== "GET") {
    return res.status(503).json({ error: "The portal is starting up. Please try again in a minute." });
  }
  res.status(503).type("html").send(simplePage("The portal is starting up", "Please try again in a minute."));
};

// Telegram bot updates by webhook (only used with TELEGRAM_MODE=webhook; see telegram.js).
app.post(WEBHOOK_PATH, whenReady, handleTelegramWebhook);

// Static files and browser caching:
// - The portal's own scripts and styles (/js, /css) change with every update,
//   so browsers keep them but check with the server before each use ("no-cache"
//   + ETag: an unchanged file costs a tiny "304 Not Modified", never a stale copy).
// - Images and the libraries under /vendor only change when the portal is
//   updated to a new library version, so browsers keep them for a week
//   without asking.
const WEEK = 7 * 24 * 3600 * 1000;
const revalidate = { setHeaders: (res) => res.set("Cache-Control", "no-cache") };
const keepAWeek = { maxAge: WEEK };
app.use("/js", express.static(path.resolve("public/js"), revalidate));
app.use("/css", express.static(path.resolve("public/css"), revalidate));
app.use(express.static(path.resolve("public"), keepAWeek));
app.use("/vendor/bootstrap", express.static(path.resolve("node_modules/bootstrap/dist"), keepAWeek));
app.use("/vendor/bootstrap-icons", express.static(path.resolve("node_modules/bootstrap-icons/font"), keepAWeek));
// QR code reader for "Scan QR" on the job card form.
app.use("/vendor/jsqr", express.static(path.resolve("node_modules/jsqr/dist"), keepAWeek));
app.use("/vendor/driver", express.static(path.resolve("node_modules/driver.js/dist"), keepAWeek));

app.locals.SECTIONS = SECTIONS;
app.locals.AC_ITEM_TYPES = AC_ITEM_TYPES;
app.locals.HELPDESK = HELPDESK;
app.locals.OFFICIAL_EMAIL_DOMAIN = OFFICIAL_EMAIL_DOMAIN;
app.locals.REQUIRE_OFFICIAL_EMAIL = REQUIRE_OFFICIAL_EMAIL;
Object.defineProperty(app.locals, "year", { enumerable: true, get: () => new Date().getFullYear() });
app.locals.VIDEOS = VIDEOS;

// Home page (hero, statistics, videos, about). Old status links (/?arn=...)
// from emails and printed job cards go to the dashboard, which opens the status.
app.get("/", (req, res) => {
  const arn = typeof req.query.arn === "string" ? req.query.arn : "";
  if (/^[A-Za-z0-9/-]{4,32}$/.test(arn)) return res.redirect(`/dashboard?arn=${encodeURIComponent(arn)}`);
  res.render("home", { title: "Online Job Card Portal" });
});
// New job card + check status.
app.get("/dashboard", (_req, res) => res.render("dashboard", { title: "Online Job Card Portal" }));

// Health check for monitoring: is the database reachable, and are email and
// Telegram working? 200 when all is well, 503 otherwise. No personal data.
const healthLimiter = limiter("health", { windowMs: 60 * 1000, limit: 30, message: { status: "busy" } });
app.get("/healthz", healthLimiter, async (_req, res) => {
  res.set("Cache-Control", "no-store");
  const out = { status: ready ? "ok" : "starting", time: new Date().toISOString(), uptimeSeconds: Math.round(process.uptime()) };
  try {
    await plainQuery("SELECT 1");
    out.database = "ok";
  } catch (err) {
    out.database = "down";
    out.status = "down";
  }
  const cache = cacheStats();
  out.cache = { enabled: cache.enabled, working: cache.ready && !cache.suspended, memoryMb: cache.memoryMb };
  if (mailConfigured()) {
    try { out.email = await outboxStats(); } catch { out.email = { outbox: "unavailable" }; }
    if (out.email.failed) out.status = out.status === "ok" ? "degraded" : out.status;
  } else {
    out.email = "not set up";
  }
  out.telegram = telegramConfigured() ? { ...telegramHealth } : "not set up";
  res.status(out.status === "ok" || out.status === "degraded" ? 200 : 503).json(out);
});

app.use(["/api", "/technician", "/admin", "/store", "/vacation"], whenReady);
app.use("/api", apiRouter);
app.use("/technician", technicianRouter);
app.use("/admin", adminRouter);
app.use("/store", storeRouter);
app.use("/vacation", vacationRouter);

// Unknown addresses: API calls get a 404 JSON answer (a redirect would hand
// scripts an HTML page they can't read); pages go back to the home page.
app.use((req, res) => {
  if (req.path.includes("/api/")) return res.status(404).json({ error: "Not found. If the portal was just updated, reload the page." });
  res.redirect("/");
});

// Last error handler. Errors meant for the user (err.expose: wrong input,
// "the system is busy", a too-large upload) keep their status and message;
// anything else is logged and shown as a general error.
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function simplePage(heading, message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(heading)}</title></head><body style="font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 20px;color:#212529">
<h1 style="font-size:1.4rem;color:#041353">${esc(heading)}</h1><p>${esc(message)}</p><p><a href="/">Go to the home page</a></p></body></html>`;
}
app.use((err, req, res, _next) => {
  const status = err.expose && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error(`${req.method} ${req.originalUrl}:`, err);
  // The response had already started (e.g. a PDF that failed half-way): end it.
  if (res.headersSent) return res.destroy();
  const message = status < 500 || err.expose ? err.message : "Something went wrong. Please try again later.";
  if (req.originalUrl.startsWith("/api") || req.originalUrl.includes("/api/") || !req.accepts("html")) {
    return res.status(status).json({ error: message });
  }
  res.status(status).type("html").send(simplePage(status >= 500 ? "Something went wrong" : "That didn't work", message));
});

// ---------- start and stop ----------

const server = app.listen(PORT, () => console.log(`Job Card Portal running at http://localhost:${PORT}`));

// The database may be down while the portal starts (e.g. MySQL restarting).
// Keep trying, waiting a little longer each time, instead of exiting.
async function startUp() {
  for (let attempt = 1; ; attempt++) {
    try {
      await initDb();
      break;
    } catch (err) {
      const wait = [2, 5, 10, 20, 30][attempt - 1] ?? 60;
      console.error(`Database not ready (try ${attempt}): ${err.message}. Trying again in ${wait} s.`);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
  ready = true;
  const prune = () => Promise.allSettled([pruneLoginEvents(), pruneRateLimits(), pruneOutbox()]);
  prune();
  setInterval(prune, 24 * 3600 * 1000).unref();
  startOutbox();
  startTelegram();
}
startUp();

// Stopping (a deploy, or cPanel stopping an idle portal): finish the requests
// in progress (up to 10 s), then close the database connections.
let stopping = false;
function stop(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: finishing open requests, then stopping.`);
  setTimeout(() => process.exit(0), 10_000).unref();
  server.close(() => pool.end().catch(() => {}).finally(() => process.exit(0)));
  server.closeIdleConnections?.();
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
