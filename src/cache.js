// Query cache: copies of query results in the memory of each portal process,
// kept correct through version numbers stored in MySQL.
//
// MySQL stays the source of truth; memory only holds copies. Nothing outside
// the server is involved (the hosting blocks outgoing connections to Redis).
//
// How stale data is avoided (table versions):
// - Every table has a version number in the cache_versions table.
// - A cached result is saved together with the versions of the tables it was
//   read from, and is only used while all those versions are unchanged.
// - Every INSERT / UPDATE / DELETE made through db.js raises the versions of
//   the tables it changed right after it is committed (and before the HTTP
//   response is sent). Changes by the vacation link, the Telegram cron job and
//   the import scripts go through db.js too, so every process sees them.
// - Before using a copy, the process reads the current versions: one small
//   primary-key read of a tiny table on the local MySQL, much cheaper than the
//   lists, searches and counts it replaces. Versions read in the last
//   CACHE_VERSION_REUSE_MS (default 500 ms) are reused, so a page that runs
//   several cached queries, or several visitors at once, need one read, not
//   one per query. A change made by this process forgets the reused versions
//   at once; a change made by another process is seen within that half second.
// - Versions are read *before* MySQL is queried, so a result read while a
//   change is being committed is saved under the old version and never used.
// - Entries expire after CACHE_TTL_SECONDS (default 2 minutes) as a safety
//   net for changes made outside the portal (e.g. in phpMyAdmin). After such a
//   change run: node scripts/cache.js flush
// - Raising a version is tried 3 times (within about 1.5 s). If it still
//   fails, this process stops using cached copies until it succeeds, and the
//   other processes notice the change at the latest when their copies expire. If the versions can't be read, MySQL is queried directly.
//
// .env: CACHE_ENABLED=false     turns the cache off (every read goes to MySQL)
//       CACHE_TTL_SECONDS=120   CACHE_MEMORY_MB=32   CACHE_VERSION_REUSE_MS=500
import crypto from "node:crypto";

const TTL = Math.max(10, Number(process.env.CACHE_TTL_SECONDS) || 120);
const VERSION_REUSE_MS = Math.max(0, Math.min(5000, Number(process.env.CACHE_VERSION_REUSE_MS ?? 500)));
const MEMORY_BUDGET = Math.max(1, Number(process.env.CACHE_MEMORY_MB) || 32) * 1024 * 1024;
const ALL = "_all"; // version raised by schema changes and "flush": invalidates everything

export const cacheEnabled = () => process.env.CACHE_ENABLED?.trim().toLowerCase() !== "false";

// ---------- where the version numbers are kept (set by db.js) ----------

let store = null; // { read(names) -> Map<name, version>, bump(names) }
export const useVersionStore = (s) => { store = s; };

let lastErrorLog = 0;
const logError = (msg) => {
  if (Date.now() - lastErrorLog > 60_000) {
    lastErrorLog = Date.now();
    console.error(`Cache: ${msg} (reading MySQL directly)`);
  }
};

// Until the schema update has created cache_versions (e.g. a PC whose
// RUN_MIGRATIONS=false points at an older database), the cache is off; this
// is checked again every minute.
const NO_TABLE = 1146; // ER_NO_SUCH_TABLE
let missingUntil = 0;
const storeReady = () => store && Date.now() >= missingUntil;
function storeFailed(err) {
  if (err?.errno === NO_TABLE) { missingUntil = Date.now() + 60_000; return; }
  logError(err?.message ?? String(err));
}

// ---------- which tables a statement reads / changes ----------

const ident = /`?([A-Za-z_][A-Za-z0-9_]*)`?/.source;
const READ_RE = new RegExp(`\\b(?:FROM|JOIN)\\s+${ident}`, "gi");
const WRITE_RE = new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\\s+${ident}`, "gi");
const NOT_TABLES = new Set(["select", "dual", "lateral", "ignore", "if", "exists", "not"]);
// Bookkeeping tables, never read through the cache: changing them invalidates nothing.
const UNCACHED = new Set(["cache_versions", "rate_limits", "email_outbox", "request_keys"]);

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
  const tables = tablesIn(sql, WRITE_RE).filter((t) => !UNCACHED.has(t));
  if (!tables.length && tablesIn(sql, WRITE_RE).length) return null; // only bookkeeping tables changed
  return tables.length ? tables : [ALL];
}

// ---------- raising versions ----------

let cacheSuspended = false; // a version bump is pending (see above)
let pendingBump = new Set();
let bumpTimer = null;
let retrying = false; // the 2 s timer below tries once per tick

// Versions read recently (name -> { v, at }), reused for VERSION_REUSE_MS.
const recentVersions = new Map();
function forgetVersions(names) {
  if (names.includes(ALL)) recentVersions.clear();
  else for (const n of names) recentVersions.delete(n);
}
async function readVersions(deps) {
  const now = Date.now();
  const fresh = deps.every((d) => now - (recentVersions.get(d)?.at ?? 0) < VERSION_REUSE_MS);
  if (!fresh) {
    const got = await store.read(deps);
    for (const d of deps) recentVersions.set(d, { v: got.get(d) ?? 0, at: now });
    if (recentVersions.size > 500) recentVersions.clear(); // tables are few; just a guard
  }
  return deps.map((d) => recentVersions.get(d)?.v ?? 0);
}

/** Mark tables as changed (after the change is committed). */
export async function bumpTables(tables) {
  if (!store || !tables?.length && !pendingBump.size) return;
  const all = [...new Set([...pendingBump, ...tables])];
  forgetVersions(all);
  for (const wait of retrying ? [0] : [0, 300, 1000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      await store.bump(all);
      pendingBump = new Set();
      cacheSuspended = false;
      missingUntil = 0;
      forgetVersions(all);
      return;
    } catch (err) {
      if (err?.errno === NO_TABLE) { storeFailed(err); pendingBump = new Set(); return; } // nothing cached here either
      logError(`couldn't record a change: ${err.message}`);
    }
  }
  // Couldn't record the change: don't serve cached data from this process until it lands.
  for (const t of all) pendingBump.add(t);
  cacheSuspended = true;
  forgetEverything();
  if (!bumpTimer) {
    bumpTimer = setInterval(async () => {
      if (!pendingBump.size) { clearInterval(bumpTimer); bumpTimer = null; return; }
      retrying = true;
      try { await bumpTables([]); } finally { retrying = false; }
      if (!cacheSuspended) { clearInterval(bumpTimer); bumpTimer = null; }
    }, 2000);
    bumpTimer.unref?.();
  }
}

/** Invalidate every cached result in every process (e.g. after editing data in phpMyAdmin). */
export const flushCache = () => bumpTables([ALL]);

// ---------- memory (LRU, size-limited) ----------

const memory = new Map(); // key -> { v: number[], r, bytes, exp }
let memoryBytes = 0;

function forgetEverything() {
  recentVersions.clear();
  memory.clear();
  memoryBytes = 0;
}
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
function memorySet(key, v, r, ttl) {
  let bytes;
  try { bytes = JSON.stringify(r)?.length ?? 0; } catch { return; }
  bytes = bytes * 2 + 200; // rough size in memory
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

const keyOf = (ns, sql, params) =>
  `${ns}:${crypto.createHash("sha256").update(sql).update("\0").update(JSON.stringify(params ?? [])).digest("base64url")}`;
const sameVersions = (a, b) => a?.length === b.length && a.every((v, i) => v === b[i]);
const copy = (r) => structuredClone(r); // callers may modify what they get

export const cacheCounters = { memory: 0, mysql: 0 };

/**
 * Cache-aside read. `load()` runs the query against MySQL. The result is
 * reused while none of `tables` has changed.
 * @param {string} key
 * @param {string[]} tables
 * @param {() => Promise<any>} load
 * @param {{ ttl?: number }} [opts]
 */
export async function cached(key, tables, load, opts = {}) {
  if (!cacheEnabled() || cacheSuspended || !storeReady()) return load();
  const ttl = opts.ttl ?? TTL;
  const deps = [...new Set([ALL, ...tables])].sort();

  let versions;
  try {
    versions = await readVersions(deps);
  } catch (err) {
    storeFailed(err);
    cacheCounters.mysql++;
    return load();
  }
  const e = memoryGet(key);
  if (e && sameVersions(e.v, versions)) { cacheCounters.memory++; return copy(e.r); }

  // MySQL, then save for next time (under the versions read *before* the query).
  const result = await load();
  cacheCounters.mysql++;
  if (!cacheSuspended) memorySet(key, versions, copy(result), ttl);
  return result;
}

// SQL whose tables the simple FROM/JOIN scan could miss (comma joins,
// STRAIGHT_JOIN): never cached, so it can't be served stale.
const UNSURE_TABLES = /\bFROM\s+`?\w+`?(?:\s+(?:AS\s+)?\w+)?\s*,|STRAIGHT_JOIN/i;
export const cacheableSql = (sql) => !UNSURE_TABLES.test(sql);

/** cached() for one SQL statement; dependencies are taken from the SQL. */
export function cachedSql(sql, params, load, opts = {}) {
  if (!cacheableSql(sql)) return load();
  return cached(keyOf(opts.ns ?? "q", sql, params), readTables(sql), load, opts);
}

export function cacheStats() {
  return {
    enabled: cacheEnabled(),
    ready: Boolean(storeReady()),
    suspended: cacheSuspended,
    memoryEntries: memory.size,
    memoryMb: +(memoryBytes / 1048576).toFixed(2),
    served: { ...cacheCounters },
  };
}

/** Forget this process's memory copies, as after a restart. For tests and the benchmark. */
export const clearMemory = () => forgetEverything();
