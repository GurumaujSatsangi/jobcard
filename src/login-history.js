// Login monitoring: every sign-in, failed attempt, lockout, sign-out and
// forced sign-out is recorded in login_events with the IP address, browser /
// device, and approximate location (city, region, country, network) looked up
// from the IP. A successful sign-in from a city (or, when the location is
// unknown, an IP address) the account has never signed in from before is
// marked "new location".
//
// The location lookup runs after the response is sent, so it never slows
// sign-in down; results are kept in memory for 7 days per IP.
//
// .env: GEOIP_LOOKUP=false turns the location lookup off (IP addresses are
//       still recorded). Lookups send the visitor's IP address to ipwho.is
//       (fallback ipapi.co).
import net from "node:net";
import { query } from "./db.js";

export const EVENTS = {
  LOGIN: "Signed in",
  FAILED: "Wrong password / passcode",
  LOCKED: "Blocked: too many attempts",
  LOGOUT: "Signed out",
  REVOKED: "Signed out remotely",
  STOLEN: "Session ended: token reuse detected",
};

const ROLE_LABEL = { admin: "Admin", technician: "Technician", store: "Store" };
export const roleLabel = (r) => ROLE_LABEL[r] ?? r;

const cut = (v, n) => (v == null ? null : String(v).slice(0, n));

// ---------- client details ----------

/** The client's IP address (needs TRUST_PROXY=1 behind cPanel / a proxy). */
export function clientIp(req) {
  let ip = req.ip || req.socket?.remoteAddress || "";
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  return ip.slice(0, 45);
}

/** "Chrome 131 on Windows", "Safari on iPhone", ... from a User-Agent string. */
export function describeDevice(ua = "") {
  if (!ua) return "Unknown device";
  const os =
    /iPhone/.test(ua) ? "iPhone" :
    /iPad/.test(ua) ? "iPad" :
    /Android/.test(ua) ? (/Mobile/.test(ua) ? "Android phone" : "Android tablet") :
    /Windows NT/.test(ua) ? "Windows" :
    /Mac OS X|Macintosh/.test(ua) ? "Mac" :
    /CrOS/.test(ua) ? "ChromeOS" :
    /Linux/.test(ua) ? "Linux" : "Unknown OS";
  const m =
    /Edg(?:e|A|iOS)?\/(\d+)/.exec(ua) ? ["Edge", /Edg(?:e|A|iOS)?\/(\d+)/.exec(ua)[1]] :
    /OPR\/(\d+)/.exec(ua) ? ["Opera", /OPR\/(\d+)/.exec(ua)[1]] :
    /SamsungBrowser\/(\d+)/.exec(ua) ? ["Samsung Internet", /SamsungBrowser\/(\d+)/.exec(ua)[1]] :
    /Firefox\/(\d+)/.exec(ua) ? ["Firefox", /Firefox\/(\d+)/.exec(ua)[1]] :
    /CriOS\/(\d+)/.exec(ua) ? ["Chrome", /CriOS\/(\d+)/.exec(ua)[1]] :
    /Chrome\/(\d+)/.exec(ua) ? ["Chrome", /Chrome\/(\d+)/.exec(ua)[1]] :
    /Version\/(\d+).*Safari/.exec(ua) ? ["Safari", /Version\/(\d+)/.exec(ua)[1]] :
    /curl|wget|python|node|axios|okhttp|java/i.test(ua) ? ["Script / tool", ""] : ["Browser", ""];
  return `${m[0]}${m[1] ? ` ${m[1]}` : ""} on ${os}`;
}

// ---------- IP location ----------

function isPrivateIp(ip) {
  if (!net.isIP(ip)) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v = ip.toLowerCase();
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
}

const geoEnabled = () => process.env.GEOIP_LOOKUP?.trim().toLowerCase() !== "false";

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(4000), headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Recent lookups (per process), so the same IP isn't looked up again for a week.
const GEO_TTL_MS = 7 * 24 * 3600 * 1000;
const GEO_MAX = 2000;
const geoCache = new Map(); // ip -> { geo, exp }

/** { city, region, country, isp, lat, lon } or null. */
export async function lookupGeo(ip) {
  if (isPrivateIp(ip)) return { city: null, region: null, country: "Local network", isp: null, lat: null, lon: null };
  if (!geoEnabled()) return null;
  const hit = geoCache.get(ip);
  if (hit && hit.exp > Date.now()) return hit.geo;
  let geo = null;
  try {
    const j = await fetchJson(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,city,region,country,connection,latitude,longitude`);
    if (j.success) geo = { city: j.city, region: j.region, country: j.country, isp: j.connection?.isp || j.connection?.org || null, lat: j.latitude, lon: j.longitude };
  } catch { /* try the fallback */ }
  if (!geo) {
    try {
      const j = await fetchJson(`https://ipapi.co/${encodeURIComponent(ip)}/json/`);
      if (!j.error) geo = { city: j.city, region: j.region, country: j.country_name, isp: j.org || null, lat: j.latitude, lon: j.longitude };
    } catch { /* unknown */ }
  }
  if (geo) {
    geoCache.delete(ip);
    geoCache.set(ip, { geo, exp: Date.now() + GEO_TTL_MS });
    if (geoCache.size > GEO_MAX) geoCache.delete(geoCache.keys().next().value); // drop the oldest
  }
  return geo;
}

// ---------- recording ----------

/**
 * Record a login event. Never throws (monitoring must not break sign-in).
 * @param {object} e
 * @param {"admin"|"technician"|"store"} e.role
 * @param {keyof EVENTS} e.event
 * @param {import("express").Request} e.req
 * @param {{id:number,name?:string}} [e.account]
 * @param {string} [e.identifier]  the email typed (admin/store); never a password or passcode
 * @param {string} [e.sessionId]
 * @param {string} [e.detail]
 */
const lockedSeen = new Map(); // "role|ip" -> time; one "blocked" entry per IP per 15 minutes

export async function recordLoginEvent({ role, event, req, account, identifier, sessionId, detail }) {
  try {
    const ip = clientIp(req);
    if (event === "LOCKED") {
      const k = `${role}|${ip}`;
      if (Date.now() - (lockedSeen.get(k) ?? 0) < 15 * 60 * 1000) return;
      lockedSeen.set(k, Date.now());
      if (lockedSeen.size > 5000) lockedSeen.clear();
    }
    const ua = req.get("user-agent") ?? "";
    const { insertId } = await query(
      `INSERT INTO login_events (role, account_id, account_name, identifier, event, detail, session_id, ip, user_agent, device)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [role, account?.id ?? null, cut(account?.name, 255), cut(identifier, 255), event, cut(detail, 255),
        sessionId ?? null, ip, cut(ua, 300), cut(describeDevice(ua), 120)],
    );
    // Location after the response: never delays the sign-in.
    setImmediate(() => addLocation(insertId, ip, role, account?.id, event).catch(() => {}));
  } catch (err) {
    console.error("Login history: could not record event:", err.message);
  }
}

async function addLocation(id, ip, role, accountId, event) {
  const geo = await lookupGeo(ip);
  let isNew = 0;
  if (event === "LOGIN" && accountId) {
    // New location: no earlier successful sign-in of this account from the
    // same city + country (or from the same IP when the city is unknown).
    const sameCity = geo?.city && geo?.country;
    const { rows: [seen] } = await query(
      sameCity
        ? "SELECT 1 FROM login_events WHERE role = ? AND account_id = ? AND event = 'LOGIN' AND id < ? AND city = ? AND country = ? LIMIT 1"
        : "SELECT 1 FROM login_events WHERE role = ? AND account_id = ? AND event = 'LOGIN' AND id < ? AND ip = ? LIMIT 1",
      sameCity ? [role, accountId, id, geo.city, geo.country] : [role, accountId, id, ip],
    );
    const { rows: [first] } = await query(
      "SELECT 1 FROM login_events WHERE role = ? AND account_id = ? AND event = 'LOGIN' AND id < ? LIMIT 1", [role, accountId, id],
    );
    isNew = !seen && first ? 1 : 0; // the very first sign-in isn't flagged
  }
  await query(
    `UPDATE login_events SET city = ?, region = ?, country = ?, isp = ?, latitude = ?, longitude = ?, new_location = ? WHERE id = ?`,
    [cut(geo?.city, 100), cut(geo?.region, 100), cut(geo?.country, 100), cut(geo?.isp, 150),
      Number.isFinite(geo?.lat) ? geo.lat : null, Number.isFinite(geo?.lon) ? geo.lon : null, isNew, id],
  );
}

// ---------- reading ----------

const fmt = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "medium" }) : null);
const place = (r) => [r.city, r.region, r.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(", ") || null;

export const eventJson = (r) => ({
  id: r.id,
  at: fmt(r.created_at),
  role: r.role,
  roleLabel: roleLabel(r.role),
  user: r.account_name || r.identifier || (r.role === "technician" ? "Unknown passcode" : null),
  event: r.event,
  eventLabel: EVENTS[r.event] ?? r.event,
  ok: r.event === "LOGIN" || r.event === "LOGOUT",
  detail: r.detail,
  ip: r.ip,
  // new_location is set (0/1) once the location lookup has run.
  location: place(r) ?? (r.new_location === null ? "Looking up…" : "Unknown"),
  isp: r.isp,
  mapUrl: r.latitude != null && r.longitude != null ? `https://www.openstreetmap.org/?mlat=${r.latitude}&mlon=${r.longitude}#map=11/${r.latitude}/${r.longitude}` : null,
  device: r.device,
  userAgent: r.user_agent,
  newLocation: Boolean(r.new_location),
});

export const HISTORY_PAGE = 25;

/**
 * Login events, newest first.
 * @param {{ role?: string, accountId?: number, event?: string, q?: string, page?: number }} f
 */
export async function listLoginEvents(f = {}) {
  const where = [];
  const args = [];
  if (f.role) { where.push("role = ?"); args.push(f.role); }
  if (f.accountId) { where.push("account_id = ?"); args.push(f.accountId); }
  if (f.event === "failed") where.push("event IN ('FAILED','LOCKED','STOLEN')");
  else if (f.event === "new") where.push("new_location = 1");
  else if (f.event && EVENTS[f.event]) { where.push("event = ?"); args.push(f.event); }
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push("(account_name LIKE ? OR identifier LIKE ? OR ip LIKE ? OR city LIKE ? OR country LIKE ? OR device LIKE ?)");
    args.push(like, like, like, like, like, like);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const page = Math.max(1, Math.min(10000, Number(f.page) || 1));
  const { rows: [{ n }] } = await query(`SELECT COUNT(*) AS n FROM login_events ${whereSql}`, args);
  const { rows } = await query(
    `SELECT * FROM login_events ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...args, HISTORY_PAGE, (page - 1) * HISTORY_PAGE],
  );
  return { items: rows.map(eventJson), total: Number(n), page, pages: Math.max(1, Math.ceil(Number(n) / HISTORY_PAGE)) };
}

/** Short summary for the dashboard: last sign-in before this one, failed attempts since. */
export async function loginSummary(role, accountId, currentSid) {
  const { rows: [prev] } = await query(
    `SELECT * FROM login_events WHERE role = ? AND account_id = ? AND event = 'LOGIN' AND (session_id IS NULL OR session_id <> ?)
      ORDER BY id DESC LIMIT 1`,
    [role, accountId, currentSid ?? ""],
  );
  return { previous: prev ? eventJson(prev) : null };
}

/**
 * Delete login history older than LOGIN_HISTORY_DAYS (default 365). Runs at
 * start-up and once a day.
 */
export async function pruneLoginEvents() {
  const days = Math.max(30, Number(process.env.LOGIN_HISTORY_DAYS) || 365);
  try {
    await query("DELETE FROM login_events WHERE created_at < UTC_TIMESTAMP(3) - INTERVAL ? DAY", [days]);
  } catch (err) {
    console.error("Login history: clean-up failed:", err.message);
  }
  await pruneSessions();
}

/**
 * Delete sign-in sessions that ended (expired or signed out) more than 30
 * days ago, and vacation codes/sessions over a day old. Active sessions are
 * never touched. Runs with pruneLoginEvents.
 */
export async function pruneSessions() {
  try {
    for (const table of ["admin_sessions", "store_sessions", "technician_sessions"]) {
      await query(
        `DELETE FROM ${table}
          WHERE expires_at < UTC_TIMESTAMP(3) - INTERVAL 30 DAY
             OR (revoked_at IS NOT NULL AND revoked_at < UTC_TIMESTAMP(3) - INTERVAL 30 DAY)`,
      );
    }
    await query("DELETE FROM vacation_otps WHERE expires_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY");
    await query("DELETE FROM vacation_sessions WHERE expires_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY");
  } catch (err) {
    console.error("Session clean-up failed:", err.message);
  }
}
