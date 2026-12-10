import "dotenv/config";
import express from "express";
import path from "node:path";
import fs from "node:fs";
import cookieParser from "cookie-parser";
import compression from "compression";
import crypto from "node:crypto";
import { initDb } from "./db.js";
import { pruneLoginEvents } from "./login-history.js";
import { startTelegram, handleTelegramWebhook, WEBHOOK_PATH } from "./telegram.js";
import apiRouter, { UPLOAD_DIR } from "./routes/api.js";
import technicianRouter from "./routes/technician.js";
import adminRouter from "./routes/admin.js";
import storeRouter from "./routes/store.js";
import vacationRouter from "./routes/vacation.js";
import { SECTIONS, AC_ITEM_TYPES, HELPDESK, OFFICIAL_EMAIL_DOMAIN, REQUIRE_OFFICIAL_EMAIL, VIDEOS } from "./constants.js";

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
// Telegram bot updates by webhook (only used with TELEGRAM_MODE=webhook; see telegram.js).
app.post(WEBHOOK_PATH, handleTelegramWebhook);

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
app.locals.year = new Date().getFullYear();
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

app.use((err, req, res, _next) => {
  console.error(err);
  if (req.path.startsWith("/api")) {
    return res.status(500).json({ error: "Something went wrong. Please try again later." });
  }
  res.status(500).send("Something went wrong.");
});

await initDb();
pruneLoginEvents();
setInterval(pruneLoginEvents, 24 * 3600 * 1000).unref();
app.listen(PORT, () => console.log(`Job Card Portal running at http://localhost:${PORT}`));
startTelegram();
