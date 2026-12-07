# Database Integrity, Consistency, SQL Safety & Reliability Audit

**Application:** IACS Online Job Card Portal (Node.js / Express 5, mysql2/promise)
**Database:** MariaDB 10.11 (shared cPanel hosting), InnoDB, utf8mb4
**Audit date:** 7 December 2026
**Code revision audited:** `cdd372b` (main)
**Mode:** Audit only. No source code, schema, migration or data was changed.

---

## Fix status (7 December 2026)

The code fixes below were made after the audit. They were tested against a throwaway **MariaDB 10.11.20** set up like the live server: non-strict `sql_mode`, IST time zone, `wait_timeout` 30. It was loaded with made-up data reproducing the live anomalies; the container was then deleted.

They take effect on the live site **when it is deployed**. The live server then runs the schema update by itself on its first start.

The live database itself was not changed. A final read-only check confirmed that live data already meets every new rule, so the update will apply all of them.

| ID | Status | What changed |
|---|---|---|
| DB-001 | **Partly fixed** | New `RUN_MIGRATIONS` switch. It is set to `false` in this PC's `.env`, so a local start no longer changes the live schema. `npm run migrate` updates the schema on purpose. Still open: local work still reads and writes live *data*; a separate development database is the full fix. |
| DB-002 | Fixed | Strict `sql_mode` on every connection. Upload extensions capped at 10 characters and original names at 255. `rejected_by` and the "(Admin)" name suffixes capped. |
| DB-003 | **Open (your action)** | A hosting setting: limit or turn off cPanel **Remote MySQL**, or use `DB_SSL=true` / an SSH tunnel. It can't be fixed in code. |
| DB-004 | Fixed on deploy | The schema update numbers memo id 190 (it will get the next 2026-27 number, about WS/2026-27/0080) and then makes `memo_no` required. |
| DB-005 | Fixed | Session setup (UTC, strict mode, timeouts) runs and is checked before each connection's first use. The fire-and-forget `SET` is gone. |
| DB-006 | Fixed | Pool `idleTimeout` 20 s (below the server's 30 s); a read on a dropped connection is retried once. |
| DB-007 | Fixed | `queueLimit` 100, `connectTimeout` 10 s, 15 s lock wait, 60 s statement limit. A busy database gets a clear 503 message. |
| DB-008 | Fixed | `schema_migrations` record table. Every step can safely run again: the assignment back-fill uses `INSERT IGNORE`, the memo back-fill handles any unnumbered memo, and the index drop is checked. |
| DB-009 | Fixed | `GET_LOCK` around schema updates; a second process waits. Tested with two at once. |
| DB-010 | Fixed | The reset moves records to `preventive_services_archive` in the same transaction and checks the count. The CSV now has every stored column. |
| DB-011 | Fixed | The reset sends the year shown on screen, so a double click gets "already 2027-28". The new year's counter never goes below numbers already used. |
| DB-012 | Fixed | Deadlock and lock-timeout retry (3 tries). Assign, issue and reject lock only the job card row. The AC import and AC numbering lock only the top of the numbering, not the whole table. |
| DB-013 | Fixed | 15 submissions per 15 minutes per address. Each form sends a submission key (new `job_cards.submission_key`, unique), so a double click or retry returns the first ARN. |
| DB-014 | Documented | README: deactivate and sign out in the portal, not phpMyAdmin; flush the cache after manual SQL. |
| DB-015 | Fixed | Daily clean-up of sessions that ended over 30 days ago and of old vacation codes and sessions. |
| DB-016 | Fixed on deploy | 10 CHECK rules (stock ≥ 0, quantities > 0, statuses, service type 1–4, technician role, staff type and contact display). |
| DB-017 | Fixed on deploy | Unique technician mobile number, with a clear message on a clash. |
| DB-018 | Fixed | Technician and AC delete check and delete in one locked transaction; a race gives 409, not 500. They now also count archived preventive services. |
| DB-019 | Fixed | The attempt is counted atomically before comparing; a code can be used once. Tested: 10 parallel wrong codes give exactly 5 attempts; one code sent twice gives 1 session. |
| DB-020 | **Not changed** | Reconciling stock needs an agreed opening balance per item. Adding one would record figures nobody counted, so it is left for your decision. |
| DB-021 | **Not changed** | Filling the 2 missing `closed_at` dates would mean inventing dates; the legacy references are left as they are. |
| DB-022 | Mostly fixed | Indexes added: `job_cards(created_at)`, `store_memos(memo_date, id)`, `login_events(event, id)`. The preventive list's computed sort is unchanged (about 1.5k rows, cached). |
| DB-023 | Partly fixed | SQL with comma joins or `STRAIGHT_JOIN` is never cached. Session-cache churn is unchanged (performance only). |

Also found while fixing: the README claimed MySQL 8 support, but `arn_counters.last_value` is a reserved word in MySQL 8. The README now says MariaDB 10.6+.

---

## How this audit was done

- **Static review** of every file that talks to the database:
  - `src/db.js` (pool, schema, migrations, counters)
  - `src/cache.js` (Redis cache and invalidation)
  - every file in `src/routes/*`
  - `src/job-actions.js`, `src/memos.js`, `src/assignments.js`, `src/vacation.js`, `src/telegram.js`, `src/login-history.js`
  - `src/auth/*`
  - every script in `scripts/*`
- **Live database checks, read-only.**
  - Every check ran on one connection inside `SET SESSION TRANSACTION READ ONLY` + `START TRANSACTION READ ONLY`, followed by `ROLLBACK`.
  - Only `SELECT`, `information_schema` reads and plain `EXPLAIN` were run. No `EXPLAIN ANALYZE`, nothing destructive, nothing unbounded.
- **No secrets** (passwords, keys, hostnames, tokens) appear in this report.

**Labels used for each finding**

| Label | Meaning |
|---|---|
| **Confirmed** | Proven by the code and/or by live data. |
| **Potential** | The code allows it, but it has not been seen happening. |
| **Unverified** | Depends on hosting or library behaviour that could not be tested read-only. |

### Live database snapshot (read-only)

| Item | Value |
|---|---|
| Server | MariaDB 10.11.20 (cPanel / CloudLinux) |
| `sql_mode` | `IGNORE_SPACE` only (**not strict**) |
| Isolation | REPEATABLE-READ |
| `wait_timeout` | **30 s** |
| `innodb_lock_wait_timeout` | 50 s |
| Global `time_zone` | SYSTEM (= IST) |
| `max_connections` / `max_user_connections` | 151 / 0 (no per-user limit set) |
| `max_statement_time` | 0 (no limit) |
| `character_set_server` | latin1 (every table is utf8mb4; no column differs) |
| Triggers / CHECK constraints | 0 / 0 |
| Foreign keys | 22, all present as defined in code |

| Table | Approx. rows |
|---|---|
| preventive_services | 1,519 |
| inventory_items | 1,085 |
| ac_units | 989 |
| inventory_purchases | 814 |
| store_memos | 186 |
| technician_sessions | 46 |
| admin_sessions | 29 |
| job_cards | 22 |
| everything else | under 20 |

### Integrity checks that passed

- No orphaned rows. The foreign keys hold.
- No job card is assigned without technician link rows.
- No rejected job card still has technicians linked.
- No AC has more than one open job card.
- No AC-section job card is missing its CREW number, and no other section has one.
- No negative stock.
- No duplicate technician mobile numbers.
- No `updated_at` earlier than `created_at`.
- No child technician has a child of its own.
- No column collation differs from `utf8mb4_unicode_ci`.

---

## 1. Executive Summary

The database layer is in good shape overall:

- **SQL injection:** every value is passed as a parameter.
- **Interpolated SQL:** the only dynamic parts are whitelisted identifiers and constants.
- **Transactions:** stock movements, numbering and status changes run in transactions with row locks.
- **Foreign keys:** they protect every relationship that matters.
- **Live data:** consistent on every relationship checked.

**No invalid SQL was found.** No infinite loops were found.

The serious risks come from **how the database is run, not from the queries**:

1. **The development machine uses the production database** (DB-001, Critical). Each local start runs migrations on production. This has **already caused a real defect**: memo #190 has no memo number (DB-004).
2. **MariaDB is not in strict mode** (DB-002, High). Values that are too long are cut off silently. One path can cut off an upload's stored file name, which would make the file unreachable.
3. **The connection from off-server clients to the database is not encrypted** (DB-003, High).
4. **"Reset preventive services" permanently deletes every row** (DB-010, High). The only copy is a CSV that leaves out some columns.
5. **Reliability risks:**
   - the time zone depends on a fire-and-forget `SET` (DB-005);
   - the server's 30-second `wait_timeout` is shorter than the pool's idle time (DB-006);
   - migrations are not atomic and nothing stops two from running at once (DB-008, DB-009);
   - there is no retry on deadlock (DB-012).

**Totals: 1 Critical, 3 High, 9 Medium, 10 Low (23 findings).**

---

## 2. Critical Issues

### DB-001: Development environment writes to and migrates the production database

- **Severity:** Critical | **Category:** Migrations / Data integrity / Environment | **Status:** Confirmed
- **Location:**
  - `.env` (`DB_HOST` points to the live server; not in git)
  - `src/server.js:95` (`await initDb()` on every start)
  - `src/db.js:513-718` (`initDb` runs DDL and data back-fills)
- **Problem:**
  - Starting the portal locally runs every schema migration on production.
  - Every local test (job cards, memos, purchases, imports) also writes to live data.
- **Root cause:**
  - There is no separate development or staging database.
  - Migrations run automatically at app start.
- **Potential impact:**
  - The schema changes ahead of the code the live server runs. Old live code then writes rows the new schema doesn't expect.
  - Test data and test deletions land in production.
  - A broken migration run locally breaks the live site.
- **Evidence:**
  - Memo numbers were added in commit `c3c3551` (29 Nov 2026, 12:47 IST). The `memo_no` column and its back-fill were applied to the live database from the local run.
  - At 14:39 IST the same day, the live server (still on the older code) saved memo **id 190** without a number.
  - It is still the only memo with `memo_no IS NULL` (see DB-004).
- **Reproduction:**
  1. Add a column migration locally.
  2. Run `npm start`.
  3. The live database is altered before the code is deployed.
- **Recommended fix:**
  - Use a separate database for development: a local MariaDB, or a second cPanel database restored from a dump.
  - Point `.env` at it.
  - Run migrations against production only as part of a deploy.
  - Optionally add a guard: refuse to run `initDb` against a database named in a `PRODUCTION_DB_NAME` setting unless `NODE_ENV=production`.
- **Verification:**
  - Start the app locally.
  - Confirm with `SELECT DATABASE()` and `@@hostname` that it is not the production server.
  - Check that live `information_schema` is unchanged.

---

## 3. High Severity

### DB-002: Non-strict `sql_mode` silently truncates data; a stored file name can be cut off

- **Severity:** High | **Category:** Schema integrity / Data loss | **Status:** Confirmed (mode); Potential (truncation)
- **Location:**
  - `src/db.js:9-22`: the pool does not set `sql_mode`. The server default is `IGNORE_SPACE`.
  - Unbounded values written to `VARCHAR(255)`:
    - `src/routes/api.js:24` (stored name = UUID + **untrimmed extension**) and `api.js:367` (`original_name`)
    - `src/routes/technician.js:34` (same extension issue) and `:292`, `:331`
    - `src/job-actions.js:161`: `rejected_by` = vacation email (up to 255) + `" (vacation link)"`
- **Problem:**
  - Without `STRICT_TRANS_TABLES`, MariaDB cuts strings that are too long, turns invalid dates into `0000-00-00`, and turns bad numbers into 0. It only warns, and mysql2 ignores the warning.
  - The store routes trim to 255 (`store.js:337-338`). The job card and receipt routes don't.
- **Root cause:**
  - The shared host's default sql_mode.
  - Some columns have no length check in the app.
- **Potential impact:**
  - **Unreachable uploads.**
    1. A PDF attachment named `x.<240 characters>` is saved to disk under its full name.
    2. The database stores a cut-off `stored_name`.
    3. `GET /admin/files/attachment/:id` returns 404 for ever.
    - Images are re-saved as `.jpg`, so only PDFs are affected.
  - Shortened `rejected_by` or `original_name` values.
  - Any future bug (for example a bad date) is stored instead of rejected.
- **Reproduction:**
  1. Submit a job card with a PDF named `a.` followed by 250 letters.
  2. Then: `SELECT CHAR_LENGTH(stored_name) FROM job_card_attachments ORDER BY id DESC LIMIT 1` returns 255, and the file on disk has a longer name.
- **Recommended fix:**
  - Set strict mode per connection: `SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'`, together with the time-zone `SET` (see DB-005).
  - Limit the extension to `.slice(0, 10)` in `api.js:24` and `technician.js:34`, as `store.js:279` already does.
  - Use `.slice(0, 255)` on every `originalname`.
  - Make `rejected_by` length-safe.
- **Verification:**
  - `SELECT @@SESSION.sql_mode` from a pooled connection.
  - Repeat the reproduction: it should be rejected cleanly or trimmed in the app.

### DB-003: Database traffic from off-server clients is not encrypted

- **Severity:** High | **Category:** Security | **Status:** Confirmed (configuration)
- **Location:**
  - `src/db.js:21` (TLS only when `DB_SSL=true`)
  - local `.env` (remote `DB_HOST`, `DB_SSL` not set)
- **Problem:** The development PC connects to the production MariaDB over the internet with no TLS.
- **Root cause:** `DB_SSL` defaults to off; the remote access was meant for convenience.
- **Potential impact:**
  - On a shared network, anyone watching can read every query result: indentor names, emails and phone numbers, session data.
  - The open remote port also lets others attempt logins.
- **Reproduction:**
  - Run `SELECT @@have_ssl` and `SHOW SESSION STATUS LIKE 'Ssl_cipher'` from the local client.
  - An empty cipher means the connection is in plain text.
- **Recommended fix:**
  - Fix DB-001 first, so development no longer needs the live database.
  - If remote access is still needed, set `DB_SSL=true` (and confirm the host offers TLS), or use an SSH tunnel.
  - Limit cPanel "Remote MySQL" to known IP addresses.
- **Verification:** `Ssl_cipher` is not empty; cPanel Remote MySQL lists only the intended IPs.

### DB-010: "Reset preventive services" permanently deletes all rows; the CSV backup is incomplete

- **Severity:** High | **Category:** Data loss risk | **Status:** Confirmed (by design)
- **Location:** `src/routes/admin.js:1093-1128` (`DELETE FROM preventive_services` at `:1118`); CSV columns at `admin.js:1078-1086`.
- **Problem:**
  - One typed `RESET` deletes every preventive service: 1,513 rows today, including 318 still open.
  - The only copy is a CSV in `exports/` on the web host, plus the downloaded file. The CSV leaves out:
    - `technician_id`, `requested_by_admin_id`
    - `receipt_original_name`, `receipt_mime_type`, `receipt_size_bytes`
    - `service_type` as a number
    - `id`
  - So the data cannot be fully restored.
  - The receipt files in `uploads/receipts/` stay on disk with nothing referring to them.
- **Root cause:** The yearly reset is a hard delete instead of an archive.
- **Potential impact:**
  - Permanent loss of service history if the CSV is lost, for example when the hosting account is cleaned or `exports/` is wiped.
  - Open (unfinished) services vanish from technicians' lists.
- **Reproduction:**
  1. Reset.
  2. Check `SELECT COUNT(*) FROM preventive_services` (returns 0).
  3. Try to rebuild the rows from the CSV: the technician and file links are gone.
- **Recommended fix:**
  - Move rows into a `preventive_services_archive` table (same columns, plus `reset_id`) in the same transaction instead of deleting them.
  - Or add a `financial_year` / `archived_at` column and filter on it.
  - Block the reset while open services exist, or carry them over.
  - Put every column in the CSV.
- **Verification:** After a test reset on a non-production copy, the archive table row count equals the removed count and every column matches.

---

## 4. Medium Severity

### DB-004: One memo has no memo number (data defect)

- **Severity:** Medium | **Category:** Data consistency | **Status:** Confirmed (live data)
- **Location:**
  - `store_memos` row **id 190** (memo date 2026-11-29)
  - Schema: `src/db.js:625` (`memo_no VARCHAR(32) NULL`)
- **Problem:** `memo_no IS NULL` for one memo. It shows without a number and can't be cited.
- **Root cause:** DB-001: the live server ran old code after the column was added from a development run.
- **Potential impact:** Gaps in the memo register; that memo can't be referenced.
- **Reproduction:** `SELECT id, memo_date FROM store_memos WHERE memo_no IS NULL`
- **Recommended fix:**
  - Give it the next number in its memo year inside a transaction: use `nextArnNumber(tx, 2026, 'MEMO')` and update that row.
  - Then make the column `NOT NULL`.
  - Needs your approval: this is a data change.
- **Verification:** The query above returns no rows; `SHOW CREATE TABLE store_memos` shows `NOT NULL`.

### DB-005: Time zone depends on a fire-and-forget `SET`; the server default is IST

- **Severity:** Medium | **Category:** Data integrity / Error handling | **Status:** Potential (+ Unverified mysql2 behaviour)
- **Location:**
  - `src/db.js:24-26`: `pool.on("connection", conn => conn.query("SET time_zone = '+00:00'"))`
  - every `DEFAULT CURRENT_TIMESTAMP(3)` column (`db.js:170, 186, 211, 228, 273, 283, 319, 349, 359, 381, 438, 478, 497, 653, 684, 696, 707`)
- **Problem:**
  - The global time zone is IST, but the app stores and reads UTC.
  - `created_at` defaults are filled from the session time zone, which is set by a query whose result is never checked.
  - Rows written by phpMyAdmin, the MySQL console or any other tool get IST times. The app then shows them 5h30 later.
- **Root cause:**
  - It relies on the per-connection session setting.
  - There is no error handling on that query.
- **Potential impact:**
  - Times shift by 5h30 on affected rows.
  - The vacation date range (`created_at` window), "last 60 seconds" OTP checks and login-history pruning would all be off.
  - Unverified: an error in the fire-and-forget query could become an unhandled `error` event.
- **Reproduction:** In phpMyAdmin, insert a `store_memos` row without `created_at`. The portal shows it as 5h30 in the future.
- **Recommended fix:**
  - Await the `SET` (together with `sql_mode`) with error logging. For example, wrap `getConnection` or use mysql2's pool `connection` handler with a callback.
  - Or write `created_at` explicitly with `UTC_TIMESTAMP(3)` in inserts.
  - Optionally ask the host to set the database user's default time zone to `+00:00`.
- **Verification:** `SELECT @@session.time_zone` on a pooled connection returns `+00:00`; a test insert's `created_at` equals `UTC_TIMESTAMP()`.

### DB-006: Server `wait_timeout` (30 s) is shorter than the pool's idle timeout (60 s)

- **Severity:** Medium | **Category:** Connection pool / Reliability | **Status:** Potential (configuration confirmed)
- **Location:** `src/db.js:9-22` (no `idleTimeout` / `maxIdle` set; mysql2's default is 60 s)
- **Problem:**
  - MariaDB closes any connection idle for 30 s.
  - The pool keeps idle connections for up to 60 s.
  - In the gap between the server closing a socket and mysql2 noticing, a request can get a dead connection.
- **Root cause:** The shared host's short `wait_timeout`, with pool defaults left as they are.
- **Potential impact:** Occasional "Connection lost: The server closed the connection" / `ECONNRESET` 500 errors on the first request after a quiet period, during a submit or a stock issue.
- **Reproduction:**
  1. Open the admin list.
  2. Wait 35–55 s.
  3. Repeat several times while watching the logs for `PROTOCOL_CONNECTION_LOST`.
- **Recommended fix:**
  - Set `idleTimeout: 20000` and `maxIdle: 2` in `createPool`.
  - Optionally retry a read once on `PROTOCOL_CONNECTION_LOST` / `ECONNRESET`.
- **Verification:** No connection-lost errors in the logs over a day of normal use.

### DB-007: No pool queue limit or query timeout; up to 50 s lock waits

- **Severity:** Medium | **Category:** Connection pool / Performance | **Status:** Potential
- **Location:** `src/db.js:9-22`; server `innodb_lock_wait_timeout = 50`, `max_statement_time = 0`.
- **Problem:**
  - `waitForConnections: true` with no `queueLimit` and no `connectTimeout` tuning.
  - No per-query timeout.
  - A slow query or a lock pile-up makes requests queue without limit, and each can wait up to 50 s for a row lock.
- **Root cause:** Defaults left as they are.
- **Potential impact:** Under a burst, for example many PDF downloads or an AC import holding locks, the portal stops responding instead of failing fast.
- **Reproduction:** Not run (it would load production).
- **Recommended fix:**
  - `queueLimit: 50`, `connectTimeout: 10000`.
  - Per-session `SET SESSION innodb_lock_wait_timeout = 10` and `max_statement_time = 15` (MariaDB).
  - Return a "busy, try again" message for those errors.
- **Verification:** `SELECT @@session.innodb_lock_wait_timeout, @@session.max_statement_time` on a pooled connection.

### DB-008: Migrations are not atomic and cannot resume after a partial failure

- **Severity:** Medium | **Category:** Migrations | **Status:** Potential
- **Location:**
  - `src/db.js:561-580`: creates `job_card_technicians`, then copies rows with a separate `INSERT…SELECT`.
  - `src/db.js:606-618`: `ALTER … ADD COLUMN receipt_url`, then a separate `DROP INDEX`.
  - `src/db.js:624-637`: adds `memo_no`, then numbers memos in a loop of separate transactions.
- **Problem:**
  - Each block is guarded by "does the table or column exist?".
  - If the second step fails (connection drop, timeout, deploy restart), the guard is already true, so the step is **never retried**.
- **Root cause:** DDL auto-commits in MariaDB, and there is no migration version table.
- **Potential impact:**
  - Assignments not copied (old job cards lose their technician links).
  - The old unique index left in place (preventive import fails).
  - Memos left unnumbered.
- **Reproduction:** Kill the process during the memo-numbering loop on a copy. On restart the remaining memos stay `NULL`.
- **Recommended fix:**
  - Add a `schema_migrations(id, applied_at)` table.
  - Record each step only after it finishes.
  - Make each data back-fill rerunnable, for example `UPDATE … WHERE memo_no IS NULL` and `INSERT IGNORE`.
- **Verification:** Run the migration twice on a copy, killing it once midway; the end state is complete.

### DB-009: `initDb` runs at every start with no lock; concurrent processes can race

- **Severity:** Medium | **Category:** Migrations / Concurrency | **Status:** Potential
- **Location:** `src/server.js:95`, `src/db.js:513`; scripts also call `initDb()` (`scripts/import-*.js`).
- **Problem:**
  - LiteSpeed can start more than one Node process.
  - Development and live (DB-001), or a script and the app, can start at the same moment.
  - Two `ALTER TABLE … ADD COLUMN` calls on the same table then race; one fails with "Duplicate column" and that process crashes at start.
- **Root cause:** There is no advisory lock around migrations.
- **Potential impact:** Start-up crash (503) after a deploy; half-applied migrations (see DB-008).
- **Reproduction:** Start two instances against an empty copy at the same moment.
- **Recommended fix:**
  - Wrap `initDb` in `SELECT GET_LOCK('jobcard_migrate', 60)` … `RELEASE_LOCK` on one dedicated connection.
  - Long term: run migrations only from a deploy script.
- **Verification:** Two simultaneous starts both succeed and the log shows one waited.

### DB-011: Memo year reset is not idempotent and can collide with existing numbers

- **Severity:** Medium | **Category:** Data consistency / Concurrency | **Status:** Potential
- **Location:** `src/memos.js:248-259` (`resetMemoYear`), called from `src/routes/admin.js:375`.
- **Problem:**
  - Each call moves the year forward by one: a double click jumps two years, and there is no undo.
  - `ON DUPLICATE KEY UPDATE last_value = 0` **resets an existing year's counter**. If memos already exist for that year (for example from `import-memos.js`), the next memo number repeats an existing one.
  - The unique key then rejects every new memo with a 500 error until the counter passes the highest number.
- **Root cause:** It doesn't check that the year is the current or expected one, and it resets the counter with no condition.
- **Potential impact:** Memo creation fails; the memo year is wrong.
- **Reproduction:** On a copy, call `POST /admin/api/memos/reset` twice quickly; `app_settings.memo_year` advances by 2.
- **Recommended fix:**
  - Send the expected current year from the UI and reject the request if it doesn't match.
  - Set the counter to `GREATEST(last_value, max existing number for that year)` instead of 0.
- **Verification:** A double submit advances one year only; existing numbers are never reissued.

### DB-012: No retry on deadlock or lock wait timeout; locks wider than needed

- **Severity:** Medium | **Category:** Transactions / Deadlock | **Status:** Potential
- **Location:**
  - `src/db.js:62-83` (`withTransaction`, no retry)
  - Wide locks:
    - `src/routes/store.js:93-103`: `FOR UPDATE` on a join that also locks the `ac_units` row and is evaluated with the technician-name subquery.
    - `src/job-actions.js:37-43`: `FOR UPDATE` on a `job_cards ⨝ ac_units` join.
    - `src/routes/admin.js:708`: the AC import locks **every** `ac_units` row.
    - `admin.js:661`: `MAX(sr_no) FOR UPDATE`.
- **Problem:**
  - Different paths lock `job_cards` and `ac_units` rows in different orders.
    - Job card submission: AC, then job card.
    - Issue / assign: job card, then AC.
  - InnoDB resolves a deadlock by rolling one transaction back (error 1213). The app shows it as a generic 500 error.
  - While an AC import runs, job card submissions and preventive raises for any AC wait (up to 50 s).
- **Root cause:** `SELECT … FOR UPDATE` on joins locks every joined table; there is no retry wrapper.
- **Potential impact:** A rare failed submission or stock issue that the user must retry; slow responses during imports.
- **Reproduction:** On a copy, run an AC CSV import with about 1,000 rows while submitting an AC job card. The submission waits.
- **Recommended fix:**
  - Lock only the job card: MariaDB has no `FOR UPDATE OF <table>`, so lock it with a separate `SELECT id FROM job_cards WHERE arn = ? FOR UPDATE`, then read the join without a lock.
  - Retry the whole transaction up to 3 times on errors 1213 / 1205.
  - Lock the AC import in batches, or only the rows it changes.
- **Verification:** A concurrency test (two parallel issue + submit loops) runs with no 500 errors.

### DB-013: Public job card submission has no rate limit or idempotency

- **Severity:** Medium | **Category:** Data integrity / Security | **Status:** Confirmed (code)
- **Location:** `src/routes/api.js:300-383` (only the search routes have limiters: `api.js:62`, `api.js:103`).
- **Problem:**
  - A double click, a retry after a timeout, or a script can create duplicate job cards for the non-AC sections. AC submissions are protected by the AC row lock and the "already active" check.
  - Each submission also writes up to 5 files (10 MB each).
- **Root cause:** There is no per-IP limiter and no client-supplied idempotency key.
- **Potential impact:**
  - Duplicate job cards, which admins currently reject by hand ("Duplicate application" is a rejection reason).
  - Disk filling up.
  - ARN counters used up.
- **Reproduction:** Send the same multipart POST twice in parallel for the Electrical section: two ARNs are created.
- **Recommended fix:**
  - Add `rateLimit` (for example 10 per 15 min per IP).
  - Add an idempotency key: the form sends a UUID, stored in a `UNIQUE` column, and a repeat returns the same ARN.
- **Verification:** A repeated POST with the same key returns the first ARN; the 11th submit from one IP in 15 minutes gets 429.

### DB-014: Cached reads miss changes made outside the app (when Redis is enabled)

- **Severity:** Medium | **Category:** Data consistency (cache) | **Status:** Potential
- **Location:**
  - `src/cache.js:315-360` (`cached`)
  - `src/db.js:45-57`
  - session cache in `src/auth/session-auth.js:86-96` (15 min TTL)
- **Problem:**
  - The cache is invalidated only when the app itself writes.
  - Edits made in phpMyAdmin or the MySQL console are not seen for up to 10 minutes (data) or 15 minutes (sessions). This includes deactivating an account or revoking a session by hand.
- **Root cause:** Invalidation is driven by the app's writes. MySQL can't notify Redis.
- **Potential impact:**
  - Stale lists after manual fixes.
  - **A user deactivated by hand in phpMyAdmin keeps access for up to 15 minutes.**
- **Reproduction:** With Redis on, set `technician_accounts.active = 0` in phpMyAdmin; the technician's existing session keeps working until the TTL ends.
- **Recommended fix:**
  - Document "after a manual SQL change, run `node scripts/cache.js flush`".
  - Optionally add an admin button that flushes the cache.
  - Make account deactivation always go through the app.
- **Verification:** After a manual change plus a flush, the change shows at once.
- **Note:** Redis is currently unreachable from the live server, so the live site reads MySQL directly and is not affected today.

---

## 5. Low Severity

### DB-015: Expired and revoked sessions and OTPs are never purged

- **Severity:** Low | **Category:** Performance / Data retention | **Status:** Confirmed (live)
- **Location:**
  - session tables: `src/db.js:222-291, 353-367`
  - `vacation_otps` (`db.js:689-699`)
  - the only cleanup is `vacation_sessions` (`src/routes/vacation.js:204`)
- **Problem:** Dead sessions are already the majority: technician 45/46, admin 24/29, store 5/7. They grow for ever and keep IP and user-agent history with no retention limit.
- **Root cause:** No pruning job (`login_events` has one).
- **Potential impact:** Slow growth; personal data kept longer than needed.
- **Reproduction:** `SELECT COUNT(*) FROM technician_sessions WHERE revoked_at IS NOT NULL OR expires_at < UTC_TIMESTAMP()`
- **Recommended fix:** Add the session tables and `vacation_otps` to the daily `pruneLoginEvents`, deleting rows expired or revoked more than 30 days ago.
- **Verification:** The counts drop after the daily job.

### DB-016: No CHECK constraints; rules are enforced only in the app

- **Severity:** Low | **Category:** Schema integrity | **Status:** Confirmed (0 constraints)
- **Location:** `src/db.js` schema:
  - `job_cards.status`, `preventive_services.status` / `service_type`
  - `inventory_items.quantity`
  - `technician_accounts.role` / `contact_display` / `staff_type`
- **Problem:**
  - Free-text `VARCHAR` status columns.
  - Quantities can go negative at database level.
  - Every safeguard is in JavaScript only.
- **Root cause:** None defined (MariaDB 10.11 enforces `CHECK`).
- **Potential impact:** A bug, script or manual edit can store an impossible state, such as a typo in a status or negative stock, and the database won't object.
- **Recommended fix:** For example:
  - `CHECK (quantity >= 0)`
  - `CHECK (service_type BETWEEN 1 AND 4)`
  - `CHECK (status IN (...))`
  - `CHECK (role IN ('PARENT','CHILD'))`
- **Verification:** A violating `UPDATE` on a copy fails with error 4025.

### DB-017: `technician_accounts.mobile` has no unique key; the duplicate check races

- **Severity:** Low | **Category:** Schema / Concurrency | **Status:** Potential (0 duplicates live)
- **Location:**
  - `src/routes/admin.js:196-205` (`ensureMobileFree`), `:255`, `:290`
  - `src/telegram.js:97-100` (`UPDATE … WHERE mobile = ?` updates every match)
- **Problem:** Check-then-insert with no unique key, so two admins saving at the same moment can create the same mobile twice, and Telegram then links both.
- **Root cause:** The rule lives in the app only.
- **Recommended fix:** Add `UNIQUE KEY technician_mobile_uq (mobile)` (NULLs are allowed more than once) and map `ER_DUP_ENTRY` to the existing message.
- **Verification:** A concurrent create test gives one 201 and one 409.

### DB-018: Check-then-delete outside a transaction (technician and AC delete)

- **Severity:** Low | **Category:** Transactions | **Status:** Potential
- **Location:**
  - `src/routes/admin.js:342-360` (technician: count usage, then two separate `DELETE`s)
  - `admin.js:857-869` (AC: count, then `DELETE`)
- **Problem:**
  - A job assigned between the check and the delete makes the `DELETE` fail on the foreign key (500).
  - For a technician, the sessions are already deleted by then.
  - The foreign keys prevent orphans, so only the user sees an error.
- **Recommended fix:** Run each in `withTransaction` with `SELECT … FOR UPDATE` on the account or AC row; map `ER_ROW_IS_REFERENCED_2` to a 409 message.
- **Verification:** A forced race gives a 409, not a 500.

### DB-019: Vacation OTP attempts are not counted atomically

- **Severity:** Low | **Category:** Security / Concurrency | **Status:** Potential
- **Location:** `src/routes/vacation.js:184-199`
- **Problem:**
  - It reads `attempts`, compares in JavaScript, then increments.
  - `used_at` is set without `AND used_at IS NULL`.
  - Parallel requests can try more than 5 codes, or turn one code into two sessions.
  - The per-IP limiter (15 per 15 min) keeps the effect small.
- **Recommended fix:**
  - `UPDATE vacation_otps SET attempts = attempts + 1 WHERE id = ? AND attempts < 5` and check the affected rows before comparing.
  - Consume the code with `UPDATE … SET used_at = … WHERE id = ? AND used_at IS NULL` and require 1 affected row.
- **Verification:** 10 parallel wrong guesses give exactly 5 counted attempts.

### DB-020: Stock cannot be reconciled from the records

- **Severity:** Low | **Category:** Data consistency (audit trail) | **Status:** Confirmed (live; by design)
- **Location:**
  - `scripts/import-purchases.js:8-9` (history-only purchases)
  - `scripts/import-item-details.js:115-121`
  - `inventory_items.quantity`
- **Problem:**
  - For 126 items, `quantity` ≠ Σ purchases − Σ issues + adjustments (total difference about 5,199 units).
  - This is because imported past purchases are history only, and the stock register's balances were loaded directly.
  - There is no "opening balance" marker, so a real stock error can't be told apart from an import difference.
- **Recommended fix:** Record one opening-balance adjustment per item (`inventory_adjustments`, reason "Opening balance at go-live") so that from then on stock = opening + purchases − issues ± adjustments, and add a reconciliation report.
- **Verification:** A reconciliation query returns 0 mismatches after the go-live date.

### DB-021: Leftover legacy data inconsistencies

- **Severity:** Low | **Category:** Data consistency | **Status:** Confirmed (live)
- **Location:** `preventive_services`, `job_cards`, `arn_counters`
- **Problem:**
  - 2 preventive services are `CLOSED` with `closed_at` NULL (ids 6, 612; imported).
  - 1 preventive service uses the old reference format `PS2026000004`, with a leftover `PS/2026` counter.
  - 7 job cards use the old `JC2026…` ARN format, with an unused `JC/2026` counter.
  - 25 AC + service-type pairs have duplicates (52 rows; imported legacy repeats, documented in `db.js:600-605`).
  - Code paths handle these, but reports and sorting treat them specially (for example `admin.js:1022`).
- **Recommended fix:** Optional clean-up, which is a data change needing approval:
  - set `closed_at` from the receipt or the creation date;
  - leave legacy references as they are, but document them;
  - keep duplicates (historical).
- **Verification:** `SELECT COUNT(*) FROM preventive_services WHERE status='CLOSED' AND closed_at IS NULL` returns 0.

### DB-022: Queries that scan whole tables and sort without an index (fine today, grows with data)

- **Severity:** Low | **Category:** Performance | **Status:** Confirmed (EXPLAIN)
- **Location and plan:**

| Location | What EXPLAIN shows |
|---|---|
| `admin.js:517-526` (job card list), `vacation.js:94-108` (date range) | `job_cards` full scan + filesort: no index on `created_at` |
| `admin.js:1017-1025` (preventive list) | 1,519-row filesort on a computed sort key on every page |
| `admin.js:770-810` (AC search) | Full scan (leading-wildcard `LIKE` on 6 columns) |
| `admin.js:903-921` (preventive AC filters) | `ac_units` full scan + materialized `NOT EXISTS` |
| `memos.js:211` | `store_memos` full scan + filesort (no `(memo_date, id)` index) |
| `login-history.js:205-221` (admin filters by event / search) | Full scan of `login_events` |

- **Potential impact:** Small at current sizes (most of these are cached). Response time grows linearly as job cards and login history build up.
- **Recommended fix:**
  - `job_cards (created_at)` and `(status, created_at)`
  - `store_memos (memo_date, id)`
  - `login_events (event, id)`
  - Store a numeric sort column for preventive references.
  - Consider FULLTEXT for AC search only if it becomes slow.
- **Verification:** EXPLAIN shows `key` used with no filesort.

### DB-023: Cache bookkeeping details

- **Severity:** Low | **Category:** Cache correctness / Performance | **Status:** Potential
- **Location:** `src/cache.js:160-205`, `src/auth/session-auth.js:86-96`
- **Problem:**
  - Table dependencies are taken from SQL with a regex: `FROM` / `JOIN` and an identifier. Comma joins (`FROM a, b`) and `STRAIGHT_JOIN` would miss the second table. Today no cached query uses them (checked by grep).
  - Rows changed by `ON DELETE CASCADE` aren't counted. Today this is harmless: the only cascaded table that is cached (sessions) also depends on its account table.
  - Every session refresh writes the session table, which invalidates every cached session of that role (extra MySQL reads, no correctness issue).
- **Recommended fix:**
  - Add a unit test that fails on comma joins in `cachedQuery` SQL.
  - Optionally allow an explicit table list in `cachedQuery`.
  - Cache sessions per id with targeted deletes instead of table versions.
- **Verification:** Unit tests for `readTables` / `writtenTables`.

---

## 6. Invalid SQL Inventory

**No invalid SQL was found.** Every statement is valid on MariaDB 10.11 / MySQL 8.

Every query in the files below was checked for syntax, column names against the schema, parameter counts, and `GROUP BY` correctness:

- `src/routes/admin.js`, `api.js`, `store.js`, `technician.js`, `vacation.js`, `login-activity.js`
- `src/job-actions.js`, `memos.js`, `assignments.js`, `telegram.js`, `login-history.js`
- `src/auth/session-auth.js`, `admin-auth.js`, `store-auth.js`, `technician-auth.js`
- `src/db.js`
- `scripts/*.js`

Plain `EXPLAIN` on the heaviest queries ran without error.

**Notes**

| Item | Location | Assessment |
|---|---|---|
| Interpolated SQL | `admin.js:721, 728, 850` (column lists from the `AC_FIELDS` constant); `admin.js:894-916`, `1013-1014` (`PS_STATUS` constants, numbers 1–4); `store.js:114, 238, 421`, `admin.js:792`, `job-actions.js:51, 85, 152` (generated `?` lists); `session-auth.js` / `login-activity.js` (table names from a fixed map) | Safe: no user input reaches the SQL text. |
| `GROUP BY a.crew_serial_number` with non-aggregated `a.*` columns | `admin.js:913-918` | Valid: grouping by the primary key (functional dependency). `ONLY_FULL_GROUP_BY` is off anyway. |
| `GROUP BY mii.item_id, …` ordered by `MIN()` | `store.js:448-454` | Valid. |
| `LIMIT ? OFFSET ?` with numbers | many places | Valid with `query()` (client-side placeholders). |
| `ORDER BY (ps.ref LIKE 'WS/AC/P/%') DESC, CAST(SUBSTRING_INDEX(...))` | `admin.js:1022` | Valid; can't use an index (DB-022). |
| `UPDATE … WHERE technician_id IN (SELECT id FROM (SELECT …) own)` | `technician.js:327-333` | Valid (derived-table workaround for error 1093). |
| `INSERT … ON DUPLICATE KEY UPDATE … VALUES()` | `db.js:107-125`, `telegram.js:89-95` | Valid; `VALUES()` is deprecated in MySQL 8.0.20+ but still supported, and fine on MariaDB. |

---

## 7. Schema Issues

| ID | Table / column | Issue |
|---|---|---|
| DB-002 | all `VARCHAR` | No strict mode: overflow is cut off silently. |
| DB-004 | `store_memos.memo_no` | Nullable; one `NULL` live. |
| DB-016 | status / quantity / type columns | No `CHECK` constraints. |
| DB-017 | `technician_accounts.mobile` | No `UNIQUE`. |
| DB-022 | `job_cards.created_at`, `store_memos(memo_date,id)`, `login_events(event,id)` | Missing indexes for current sorts and filters. |
| Info | `job_cards.updated_at`, `ac_units.updated_at`, `inventory_items.updated_at` | No `ON UPDATE CURRENT_TIMESTAMP(3)`. The code sets it on every update path reviewed, and live data has no violations. Adding `ON UPDATE` would make it automatic. |
| Info | `vacations.admin_id`, `inventory_adjustments.admin_id`, `login_events.account_id`, `preventive_service_resets.admin_id` | No foreign key, on purpose: the name is copied in, so history survives account changes. Acceptable; document it. |
| Info | `preventive_services (crew_serial_number, service_type)` | Unique key dropped for legacy imports; the app check is safe (see §10). |
| Info | Database default charset `latin1` (server) | Every table is created with explicit utf8mb4. Any table created by hand would default to latin1. |

Foreign keys: all 22 defined in code exist live, with the intended `ON DELETE` rules:

- **CASCADE** for sessions, attachments, link rows and OTPs.
- **SET NULL** for "added by" store or admin.
- **RESTRICT** for history.

The code never deletes job cards, items or accounts with history, so RESTRICT never blocks normal work.

---

## 8. Data Loss Risk

| Risk | Finding | Severity |
|---|---|---|
| Development runs write and migrate production | DB-001 | Critical |
| Silent cut-off of values that are too long; unreachable uploads | DB-002 | High |
| Preventive reset hard-deletes everything; partial CSV | DB-010 | High |
| Half-applied migrations never resume | DB-008 | Medium |
| Memo counter reset reissues numbers | DB-011 | Medium |

Destructive statements in the code (complete list):

- `admin.js:358-359` (technician without history)
- `admin.js:490` (vacation sessions)
- `admin.js:868` (AC without history)
- `admin.js:1118` (preventive reset)
- `store.js:513` (slip lines replaced in the same transaction)
- `job-actions.js:68, 154` (link rows replaced or cleared in a transaction)
- `vacation.js:204, 306` (sessions)
- `login-history.js:241` (history older than `LOGIN_HISTORY_DAYS`, minimum 30)

There is no `TRUNCATE` and no `DROP TABLE` / `DROP COLUMN` anywhere. The only `DROP INDEX` is `db.js:617`.

Uploaded files: the database row and the file can drift apart:

- files are left behind after a preventive reset;
- unreachable files under DB-002.

There is no backup or restore procedure in the repository. Recommendation: schedule cPanel database backups and copy `uploads/` off the host.

---

## 9. Infinite Loop / Deadlock Analysis

**Infinite loops: none found.**

- Every `while` / `for` over database results is bounded by the result set.
- `admin.js:828-842` (AC add) retries at most 3 times.
- `bumpTables` retries every 2 s only while a version bump is pending, and stops once it lands (`cache.js:255-262`).
- The Redis reconnect back-off is capped at 10 s.
- The Telegram sync loop (`telegram.js`) is a long-poll guarded by a `syncing` flag. In webhook mode it doesn't run.
- `initDb` has no loops except the one-off, bounded memo back-fill.

**Recursion: none** in database code.

**Deadlock potential:** see DB-012.

- Lock order differs between job card submission (AC row, then new job card) and issue / assign (job card, then AC row through the joined `FOR UPDATE`).
- A cycle is unlikely: submission never locks an existing job card row. But the AC import's whole-table lock plus the 50-second wait can stall requests.
- `applyStock` (`store.js:419-423`) locks items in one `IN (…) FOR UPDATE`, which InnoDB scans in primary-key order, so item locks are always taken in the same order.
- InnoDB deadlock detection is on, so deadlocks end in an error, never a hang.

---

## 10. Transactions & Concurrency

All multi-step writes that must succeed or fail together use `withTransaction` (`db.js:62-83`). It:

- commits, or rolls back on any error;
- always releases the connection;
- invalidates the cache only after commit.

**Checked and correct:**

- **Numbering** (`nextArnNumber`, `db.js:88-96`):
  - `LAST_INSERT_ID(expr)` on a row-locked counter, so it is atomic.
  - Item codes, preventive references and memo numbers use `GREATEST` seeding plus the same counter, so there are no duplicates.
  - Live counters are ≥ the highest number used for every prefix: AC 4/4, GB 5/5, ELEC 2/2, MECH 2/2, EPABX 2/2, PSAC 4442/4442, ITEM 241086 vs highest code 241088.
  - ITEM is below the highest code, but `nextItemCode` re-seeds from `MAX(item_code)` each time, so it is safe.
- **One open job card per AC** (`api.js:330-347`):
  - `FOR UPDATE` on the AC row, then a check.
  - Under REPEATABLE READ the check's snapshot is taken *after* the lock is granted, so a parallel submission sees the first one's row.
  - Live: 0 ACs with more than one open job.
- **Preventive duplicate check** (`admin.js:945-962`): same pattern (AC row lock first), so it is safe despite the dropped unique key.
- **Stock** (`store.js:416-444, 478-523`, `admin.js:382-400`):
  - rows locked;
  - checked against the locked quantity;
  - integer-milli arithmetic;
  - slip edits apply only the difference.
  - Live: no negative stock.
- **Assign / reject** (`job-actions.js`): the job card is locked, link rows are replaced, and status rules are enforced in the transaction. Telegram and email happen after commit and can't undo it.
- **Receipt upload** (`technician.js:275-300`):
  - lock plus ownership check, then close and attach;
  - preventive close is a single conditional `UPDATE` (`technician.js:327-333`), which is atomic.
- **Session refresh** (`session-auth.js:207-215`): compare-and-swap `UPDATE … WHERE refresh_hash = ?`, with replay detection.

**Not covered by a transaction:** see DB-017, DB-018, DB-019, DB-011. Others are harmless:

- vacation revoke (`admin.js:486-493`): the middleware also checks `revoked_at`;
- memo creation followed by a re-read.

External calls are never made while a transaction is open (Telegram, email and geo lookups all happen after commit or with no database lock held). Good.

---

## 11. Connection Pool

| Setting | Value | Note |
|---|---|---|
| `connectionLimit` | 10 (`DB_POOL_SIZE`) | Fine for one process. Several LiteSpeed processes multiply it; `max_connections` is 151 and shared by the whole server. |
| `waitForConnections` / `queueLimit` | true / unlimited | DB-007 |
| `idleTimeout` / `maxIdle` | defaults (60 s / 10) | DB-006 (server closes after 30 s) |
| `enableKeepAlive` | true | TCP keep-alive only; doesn't stop `wait_timeout` disconnects. |
| `connectTimeout` | default 10 s | Fine |
| TLS | off unless `DB_SSL=true` | DB-003 |
| Session setup | fire-and-forget `SET time_zone` | DB-005; also add `sql_mode` (DB-002) |

**Leak check:**

- `pool.getConnection()` is used only in `withTransaction`, which releases in `finally`.
- Every other call uses `pool.query` (released automatically).
- Scripts call `pool.end()`, wrapped to close Redis too.
- **No leaks found.**

---

## 12. Performance

- **Current data is small:** the largest table has about 1.5k rows. Every reviewed query runs in milliseconds, and hot reads are cached (memory + Redis).
- **Plans to watch** as data grows: DB-022.
- **Per-row correlated subqueries:**
  - `techNamesSql` (`assignments.js:6-9`) uses the primary key of `job_card_technicians` (eq_ref).
  - It runs for each of the 25 rows on a page. Fine.
- **PDF and export routes** have hard limits: keytags 5,000 / 2,000 ids, vacation list `LIMIT 2000`, service history `LIMIT 200`.
- **Unbounded reads:**
  - `admin.js:1102-1106`: the preventive reset reads and locks every row, once a year.
  - `admin.js:708`: the AC import locks every row.
  - `allSrNos` (`admin.js:677`) reads about 1k integers.
  - All acceptable at this size.
- **Redis:** the live server can't reach Redis (port blocked by the host), so every read goes to MySQL. Correct but uncached. See the separate hosting note.

---

## 13. Security

- **SQL injection: none found.**
  - Every value is a `?` placeholder.
  - `LIKE` input is escaped (`likeArg`, `store.js:157`, `login-history.js:211`).
  - Identifiers come from constants or fixed maps.
- **CSV formula injection** is neutralised in the preventive export (`admin.js:1087-1091`).
- **Secrets at rest:**
  - passwords and passcodes are bcrypt-hashed;
  - the technician passcode lookup uses an HMAC;
  - session refresh tokens, vacation OTPs and session tokens are hashed;
  - Redis values are AES-256-GCM encrypted.
- **Findings:**
  - DB-003: no TLS on remote database traffic.
  - DB-001: production data used in development.
  - DB-013: no rate limit on public submission.
  - DB-019: OTP attempt race.
  - DB-014: manual deactivation delayed by the cache.
- **Least privilege (unverified):** the app's database user can run DDL, because migrations run at start. Recommend a separate migration user, and a runtime user limited to `SELECT, INSERT, UPDATE, DELETE` once DB-001 and DB-009 are fixed.

---

## 14. Migration Risks

| Risk | Finding |
|---|---|
| Migrations run from development against production | DB-001 |
| Multi-step migrations not atomic and not resumable | DB-008 |
| No lock against concurrent `initDb` | DB-009 |
| No migration history table, so you can't tell what ran or when | DB-008 |
| DDL on every start (`CREATE TABLE IF NOT EXISTS`, `information_schema` checks): about 40 statements and a few seconds of start-up | Info |
| `ALTER TABLE` on big tables would lock them during a live start | Info (tables are small today) |
| No down / rollback migrations | Info: rely on backups before deploys |

---

## 15. Recommended Fixes (Prioritised)

Each fix needs your approval. Items marked **[data]** change live data; the others are code or configuration only.

| # | ID | Severity | Fix | Effort |
|---|---|---|---|---|
| 1 | DB-001 | Critical | Separate development database; stop local starts from touching production | Small (configuration) |
| 2 | DB-003 | High | Turn off or IP-restrict Remote MySQL; TLS or SSH tunnel if still needed | Small (configuration) |
| 3 | DB-002 | High | Strict `sql_mode` per connection; cap the extension and `originalname` at 255; make `rejected_by` length-safe | Small |
| 4 | DB-010 | High | Archive instead of delete on preventive reset; full-column CSV; handle open services | Medium |
| 5 | DB-004 | Medium | **[data]** Number memo id 190; make `memo_no NOT NULL` | Small |
| 6 | DB-005 | Medium | Await session setup (`time_zone` + `sql_mode`) with error handling | Small |
| 7 | DB-006 / DB-007 | Medium | Pool `idleTimeout` < 30 s, `queueLimit`, per-session lock/statement timeouts | Small |
| 8 | DB-012 | Medium | Retry on 1213/1205; narrower row locks; batch the AC import locks | Medium |
| 9 | DB-013 | Medium | Rate limit + idempotency key for job card submission | Small–Medium |
| 10 | DB-008 / DB-009 | Medium | `schema_migrations` table, rerunnable steps, `GET_LOCK` around `initDb` | Medium |
| 11 | DB-011 | Medium | Make the memo year reset idempotent; never lower a counter | Small |
| 12 | DB-014 | Medium | Document and offer a cache flush after manual SQL; deactivate only through the app | Small |
| 13 | DB-015 | Low | Daily prune of dead sessions and OTPs | Small |
| 14 | DB-017 / DB-018 / DB-019 | Low | Unique mobile; transactional deletes; atomic OTP updates | Small |
| 15 | DB-016 | Low | CHECK constraints | Small |
| 16 | DB-022 | Low | Add `created_at` / memo / login indexes | Small |
| 17 | DB-020 / DB-021 | Low | **[data]** Opening-balance adjustments; fill the 2 missing `closed_at` | Small |
| 18 | DB-023 | Low | Unit tests for cache table detection | Small |

---

## Coverage Matrix

| Area | Covered | How | Findings |
|---|---|---|---|
| SQL Queries | ✅ Full | Every query in `src/` and `scripts/` reviewed; heavy ones run through EXPLAIN | none invalid (§6) |
| Schema Integrity | ✅ Full | Code schema vs live `information_schema` (tables, indexes, collations, constraints) | DB-002, 004, 016, 017, 022 |
| Foreign Keys | ✅ Full | All 22 FKs checked live; orphan queries | none broken |
| Transactions | ✅ Full | Every `withTransaction` and every multi-statement path traced | DB-012, 018, 019 |
| Concurrency | ✅ Full | Lock order, check-then-act, REPEATABLE READ snapshot timing | DB-011, 012, 013, 017, 019 |
| Infinite Loops | ✅ Full | Every loop, retry, timer and poller | none |
| Data Loss Risks | ✅ Full | Every DELETE / DDL; live data checks | DB-001, 002, 008, 010, 011 |
| Connection Pool | ✅ Full (static) + server variables | Pool configuration vs server limits; leak check | DB-006, 007 |
| Performance | ✅ Partial | Plain EXPLAIN only (no `EXPLAIN ANALYZE`, no load test, as instructed) | DB-022 |
| Security | ✅ Full (database layer) | Parameters, interpolation, secrets, transport, rate limits | DB-003, 013, 014, 019 |
| Migrations | ✅ Full | `initDb` and every import script | DB-001, 008, 009, 011 |
| Error Handling | ✅ Full | Rollback/release, error mapping, fire-and-forget queries, Redis fallback | DB-005, 012, 018 |

**Not verified (needs approval or a test copy):**

- the mysql2 behaviour when the fire-and-forget `SET` fails (DB-005);
- real-world connection-lost frequency (DB-006);
- whether the host offers TLS (DB-003);
- `EXPLAIN ANALYZE` timings;
- any reproduction that writes data.
