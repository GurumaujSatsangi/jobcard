// "Login activity" API for the admin, technician and store dashboards:
// the signed-in user's devices (active sessions, with sign-out), their own
// login history, and for admins the history and devices of every user.
//
// Mounted behind each role's require* middleware, e.g.
//   router.use("/api/login-activity", loginActivityRouter(adminAuth, { all: { admin, technician, store } }))
import { Router } from "express";
import { query } from "../db.js";
import { listLoginEvents, loginSummary, describeDevice, roleLabel, lookupGeo } from "../login-history.js";

const fmt = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : null);
const SID_RE = /^[0-9a-f-]{36}$/;
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const text = (v, max = 100) => (typeof v === "string" ? v.trim().slice(0, max) : "");

const sessionJson = (s) => ({ ...s, signedInAt: fmt(s.signedInAt), lastActiveAt: fmt(s.lastActiveAt), expiresAt: fmt(s.expiresAt) });

// Adds "location" (city, region, country) to each item with an ip (lookups are cached in Redis).
async function withLocations(list) {
  const ips = [...new Set(list.map((x) => x.ip).filter(Boolean))].slice(0, 60);
  const geo = new Map(await Promise.all(ips.map(async (ip) => [ip, await lookupGeo(ip).catch(() => null)])));
  return list.map((x) => {
    const g = geo.get(x.ip);
    const place = g ? [g.city, g.region, g.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(", ") : "";
    return { ...x, location: place || null, isp: g?.isp ?? null };
  });
}

// Session tables of each role, for the admin's "all devices" list.
const SESSION_TABLES = {
  admin: { table: "admin_sessions", key: "admin_id", accounts: "admin_accounts" },
  technician: { table: "technician_sessions", key: "technician_id", accounts: "technician_accounts" },
  store: { table: "store_sessions", key: "store_id", accounts: "store_accounts" },
};

/**
 * @param {object} auth   the role's createSessionAuth() result
 * @param {{ all?: Record<string, object> }} [opts]  all: every role's auth (admin only)
 */
export function loginActivityRouter(auth, opts = {}) {
  const router = Router();
  const me = (req) => req[auth.role];

  // Summary + devices + first page of the user's own history.
  router.get("/", asyncRoute(async (req, res) => {
    const account = me(req);
    const [summary, sessions, history] = await Promise.all([
      loginSummary(auth.role, account.id, account.sid),
      auth.listSessions(account.id, account.sid),
      listLoginEvents({ role: auth.role, accountId: account.id, page: 1 }),
    ]);
    res.json({ summary, sessions: await withLocations(sessions.map(sessionJson)), history, canSeeAll: Boolean(opts.all) });
  }));

  router.get("/history", asyncRoute(async (req, res) => {
    const account = me(req);
    res.json(await listLoginEvents({ role: auth.role, accountId: account.id, event: text(req.query.event, 16), page: req.query.page }));
  }));

  router.post("/sessions/:sid/revoke", asyncRoute(async (req, res) => {
    const account = me(req);
    const sid = req.params.sid;
    if (!SID_RE.test(sid)) return res.status(400).json({ error: "Unknown session." });
    if (sid === account.sid) return res.status(400).json({ error: "This is the device you are using. Use Sign out instead." });
    const ok = await auth.revokeSession(req, account.id, sid, account.name);
    res.status(ok ? 200 : 404).json(ok ? { ok: true } : { error: "That device is already signed out." });
  }));

  router.post("/sessions/revoke-others", asyncRoute(async (req, res) => {
    const account = me(req);
    const sessions = await auth.listSessions(account.id, account.sid);
    let n = 0;
    for (const s of sessions) if (!s.current && (await auth.revokeSession(req, account.id, s.id, account.name))) n++;
    res.json({ ok: true, signedOut: n });
  }));

  if (opts.all) {
    // Every user's login history (filters: role, event, q).
    router.get("/all", asyncRoute(async (req, res) => {
      const role = Object.hasOwn(SESSION_TABLES, req.query.role) ? req.query.role : "";
      res.json(await listLoginEvents({ role, event: text(req.query.event, 16), q: text(req.query.q, 80), page: req.query.page }));
    }));

    // Every signed-in device of every user.
    router.get("/all/sessions", asyncRoute(async (_req, res) => {
      const out = [];
      for (const [role, t] of Object.entries(SESSION_TABLES)) {
        const { rows } = await query(
          `SELECT s.id, s.${t.key} AS account_id, a.name, s.created_at, s.last_used_at, s.user_agent, s.ip
             FROM ${t.table} s JOIN ${t.accounts} a ON a.id = s.${t.key}
            WHERE s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP(3) AND a.active = 1
            ORDER BY s.last_used_at DESC LIMIT 200`,
        );
        for (const r of rows) {
          out.push({
            role, roleLabel: roleLabel(role), sid: r.id, accountId: r.account_id, user: r.name,
            device: describeDevice(r.user_agent ?? ""), ip: r.ip,
            signedInAt: fmt(r.created_at), lastActiveAt: fmt(r.last_used_at), lastActiveTs: new Date(r.last_used_at).getTime(),
          });
        }
      }
      out.sort((a, b) => b.lastActiveTs - a.lastActiveTs);
      res.json(await withLocations(out));
    }));

    // Sign out any user's device.
    router.post("/all/sessions/:role/:sid/revoke", asyncRoute(async (req, res) => {
      const target = opts.all[req.params.role];
      if (!target || !SID_RE.test(req.params.sid)) return res.status(400).json({ error: "Unknown session." });
      if (req.params.role === auth.role && req.params.sid === me(req).sid) {
        return res.status(400).json({ error: "This is the device you are using. Use Sign out instead." });
      }
      const { table, key } = SESSION_TABLES[req.params.role];
      const { rows: [s] } = await query(`SELECT ${key} AS account_id FROM ${table} WHERE id = ?`, [req.params.sid]);
      const ok = s && (await target.revokeSession(req, s.account_id, req.params.sid, `admin ${me(req).name}`));
      res.status(ok ? 200 : 404).json(ok ? { ok: true } : { error: "That device is already signed out." });
    }));
  }

  return router;
}
