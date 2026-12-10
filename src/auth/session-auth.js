// Shared login sessions for technicians and admins.
//
// - On sign-in a DB session row is created and two httpOnly, SameSite=Strict
//   cookies are set:
//     access   short-lived JWT (15 min) carrying { sub, sid }, audience = role
//     refresh  "<sessionId>.<random>" (7 days), stored only as a SHA-256 hash
// - Every protected request verifies the access JWT and that its session is
//   still active. When the access token has expired the refresh token is used
//   to mint a new pair (rotation). Presenting an old refresh token outside a
//   short grace window is treated as theft and revokes the session.
// - Each role has its own cookies, JWT audience and session table, so a
//   technician token can never be used as an admin token.
// - Session checks read the session row from MySQL (one primary-key lookup).
// - One session per account: signing in ends the account's other sessions
//   (end_reason 'REPLACED'). The old device is sent to the sign-in page with
//   a message saying the account signed in on another device.
// - Sign-ins, sign-outs, remote sign-outs and stolen-token detections are
//   recorded in the login history (login-history.js).
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { query, withTransaction } from "../db.js";
import { recordLoginEvent, clientIp, describeDevice } from "../login-history.js";

export const REPLACED_MESSAGE = "You were signed out because your account was signed in on another device.";

const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ROTATION_GRACE_MS = 30 * 1000; // tolerate parallel requests racing a rotation
const ISSUER = "iacs-jobcard";

const isProd = process.env.NODE_ENV === "production";

export function requireSecret(name) {
  const v = process.env[name];
  if (!v || v.length < 32) throw new Error(`${name} must be set in .env (at least 32 characters).`);
  return v;
}
const JWT_SECRET = requireSecret("JWT_SECRET");

export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const newRefreshSecret = () => crypto.randomBytes(32).toString("base64url");
const SID_RE = /^[0-9a-f-]{36}$/;

/**
 * @param {object} o
 * @param {string} o.role            JWT audience, e.g. "technician" or "admin"
 * @param {string} o.accountTable    e.g. "technician_accounts"
 * @param {string} o.sessionTable    e.g. "technician_sessions"
 * @param {string} o.accountKey      session column holding the account id
 * @param {string[]} o.columns       account columns to load (besides id)
 * @param {string} o.accessCookie
 * @param {string} o.refreshCookie
 * @param {string} o.basePath        URL prefix the refresh cookie is limited to
 */
export function createSessionAuth(o) {
  const cookieBase = { httpOnly: true, secure: isProd, sameSite: "strict" };
  const accessOpts = { ...cookieBase, path: "/", maxAge: ACCESS_TTL_SEC * 1000 };
  const refreshOpts = { ...cookieBase, path: o.basePath, maxAge: REFRESH_TTL_MS };

  const setCookies = (res, access, refresh) => {
    res.cookie(o.accessCookie, access, accessOpts);
    if (refresh) res.cookie(o.refreshCookie, refresh, refreshOpts);
  };
  const clearCookies = (res) => {
    res.clearCookie(o.accessCookie, { ...cookieBase, path: "/" });
    res.clearCookie(o.refreshCookie, { ...cookieBase, path: o.basePath });
  };

  const signAccess = (accountId, sid) =>
    jwt.sign({ sid }, JWT_SECRET, {
      subject: String(accountId),
      expiresIn: ACCESS_TTL_SEC,
      issuer: ISSUER,
      audience: o.role,
      algorithm: "HS256",
    });

  const cols = o.columns.map((c) => `a.${c}`).join(", ");
  const sessionSql = `SELECT s.*, a.id AS account_id, a.active AS account_active, ${cols}
         FROM ${o.sessionTable} s
         JOIN ${o.accountTable} a ON a.id = s.${o.accountKey}
        WHERE s.id = ?`;
  // The session row, if it is still usable. A session ended by a sign-in on
  // another device marks the request, so the old device can be told why.
  async function loadActiveSession(sid, accountId, req) {
    if (!SID_RE.test(sid ?? "")) return null;
    const row = (await query(sessionSql, [sid])).rows[0] ?? null;
    if (!row) return null;
    if (accountId && Number(row.account_id) !== Number(accountId)) return null;
    if (row.revoked_at && row.end_reason === "REPLACED" && req) req.sessionEndedMessage = REPLACED_MESSAGE;
    if (row.revoked_at || !row.account_active || new Date(row.expires_at).getTime() <= Date.now()) return null;
    return row;
  }

  // "Signed in on another device" notice, carried to the sign-in page in a
  // short-lived signed cookie (API calls are answered with 401 and the page
  // then opens the sign-in page itself).
  const ENDED_COOKIE = `jc_${o.role}_ended`;
  const endedOpts = { ...cookieBase, path: o.basePath, signed: true };
  const noteEnded = (req, res) => {
    if (req.sessionEndedMessage) res.cookie(ENDED_COOKIE, "replaced", { ...endedOpts, maxAge: 10 * 60 * 1000 });
  };
  /** The message to show on the sign-in page (once), or null. */
  function endedNotice(req, res) {
    const noted = req.signedCookies?.[ENDED_COOKIE];
    if (noted) res.clearCookie(ENDED_COOKIE, endedOpts);
    return noted === "replaced" || req.sessionEndedMessage ? REPLACED_MESSAGE : null;
  }

  // Login history entry for this role.
  const record = (req, event, account, extra = {}) =>
    recordLoginEvent({ role: o.role, event, req, account, ...extra });

  const toAccount = (row) => {
    const acc = { id: Number(row.account_id), sid: row.id };
    for (const c of o.columns) acc[c] = row[c];
    return acc;
  };

  // Signs the account in on this device and ends its sessions everywhere else.
  // The account row is locked, so two sign-ins at the same moment can't both
  // keep a session.
  async function startSession(res, account, req) {
    const sid = crypto.randomUUID();
    const secret = newRefreshSecret();
    const replaced = await withTransaction(async (tx) => {
      await tx.query(`SELECT id FROM ${o.accountTable} WHERE id = ? FOR UPDATE`, [account.id]);
      const { rows } = await tx.query(
        `SELECT id FROM ${o.sessionTable}
          WHERE ${o.accountKey} = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP(3)`,
        [account.id],
      );
      if (rows.length) {
        await tx.query(
          `UPDATE ${o.sessionTable} SET revoked_at = UTC_TIMESTAMP(3), end_reason = 'REPLACED' WHERE id IN (?)`,
          [rows.map((r) => r.id)],
        );
      }
      await tx.query(
        `INSERT INTO ${o.sessionTable} (id, ${o.accountKey}, refresh_hash, expires_at, user_agent, ip)
         VALUES (?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ? SECOND, ?, ?)`,
        [sid, account.id, sha256(secret), Math.round(REFRESH_TTL_MS / 1000), req.get("user-agent")?.slice(0, 300) ?? null, clientIp(req)],
      );
      return rows.map((r) => r.id);
    });
    setCookies(res, signAccess(account.id, sid), `${sid}.${secret}`);
    res.clearCookie(ENDED_COOKIE, endedOpts);
    await record(req, "LOGIN", account, { sessionId: sid });
    for (const old of replaced) {
      await record(req, "REVOKED", account, { sessionId: old, detail: "Signed in on another device" });
    }
    return sid;
  }

  function sessionIdFromCookies(req) {
    const at = req.cookies?.[o.accessCookie];
    if (at) {
      const decoded = jwt.decode(at);
      if (decoded?.sid && decoded.aud === o.role) return decoded.sid;
    }
    const sid = req.cookies?.[o.refreshCookie]?.split(".")[0];
    return SID_RE.test(sid ?? "") ? sid : null;
  }

  async function endSession(req, res) {
    const sid = sessionIdFromCookies(req);
    if (sid) {
      const { rows: [row] } = await query(sessionSql, [sid]);
      const ended = await query(`UPDATE ${o.sessionTable} SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ? AND revoked_at IS NULL`, [sid]);
      if (row && ended.rowCount) await record(req, "LOGOUT", { id: row.account_id, name: row.name }, { sessionId: sid });
    }
    clearCookies(res);
  }

  // Signed-in devices of an account (active sessions), newest first.
  async function listSessions(accountId, currentSid) {
    const { rows } = await query(
      `SELECT id, created_at, last_used_at, expires_at, user_agent, ip FROM ${o.sessionTable}
        WHERE ${o.accountKey} = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP(3)
        ORDER BY last_used_at DESC LIMIT 50`,
      [accountId],
    );
    return rows.map((r) => ({
      id: r.id,
      current: r.id === currentSid,
      device: describeDevice(r.user_agent ?? ""),
      ip: r.ip,
      signedInAt: r.created_at,
      lastActiveAt: r.last_used_at,
      expiresAt: r.expires_at,
    }));
  }

  // Sign out one session of an account remotely. by: who did it (for the history).
  async function revokeSession(req, accountId, sid, by) {
    const { rows: [row] } = await query(sessionSql, [sid]);
    if (!row || Number(row.account_id) !== Number(accountId)) return false;
    const ended = await query(`UPDATE ${o.sessionTable} SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ? AND revoked_at IS NULL`, [sid]);
    if (ended.rowCount) await record(req, "REVOKED", { id: row.account_id, name: row.name }, { sessionId: sid, detail: by ? `By ${by}` : null });
    return ended.rowCount > 0;
  }

  async function revokeAllFor(accountId) {
    await query(`UPDATE ${o.sessionTable} SET revoked_at = UTC_TIMESTAMP(3) WHERE ${o.accountKey} = ? AND revoked_at IS NULL`, [accountId]);
  }

  async function refresh(req, res) {
    const raw = req.cookies?.[o.refreshCookie];
    if (!raw || !raw.includes(".")) return null;
    const [sid, secret] = raw.split(".");
    if (!SID_RE.test(sid) || !secret) return null;

    const session = await loadActiveSession(sid, null, req);
    if (!session) return null;

    const presented = sha256(secret);
    const isCurrent = crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(session.refresh_hash));

    if (!isCurrent) {
      const isRecentPrev =
        session.prev_refresh_hash &&
        crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(session.prev_refresh_hash)) &&
        Date.now() - new Date(session.rotated_at).getTime() < ROTATION_GRACE_MS;
      if (!isRecentPrev) {
        // An old refresh token was replayed: assume it leaked and kill the session.
        await query(`UPDATE ${o.sessionTable} SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ?`, [sid]);
        await record(req, "STOLEN", { id: session.account_id, name: session.name }, {
          sessionId: sid, detail: "An old sign-in token was used again; the session was ended to be safe.",
        });
        return null;
      }
      // A parallel request already rotated; just hand out a fresh access token.
      setCookies(res, signAccess(session.account_id, sid));
      return toAccount(session);
    }

    // Rotate only if nobody rotated since we read the row (MySQL applies SET
    // left to right, so prev_refresh_hash receives the old value).
    const nextSecret = newRefreshSecret();
    const rotated = await query(
      `UPDATE ${o.sessionTable}
          SET prev_refresh_hash = refresh_hash, refresh_hash = ?,
              rotated_at = UTC_TIMESTAMP(3), last_used_at = UTC_TIMESTAMP(3)
        WHERE id = ? AND refresh_hash = ?`,
      [sha256(nextSecret), sid, session.refresh_hash],
    );
    if (!rotated.rowCount) {
      setCookies(res, signAccess(session.account_id, sid)); // a parallel request rotated first
      return toAccount(session);
    }
    setCookies(res, signAccess(session.account_id, sid), `${sid}.${nextSecret}`);
    return toAccount(session);
  }

  // The signed-in account (refreshing tokens if needed), or null.
  async function getAccount(req, res) {
    const at = req.cookies?.[o.accessCookie];
    if (at) {
      try {
        const payload = jwt.verify(at, JWT_SECRET, { issuer: ISSUER, audience: o.role, algorithms: ["HS256"] });
        const session = await loadActiveSession(payload.sid, Number(payload.sub), req);
        if (session) return toAccount(session);
        clearCookies(res); // session revoked or account deactivated
        return null;
      } catch {
        // expired or invalid: fall through to refresh
      }
    }
    return refresh(req, res);
  }

  // Express middleware. onMissing(req, res) decides how to answer when not signed in.
  const requireAccount = (onMissing) => async (req, res, next) => {
    try {
      const account = await getAccount(req, res);
      if (!account) {
        clearCookies(res);
        noteEnded(req, res);
        return onMissing(req, res);
      }
      req[o.role] = account;
      res.locals[o.role] = account;
      next();
    } catch (err) {
      next(err);
    }
  };

  return { startSession, endSession, getAccount, requireAccount, clearCookies, revokeAllFor, listSessions, revokeSession, record, endedNotice, role: o.role };
}

// Blocks cross-site form posts (CSRF) in addition to SameSite=Strict cookies.
// Compares host names only: behind cPanel's Apache/Passenger the app sees
// plain http while the browser's Origin is https, so the scheme can't be used.
export function sameOriginOnly(req, res, next) {
  const origin = req.get("origin");
  if (origin) {
    let originHost = null;
    try { originHost = new URL(origin).host; } catch { /* "null" or malformed */ }
    if (originHost !== req.get("host")) {
      return res.status(403).send("Cross-site request blocked.");
    }
  }
  next();
}
