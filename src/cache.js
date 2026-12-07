// Redis: query cache and login-session cache, with an in-memory layer.
//
// MySQL stays the source of truth. Redis and memory only hold copies, so the
// portal keeps working (straight from MySQL) when Redis is not configured or
// unreachable.
//
// Two levels:
//   1. Memory of this Node process: answers with no network trip at all.
//   2. Redis (encrypted): shared by all portal processes and kept across
//      restarts, so a freshly started portal (cPanel stops idle apps) is warm.
//
// How stale data is avoided (table versions):
// - Every table has a version number in Redis (jc:v:<table>).
// - A cached result is saved together with the versions of the tables it was
//   read from, and is only used while all those versions are unchanged.
// - Every INSERT / UPDATE / DELETE made through db.js raises the versions of
//   the tables it changed right after it is committed (and before the HTTP
//   response is sent), and announces the new versions on a Redis channel. Every
//   portal process listens on that channel and drops its memory copies at once.
//   Changes by the vacation link, the Telegram cron job and the import scripts
//   go through db.js too.
// - Versions are read *before* MySQL is queried, so a result read while a
//   change is being committed is saved under the old version and never used.
// - While the channel connection is down, memory copies are not used (every
//   read checks the versions in Redis); after it reconnects memory is cleared.
// - Entries expire after CACHE_TTL_SECONDS (default 10 minutes) as a safety
//   net for changes made outside the portal (e.g. in phpMyAdmin). After such a
//   change run: node scripts/cache.js flush
// - If raising a version fails (Redis briefly unreachable), this process stops
//   using cached copies until it succeeds.
//
// .env: REDIS_URL=redis://user:password@host:port   (empty = no Redis)
//       CACHE_ENABLED=false     turns the query cache off (sessions still use Redis)
//       CACHE_TTL_SECONDS=600   CACHE_MEMORY_MB=32   REDIS_PREFIX=jc:
//       REDIS_ENCRYPTION_KEY    (optional; default derived from JWT_SECRET)
import crypto from "node:crypto";
import { createClient } from "redis";

const PREFIX = process.env.REDIS_PREFIX?.trim() || "jc:";
const TTL = Math.max(10, Number(process.env.CACHE_TTL_SECONDS) || 600);
const OP_TIMEOUT_MS = Math.max(50, Number(process.env.REDIS_TIMEOUT_MS) || 1500);
const MEMORY_BUDGET = Math.max(1, Number(process.env.CACHE_MEMORY_MB) || 32) * 1024 * 1024;
const ALL = "_all"; // version raised by schema changes and "flush": invalidates everything
const CHANNEL = `${PREFIX}bump`;

let client = null;
let connecting = null;
let lastErrorLog = 0;
let cacheSuspended = false; // a version bump is pending (see above)

const logError = (msg) => {
  if (Date.now() - lastErrorLog > 60_000) {
    lastErrorLog = Date.now();
    console.error(`Redis: ${msg} (using MySQL directly until Redis is back)`);
  }
};

export const redisConfigured = () => Boolean(process.env.REDIS_URL?.trim());
export const cacheEnabled = () => redisConfigured() && process.env.CACHE_ENABLED?.trim().toLowerCase() !== "false";

const socketOptions = {
  connectTimeout: 5000,
  keepAlive: true,
  reconnectStrategy: (retries) => Math.min(retries * 500, 10_000),
};

function connect() {
  if (!redisConfigured()) return null;
  if (!client) {
    client = createClient({ url: process.env.REDIS_URL.trim(), socket: socketOptions, disableOfflineQueue: true });
    client.on("error", (err) => logError(err.message));
    connecting = client.connect().catch((err) => logError(err.message));
  }
  return client;
}

/** The connected client, or null (not configured / not connected yet). */
async function redis() {
  const c = connect();
  if (!c) return null;
  if (!c.isReady && connecting) await Promise.race([connecting, sleep(OP_TIMEOUT_MS)]);
  return c.isReady ? c : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());
function withTimeout(promise) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error("Redis timed out")), OP_TIMEOUT_MS); }),
  ]);
}

/** Runs fn(client) with a timeout; returns `fallback` when Redis is unavailable or fails. */
export async function tryRedis(fn, fallback = null) {
  try {
    const c = await redis();
    if (!c) return fallback;
    return await withTimeout(fn(c));
  } catch (err) {
    logError(err.message);
    return fallback;
  }
}

export async function closeRedis() {
  const c = client;
  const s = subscriber;
  client = null;
  subscriber = null;
  synced = false;
  if (s?.isOpen) await s.quit().catch(() => {});
  if (c?.isOpen) await c.quit().catch(() => {});
}

// ---------- encrypted JSON that keeps Dates and Buffers ----------
//
// Values are encrypted (AES-256-GCM) before they leave the server and key
// names are HMACs, so the Redis host (and anyone on the network path, as the
// connection may not use TLS) never sees names, emails, IPs or session data.

const ENC_KEY = crypto
  .createHmac("sha256", process.env.REDIS_ENCRYPTION_KEY || process.env.JWT_SECRET || "")
  .update("iacs-jobcard-redis-encryption")
  .digest();
const KEY_SALT = crypto.createHmac("sha256", ENC_KEY).update("key-names").digest();

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
function decrypt(b64) {
  const raw = Buffer.from(b64, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", ENC_KEY, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}

export function pack(value) {
  return encrypt(JSON.stringify(value, function (key, v) {
    const raw = this[key];
    if (raw instanceof Date) return { $d: raw.getTime() };
    if (Buffer.isBuffer(raw)) return { $b: raw.toString("base64") };
    return v;
  }));
}
export function unpack(text) {
  return JSON.parse(decrypt(text), (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (typeof v.$d === "number" && Object.keys(v).length === 1) return new Date(v.$d);
      if (typeof v.$b === "string" && Object.keys(v).length === 1) return Buffer.from(v.$b, "base64");
    }
    return v;
  });
}

// ---------- which tables a statement reads / changes ----------

const ident = /`?([A-Za-z_][A-Za-z0-9_]*)`?/.source;
const READ_RE = new RegExp(`\\b(?:FROM|JOIN)\\s+${ident}`, "gi");
const WRITE_RE = new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\\s+${ident}`, "gi");
const NOT_TABLES = new Set(["select", "dual", "lateral", "ignore", "if", "exists", "not"]);

const tablesIn = (sql, re) =>
  [...new Set([...sql.matchAll(re)].map((m) => m[1].toLowerCase()).filter((t) => !NOT_TABLES.has(t)))];

/** Tables a SELECT reads (used as the cache entry's dependencies). */
export const readTables = (sql) => tablesIn(sql, READ_RE);

/**
 * Tables a statement changed; null when it changed nothing. `affected` is the
 * statement's affected-row count: an UPDATE/DELETE/INSERT IGNORE that matched
 * no rows changes nothing (initDb runs such statements on every start).
 */
export function writtenTables(sql, affected) {
  const head = sql.trimStart().slice(0, 12).toUpperCase();
  if (/^(SELECT|SHOW|SET |EXPLAIN|CREATE)/.test(head)) return null; // CREATE: a new table has no cached reads
  if (/^(ALTER|DROP|RENAME|TRUNCATE)/.test(head)) return [ALL];
  if (!affected) return null;
  const tables = tablesIn(sql, WRITE_RE);
  return tables.length ? tables : [ALL];
}

// ---------- table versions, kept in memory via a Redis channel ----------

const vkey = (t) => `${PREFIX}v:${t}`;
const localVersions = new Map(); // table -> version (number); only trusted while `synced`
let subscriber = null;
let synced = false;

function learnVersion(table, v) {
  const n = Number(v ?? 0);
  if (!(localVersions.get(table) >= n)) localVersions.set(table, n); // versions only go up
}

function forgetEverything() {
  localVersions.clear();
  memory.clear();
  memoryBytes = 0;
}

// Listen for version changes from every process (started on the first cached read).
function ensureSubscriber() {
  if (subscriber || !client) return;
  const sub = client.duplicate({ socket: socketOptions });
  subscriber = sub;
  sub.on("error", (err) => logError(`channel: ${err.message}`));
  // Anything may have changed while disconnected: stop trusting memory.
  sub.on("end", () => { synced = false; forgetEverything(); });
  sub.on("reconnecting", () => { synced = false; forgetEverything(); });
  const listen = async () => {
    try {
      await sub.unsubscribe(CHANNEL).catch(() => {});
      await sub.subscribe(CHANNEL, (message) => {
        try {
          for (const [t, v] of Object.entries(JSON.parse(message))) learnVersion(t, v);
        } catch { /* ignore malformed */ }
      });
      forgetEverything(); // versions learned from now on are current
      synced = true;
    } catch (err) {
      logError(`channel: ${err.message}`);
    }
  };
  sub.on("ready", () => { if (subscriber === sub) listen(); });
  sub.connect().catch((err) => logError(`channel: ${err.message}`));
}

let pendingBump = new Set();
let bumpTimer = null;

/** Mark tables as changed (after the change is committed). */
export async function bumpTables(tables) {
  if (!redisConfigured() || !tables?.length) return;
  const all = [...new Set([...pendingBump, ...tables])];
  const versions = await tryRedis(async (c) => {
    const m = c.multi();
    for (const t of all) m.incr(vkey(t));
    const out = await m.exec();
    const v = Object.fromEntries(all.map((t, i) => [t, Number(out[i])]));
    await c.publish(CHANNEL, JSON.stringify(v));
    return v;
  }, null);
  if (versions) {
    for (const [t, v] of Object.entries(versions)) learnVersion(t, v);
    pendingBump = new Set();
    cacheSuspended = false;
    return;
  }
  // Couldn't reach Redis: don't serve cached data from this process until the bump lands.
  for (const t of all) pendingBump.add(t);
  cacheSuspended = true;
  forgetEverything();
  if (!bumpTimer) {
    bumpTimer = setInterval(async () => {
      if (!pendingBump.size) { clearInterval(bumpTimer); bumpTimer = null; return; }
      await bumpTables([]);
      if (!cacheSuspended) { clearInterval(bumpTimer); bumpTimer = null; }
    }, 2000);
    bumpTimer.unref?.();
  }
}

/** Invalidate every cached result (e.g. after editing data in phpMyAdmin). */
export const flushCache = () => bumpTables([ALL]);

// ---------- memory level (LRU, size-limited) ----------

const memory = new Map(); // key -> { v: number[], r, bytes, exp }
let memoryBytes = 0;

function memoryGet(key) {
  const e = memory.get(key);
  if (!e) return null;
  if (e.exp < Date.now()) { memoryDrop(key); return null; }
  memory.delete(key); // move to the end (most recently used)
  memory.set(key, e);
  return e;
}
function memoryDrop(key) {
  const e = memory.get(key);
  if (e) { memoryBytes -= e.bytes; memory.delete(key); }
}
function memorySet(key, v, r, bytes, ttl) {
  if (bytes > MEMORY_BUDGET / 8) return; // don't let one huge result push out everything else
  memoryDrop(key);
  memory.set(key, { v, r, bytes, exp: Date.now() + ttl * 1000 });
  memoryBytes += bytes;
  for (const k of memory.keys()) {
    if (memoryBytes <= MEMORY_BUDGET) break;
    memoryDrop(k);
  }
}

// ---------- cached reads ----------

const hashName = (...parts) =>
  crypto.createHmac("sha256", KEY_SALT).update(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join("\0")).digest("base64url").slice(0, 32);
const qkey = (ns, sql, params) => `${PREFIX}${ns}:${hashName(sql, params ?? [])}`;
const sameVersions = (a, b) => a?.length === b.length && a.every((v, i) => v === b[i]);
const copy = (r) => structuredClone(r); // callers may modify what they get

export const cacheCounters = { memory: 0, redis: 0, mysql: 0 };

/**
 * Cache-aside read. `load()` runs the query against MySQL. The result is
 * reused while none of `tables` has changed.
 * @param {string} key   cache key (from redisKey() or qkey())
 * @param {string[]} tables
 * @param {() => Promise<any>} load
 * @param {{ ttl?: number, force?: boolean }} [opts]  force: use the cache even when CACHE_ENABLED=false (sessions)
 */
export async function cached(key, tables, load, opts = {}) {
  const usable = (opts.force ? redisConfigured() : cacheEnabled()) && !cacheSuspended;
  if (!usable) return load();
  connect();
  ensureSubscriber();
  const ttl = opts.ttl ?? TTL;
  const deps = [...new Set([ALL, ...tables])].sort();

  let versions;
  if (synced && deps.every((t) => localVersions.has(t))) {
    // 1. Every version is known in memory (kept current through the channel):
    //    use the memory copy, or read MySQL straight away (no network trip to Redis).
    versions = deps.map((t) => localVersions.get(t));
    const e = memoryGet(key);
    if (e && sameVersions(e.v, versions)) { cacheCounters.memory++; return copy(e.r); }
  } else {
    // 2. Redis: current versions and the shared copy in one round trip
    //    (first reads after the portal started, or while the channel is down).
    const got = await tryRedis((c) => c.mGet([...deps.map(vkey), key]), null);
    if (!got) { cacheCounters.mysql++; return load(); } // Redis unavailable
    versions = got.slice(0, -1).map((v) => Number(v ?? 0));
    if (synced) deps.forEach((t, i) => learnVersion(t, versions[i]));
    const hit = got.at(-1);
    if (hit) {
      try {
        const entry = unpack(hit);
        if (sameVersions(entry.v, versions)) {
          memorySet(key, versions, entry.r, hit.length, ttl);
          cacheCounters.redis++;
          return copy(entry.r);
        }
      } catch { /* unreadable entry (e.g. key changed): reload */ }
    }
  }

  // 3. MySQL, then save for next time (under the versions read *before* the query).
  const result = await load();
  cacheCounters.mysql++;
  if (!cacheSuspended) {
    const packed = pack({ v: versions, r: result });
    memorySet(key, versions, copy(result), packed.length, ttl);
    tryRedis((c) => c.set(key, packed, { EX: ttl }));
  }
  return result;
}

// SQL whose tables the simple FROM/JOIN scan could miss (comma joins,
// STRAIGHT_JOIN): never cached, so it can't be served stale.
const UNSURE_TABLES = /\bFROM\s+`?\w+`?(?:\s+(?:AS\s+)?\w+)?\s*,|STRAIGHT_JOIN/i;
export const cacheableSql = (sql) => !UNSURE_TABLES.test(sql);

/** cached() for one SQL statement; dependencies are taken from the SQL. */

export function cachedSql(sql, params, load, opts = {}) {
  if (!cacheableSql(sql)) return load();
  return cached(qkey(opts.ns ?? "q", sql, params), readTables(sql), load, opts);
}

// ---------- small helpers for other modules ----------

/** Key "<prefix><kind>:<hmac of the rest>", e.g. redisKey("geo", ip). */
export const redisKey = (kind, ...parts) => `${PREFIX}${kind}:${hashName(...parts)}`;

/** Encrypted get/set of any JSON value. */
export const getSecret = (key) => tryRedis(async (c) => {
  const v = await c.get(key);
  return v ? unpack(v) : null;
});
export const setSecret = (key, value, ttlSeconds) =>
  tryRedis((c) => c.set(key, pack(value), { EX: ttlSeconds }));

export async function cacheStats() {
  const redisInfo = await tryRedis(async (c) => {
    const mem = await c.info("memory");
    return { keys: await c.dbSize(), used: /used_memory_human:(\S+)/.exec(mem)?.[1] ?? "?" };
  }, null);
  return { redis: redisInfo, memoryEntries: memory.size, memoryMb: +(memoryBytes / 1048576).toFixed(2), synced, served: { ...cacheCounters } };
}

/** Forget this process's memory copies and versions, as after a restart (Redis keeps its copies). For tests and the benchmark. */
export const clearMemory = () => forgetEverything();
