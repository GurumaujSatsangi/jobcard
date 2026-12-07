import "dotenv/config";
import express from "express";
import path from "node:path";
import fs from "node:fs";
import cookieParser from "cookie-parser";
import crypto from "node:crypto";
import { initDb } from "./db.js";
import { startTelegram, telegramWebhookSetup, handleTelegramWebhook, WEBHOOK_PATH } from "./telegram.js";
import apiRouter, { UPLOAD_DIR } from "./routes/api.js";
import technicianRouter from "./routes/technician.js";
import adminRouter from "./routes/admin.js";
import storeRouter from "./routes/store.js";
import vacationRouter from "./routes/vacation.js";
import { SECTIONS, AC_ITEM_TYPES, HELPDESK, OFFICIAL_EMAIL_DOMAIN, REQUIRE_OFFICIAL_EMAIL, VIDEOS } from "./constants.js";

const app = express();
const PORT = Number(process.env.PORT || 3000);

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Set TRUST_PROXY=1 when running behind nginx / a load balancer so req.ip and
// rate limiting use the real client address.
if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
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
// Key for signed cookies (one-time flash messages), derived from JWT_SECRET.
const cookieSecret = crypto.createHmac("sha256", process.env.JWT_SECRET ?? "").update("cookie-signing").digest("hex");
app.use(cookieParser(cookieSecret));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.resolve("public")));
app.use("/vendor/bootstrap", express.static(path.resolve("node_modules/bootstrap/dist")));
app.use("/vendor/bootstrap-icons", express.static(path.resolve("node_modules/bootstrap-icons/font")));
// QR code reader for "Scan QR" on the job card form.
app.use("/vendor/jsqr", express.static(path.resolve("node_modules/jsqr/dist")));
app.use("/vendor/driver", express.static(path.resolve("node_modules/driver.js/dist")));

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


// Telegram bot updates (webhook), and registering the webhook on the live site.
app.post(WEBHOOK_PATH, handleTelegramWebhook);
app.use(telegramWebhookSetup);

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
app.listen(PORT, () => console.log(`Job Card Portal running at http://localhost:${PORT}`));
startTelegram();
