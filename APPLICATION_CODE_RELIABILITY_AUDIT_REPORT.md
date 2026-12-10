# Application Code Reliability Audit — IACS Online Job Card Portal

Date: 10 December 2026 · Code audited: `main` at `f53558a` · Audit only: no source, configuration or database was changed.

## How this audit was done

- **Read by hand:** `src/server.js`, `app.cjs`, `src/db.js` (connection, query, transaction and counter code; the schema was covered by the earlier database audit), `src/cache.js`, all of `src/auth/*`, `src/login-history.js`, `src/telegram.js`, `src/mailer.js`, `src/image-pipeline.js`, `src/job-actions.js`, `src/routes/api.js`, `src/routes/technician.js`, `src/routes/login-activity.js`, and the risky parts of `src/routes/admin.js`, `src/routes/store.js` and `src/routes/vacation.js` (sign-in, uploads, PDFs, CSV, reset, error handlers).
- **Searched across every file** for loops, timers, `Promise.all`, sync file I/O, `JSON.parse`, unescaped template output, error handlers and process handlers. Front-end scripts were surveyed the same way, with the shared `api()` helper and both timers read in full.
- **Commands run (all read-only):** `node --check` on every tracked `.js/.cjs/.mjs` file, `npm audit --omit=dev`, `npm outdated`, and a comparison of every `process.env.*` name against `.env.example`.
- **Not done in this audit:** load tests, fault injection (stopping the database or cutting the network), or tests against the live site. Earlier today the log book, single-session sign-in, cache and compression were tested end to end on a throwaway MariaDB. Findings below are from reading the code unless they say **Confirmed**.
- **Labels:** **Confirmed** = reproduced or proven from the code path. **Risk** = can happen under the conditions described, not observed.

## 1. Executive summary

| | |
|---|---|
| Overall code quality | Good. Consistent structure, parameterised SQL everywhere, transactions with row locks for every multi-step write, careful input validation, escaped output, time-outs on every outgoing HTTP call. |
| Production readiness | Usable in production today. No defect was found that can crash the server from a single request. The gaps are in privacy of public lookups, resilience to slow external services, start-up and shutdown handling, and monitoring. |
| Total issues | **38** |
| Critical | **0** |
| High | **4** |
| Medium | **15** |
| Low | **19** |
| Stability | Stable under normal use. Main risks: (1) the server can't start while MySQL is down and doesn't retry, (2) heavy synchronous work (large keytag PDFs, OCR) can stall all users for seconds, and (3) a slow or blocked Telegram slows admin pages. |

No infinite loop without an exit or delay was found, except the Telegram polling loop in CODE-011. No unbounded memory growth was found: every in-memory map has a size limit.

## 2. Critical bugs

None found. Specifically:
- No request path was found that throws outside a `try`/`catch` or Express 5's async error handling.
- No unbounded recursion was found.
- No path was found that writes partial data outside a transaction.

## 3. High-severity issues

**Issue ID:** CODE-001
**Severity:** High · **Category:** Security (privacy)
**File:** `src/routes/api.js` · **Line Number:** 172–234 (also 137–152)
**Affected Feature:** Check status by ARN (public)
**Problem:** `GET /api/job-cards/:arn` has no sign-in and no rate limit. It returns the indentor's full name, room/lab, lab in-charge, the description of the problem and the technician names.
**Root Cause:** ARNs are sequential per section (`WS/AC/0000001`, `WS/AC/0000002`, …), so knowing one ARN means knowing them all.
**Failure Scenario:** A script loops `WS/ELEC/0000001…0009999` in a few minutes and downloads every job card's personal details.
**Potential Impact:** Bulk disclosure of staff names, rooms and problem descriptions.
**Recommended Fix:**
- Add a rate limit (e.g. 30 per minute per IP), like `/ac-search`.
- Either require the indentor's email together with the ARN, or show only the status and steps unless the email matches.
**Fallback Recommendation:** Return 429 with "Too many lookups, wait a minute".
**Verification Method:** 31 rapid requests get a 429. A lookup without the matching email shows no personal fields.

**Issue ID:** CODE-002
**Severity:** High · **Category:** Stability
**File:** `src/server.js`, `app.cjs` · **Line Number:** server.js 118; app.cjs 4–7
**Affected Feature:** Server start-up
**Problem:** `await initDb()` runs at the top level. If MySQL is unreachable at that moment, start-up throws and `app.cjs` calls `process.exit(1)`. There is no retry.
**Root Cause:** The database is treated as required at start, with no back-off.
**Failure Scenario:** MySQL restarts for maintenance. LiteSpeed starts the app on the next visit; it exits; every visit repeats this until MySQL is back.
**Potential Impact:** Every page, including the static home page, is down for as long as the database is.
**Recommended Fix:**
- Start the HTTP server first.
- Run `initDb()` with retries and back-off (e.g. 2 s, 5 s, 10 s … up to 1 min).
- Until it succeeds, answer API requests with 503 "starting up".
**Fallback Recommendation:** Serve the static pages; show "The portal is starting, please retry in a minute" for anything needing data.
**Verification Method:** Start the app with the database stopped, then start the database: the app recovers without a manual restart.

**Issue ID:** CODE-003
**Severity:** High · **Category:** Performance / Stability (event-loop blocking)
**File:** `src/routes/admin.js`, `src/keytag.js` · **Line Number:** admin.js 905–914; keytag.js 86–111
**Affected Feature:** Keytag sheet PDF ("Select all matching")
**Problem:** Up to 5,000 keytags are drawn in one request with PDFKit. PDFKit runs synchronously on the main thread.
**Root Cause:** No cap that matches what a person can print, and no off-thread generation.
**Failure Scenario:** An admin selects all ~1,000 ACs and prints (250 pages). While the PDF is built, every other request waits: sign-ins, job card submissions, technicians.
**Potential Impact:** Multi-second freezes for all users. With several such requests the host may kill the process for CPU use.
**Recommended Fix:** Cap a sheet at e.g. 400 keytags (100 pages) with a clear message, or build large sheets in a worker thread.
**Fallback Recommendation:** "That's too many keytags for one PDF; print them in batches of 400."
**Verification Method:** Time `/api/health`-style requests while a 1,000-keytag PDF is generated: response time should stay under 100 ms.

**Issue ID:** CODE-004
**Severity:** High · **Category:** Performance / External dependency
**File:** `src/routes/admin.js`, `src/telegram.js` · **Line Number:** admin.js 105–107; telegram.js 47–70
**Affected Feature:** Admin dashboard page load
**Problem:** Every load of `/admin` calls `botUsernameForLinks()`. Until one `getMe` succeeds, each call waits up to **15 s** for Telegram, and a failure isn't remembered.
**Root Cause:** There is no negative cache, and the dashboard render waits on it.
**Failure Scenario:** The host blocks api.telegram.org (it did before) or the relay is down. Every admin dashboard load hangs for 15 s and then shows the default bot name.
**Potential Impact:** The admin panel feels broken whenever Telegram is unreachable.
**Recommended Fix:**
- Render with `DEFAULT_BOT_USERNAME` (or the cached name) at once.
- Refresh the name in the background.
- After a failure, wait 10 minutes before trying again.
**Fallback Recommendation:** Already falls back to the default name; it just needs to stop waiting for it.
**Verification Method:** Set `TELEGRAM_API_BASE` to an unreachable address: `/admin` should still load in under 1 s.

## 4. Medium-severity issues

**Issue ID:** CODE-005
**Severity:** Medium · **Category:** Performance
**File:** `src/cache.js` · **Line Number:** 176–198
**Affected Feature:** Memory cache (every `cachedQuery`)
**Problem:** Every cached read first reads `cache_versions` from MySQL, so a cache hit still costs one database round trip. Pages that run 3–4 cached queries pay 3–4 round trips.
**Root Cause:** Versions are checked per query, not per request, and not reused even for a few milliseconds.
**Failure Scenario (Confirmed):** Benchmark from a PC: the cache gave no gain for small queries (e.g. "Open one job card" 129 ms without the cache vs 132 ms with it). On the server the round trip is far cheaper, but it is still the cost of every hit.
**Potential Impact:** Most of the cache's benefit is lost. If MySQL is slow, cached pages are slow too.
**Recommended Fix:** Reuse the versions read within one request, or for ~250 ms per process. A change made through the same process could also update its local copy of the versions directly.
**Fallback Recommendation:** Keep reading MySQL directly when the version read fails (already done).
**Verification Method:** Re-run `scripts/benchmark.js` on the server: "after" should be well below "before" for every service.

**Issue ID:** CODE-006
**Severity:** Medium · **Category:** Logic (cache consistency)
**File:** `src/cache.js` · **Line Number:** 94–119
**Affected Feature:** Memory cache across processes
**Problem:** If raising a version fails after a committed change, only the process that made the change stops using its cache. Other processes don't know about the change and keep serving the old copy for up to `CACHE_TTL_SECONDS` (10 minutes), until the retry succeeds.
**Root Cause:** The "suspend" flag is per process.
**Failure Scenario:** A brief MySQL hiccup right after an admin assigns a technician. In another process, the technician's "My Jobs" doesn't show the job for up to 10 minutes.
**Potential Impact:** Stale lists for a short time. The data itself is safe.
**Recommended Fix:** Retry the bump a few times at once before returning, and lower the default TTL (e.g. 2 minutes). Alternatively, raise the versions inside the transaction itself, so the change and its version bump commit or fail together.
**Fallback Recommendation:** Log the failure (done) and surface it in a health check (CODE-019).
**Verification Method:** Make `cache_versions` unwritable for one change: other processes should not show stale data for longer than the new limit.

**Issue ID:** CODE-007
**Severity:** Medium · **Category:** Security (brute force)
**File:** `src/routes/technician.js`, `src/auth/technician-auth.js` · **Line Number:** technician.js 51–64; technician-auth.js 9–32
**Affected Feature:** Technician sign-in
**Problem:** A 6-digit passcode (1,000,000 combinations) with ~11 accounts gives a ~1 in 90,000 chance per guess. The only limit is 10 wrong tries per 15 minutes **per IP**, kept in process memory.
**Root Cause:** There is no account to lock (passcode only), no global limit, and the limiter resets when the process restarts (LiteSpeed stops idle processes after 5 minutes).
**Failure Scenario:** An attacker with 100 IPs makes ~96,000 guesses a day and is likely to get into a technician account within days.
**Potential Impact:** Access to that technician's jobs. They could close jobs with fake receipt photos, which pass the ARN check if printed.
**Recommended Fix:**
- Add a global failed-attempt budget, e.g. 200 a day across all IPs, after which technician sign-in is paused and admins are alerted.
- Store the limiter in MySQL so it survives restarts.
- Consider 8 digits.
**Fallback Recommendation:** "Technician sign-in is paused for security; contact the Workshop admin."
**Verification Method:** Simulate failed attempts from several IPs: sign-in pauses after the global budget.

**Issue ID:** CODE-008
**Severity:** Medium · **Category:** Stability (resource use)
**File:** `src/image-pipeline.js`, `src/routes/technician.js` · **Line Number:** image-pipeline.js 93–98, 120–133; technician.js 261–275
**Affected Feature:** Receipt photo check (OCR)
**Problem:**
- OCR runs up to 4 times (4 rotations) on a 2000 px image, with no time limit.
- The Tesseract worker stays in memory for the life of the process (~100–200 MB).
- It runs **before** checking that the job belongs to the technician.
- There is no rate limit.
**Root Cause:** Expensive work comes before cheap checks, and there is no time-out or limit.
**Failure Scenario:** A technician, or a stolen technician session, uploads receipts in a loop. CPU stays busy and memory grows, and the host may kill the process.
**Potential Impact:** Slow portal for everyone, or the process killed by the host's memory limit.
**Recommended Fix:**
- Check ownership of the job first.
- Add a 30 s time-out around OCR; on time-out, accept without the ARN check, as on failure today.
- Rate-limit receipt uploads (e.g. 10 per 15 min per technician).
- Terminate the worker after ~10 minutes idle.
**Fallback Recommendation:** Existing behaviour (don't block the technician if OCR fails) is right.
**Verification Method:** Upload a receipt for someone else's ARN: it is refused before OCR runs (check the logs or time taken).

**Issue ID:** CODE-009
**Severity:** Medium · **Category:** Stability (memory)
**File:** `src/image-pipeline.js` · **Line Number:** 35
**Affected Feature:** Photo compression (job card form, purchases, receipts)
**Problem:** `limitInputPixels: 80e6` lets an 80-megapixel image be decoded, about 320 MB of memory. Uploads are allowed up to 10–15 MB, and a small, highly compressed PNG can still decode to that size.
**Root Cause:** The pixel limit is sized for cameras, not for shared-hosting memory.
**Failure Scenario:** Someone submits a crafted 5 MB PNG of 9000×9000 pixels on the public job card form; with a few at once the process runs out of memory.
**Potential Impact:** Process killed; all users get errors until it restarts.
**Recommended Fix:** Lower the limit to ~30e6 (phone cameras are 12–50 MP; 50 MP phones store smaller pictures by default) and limit concurrent image jobs to 1–2 with a queue.
**Fallback Recommendation:** "That photo is too large; please send a smaller one."
**Verification Method:** Upload a 9000×9000 PNG: rejected with a 400, no memory spike.

**Issue ID:** CODE-010
**Severity:** Medium · **Category:** Error handling (external service)
**File:** `src/mailer.js` · **Line Number:** 120–134 (and callers `notifySubmitted`, `notifyAssigned`, `notifyRejected`)
**Affected Feature:** Emails to indentors
**Problem:** Emails are sent once, in the background. A failure is only logged, with no retry and no record in the database. If the process stops while sending, the email is lost silently.
**Root Cause:** No outbox table or queue.
**Failure Scenario:** Office 365 is down for 20 minutes. Every confirmation, assignment and rejection email in that window is lost, and no one knows which.
**Potential Impact:** Indentors aren't told about assignments or rejections.
**Recommended Fix:**
- Write each email to an `email_outbox` table inside the same transaction as the change.
- A sender (in-process, plus the existing cron) sends pending rows with retries.
- Mark rows as sent or failed after N tries, and show failures to admins.
**Fallback Recommendation:** Show "email not sent yet" on the job card in the admin panel.
**Verification Method:** Point SMTP at a wrong host, submit a job card, fix the host: the email arrives.

**Issue ID:** CODE-011
**Severity:** Medium · **Category:** Infinite loop
**File:** `src/telegram.js` · **Line Number:** 224–234
**Affected Feature:** Telegram background polling
**Problem:** `for (;;) await syncUpdates(25)` waits only when an error is thrown. If `getUpdates` returns right away without an error, the loop spins with no pause and keeps sending requests to Telegram. That happens with a relay that ignores the long-poll `timeout`, or with a proxy that answers `{"ok":true,"result":[]}` at once.
**Root Cause:** The loop assumes long polling always holds the request for about 25 s.
**Failure Scenario:** `TELEGRAM_API_BASE` points to a Cloudflare worker that returns at once. The process sends hundreds of requests a second, burning CPU and the worker's free quota, and Telegram rate-limits the bot.
**Potential Impact:** High CPU, Telegram 429 errors, failed technician alerts.
**Recommended Fix:** Enforce a minimum gap between polls, e.g. if a poll returned in under 2 s with no updates, wait 3 s before the next one.
**Fallback Recommendation:** On Telegram 429, wait for `retry_after` seconds.
**Verification Method:** Stub `getUpdates` to return at once: at most one request every ~3 s.

**Issue ID:** CODE-012
**Severity:** Medium · **Category:** Performance / External dependency
**File:** `src/routes/login-activity.js`, `src/login-history.js` · **Line Number:** login-activity.js 19–27; login-history.js 78–112
**Affected Feature:** Login activity: "All signed-in devices"
**Problem:** Up to 60 IP-location lookups run **at the same time** while the request waits. Each has a 4 s time-out plus a 4 s fallback.
**Root Cause:** Lookups run during the request, with no concurrency limit.
**Failure Scenario:** ipwho.is rate-limits the burst (HTTP 429). Each lookup then waits for the fallback, the page takes ~8 s, and the free quotas run out sooner.
**Potential Impact:** Slow dialog; locations shown as unknown.
**Recommended Fix:** Use the locations already stored in `login_events` for each session's IP, and look up only unknown IPs, at most 5 at a time, after responding.
**Fallback Recommendation:** Show "Looking up…" and fill in later, as the history list already does.
**Verification Method:** With 60 sessions from distinct IPs, the dialog opens in under 1 s.

**Issue ID:** CODE-013
**Severity:** Medium · **Category:** Stability (process lifecycle)
**File:** `src/server.js` · **Line Number:** 118–122 (no handler anywhere)
**Affected Feature:** Shutdown and restart
**Problem:**
- There is no `SIGTERM`/`SIGINT` handling: in-flight requests and transactions are cut when LiteSpeed or `pkill` stops the process.
- There is no `process.on("unhandledRejection")` / `"uncaughtException"` logging. None was found to be possible today, but any future floating promise would crash the server with only Node's default output.
**Root Cause:** Not implemented.
**Failure Scenario:** A deploy runs `pkill` while a job card with photos is being saved. The transaction rolls back (good), but the uploaded files stay on disk and the user gets a connection error.
**Potential Impact:** Interrupted requests, orphaned upload files, and poor crash diagnostics.
**Recommended Fix:**
- On `SIGTERM`: stop accepting connections, wait up to 10 s for requests, then `pool.end()`.
- Log unhandled rejections with context.
**Fallback Recommendation:** The idempotent submission key (already present) lets the user safely resubmit.
**Verification Method:** Send `SIGTERM` during a slow request: the request completes before exit.

**Issue ID:** CODE-014
**Severity:** Medium · **Category:** Error handling (HTTP status)
**File:** `src/server.js` · **Line Number:** 110–116
**Affected Feature:** Public API errors, technician and vacation pages
**Problem:** The final error handler ignores `err.status`/`err.expose`. A "database busy" error (503 with a friendly message, set in `db.js`) becomes **500 "Something went wrong"**. Technician and vacation page errors show a bare text page. It also doesn't check `res.headersSent` (see CODE-015).
**Root Cause:** Only the admin and store routers have their own JSON error handlers.
**Failure Scenario:** A busy database during job card submission: the user sees "Something went wrong" instead of "The system is busy, try again in a moment", and a monitor sees 500 instead of 503.
**Potential Impact:** Misleading messages and status codes.
**Recommended Fix:** Use `err.status` and `err.message` when `err.expose`; render an error page for HTML requests; `return next(err)` when `res.headersSent`.
**Fallback Recommendation:** As above.
**Verification Method:** Force `POOL_ENQUEUELIMIT` (pool size 1, many requests): the response is 503 with the friendly text.

**Issue ID:** CODE-015
**Severity:** Medium · **Category:** Error handling (streams)
**File:** `src/routes/admin.js`, `src/routes/store.js` · **Line Number:** admin.js 658, 862, 876, 913, 1154, 1386–1391; store.js 261, 410, 583–588
**Affected Feature:** All PDF downloads
**Problem:** PDFs are piped to the response. If generation fails after the first bytes are sent, the router's error handler calls `res.status().json()` on a response that has already started. That raises a second error, and the browser gets a truncated PDF with no message.
**Root Cause:** No `res.headersSent` check, and no `error` listener on the PDF stream.
**Failure Scenario:** A malformed value (e.g. an unusual character in a field the font can't draw) makes PDFKit throw half-way.
**Potential Impact:** A broken download and a confusing server log. No crash: Express catches the second error.
**Recommended Fix:** `if (res.headersSent) return res.destroy(err)` in the error handlers, and listen for `error` on PDF streams.
**Fallback Recommendation:** Log the ARN or item, and destroy the connection so the browser shows a failed download.
**Verification Method:** Inject a throw half-way through `jobCardPdf`: no "headers already sent" error is logged.

**Issue ID:** CODE-016
**Severity:** Medium · **Category:** Data integrity (duplicate requests)
**File:** `src/routes/store.js` · **Line Number:** 309–375 (also issue slips 509–533)
**Affected Feature:** Store purchases and material issue
**Problem:** Adding a purchase increases stock with no duplicate check. A repeated request, such as a double submit, a retry after a network time-out, or a browser re-sending the form, adds the stock twice. Only the public job card form has a submission key.
**Root Cause:** No idempotency key on store write operations.
**Failure Scenario:** On a slow connection the store in-charge's request times out after the server committed; they submit again, and the stock shows double the purchase.
**Potential Impact:** Wrong stock figures. They can be fixed with a quantity correction, but only if someone notices.
**Recommended Fix:** Send a random key with each purchase or issue form and store it with a unique index, as `job_cards.submission_key` does.
**Fallback Recommendation:** On a duplicate key, return the first result.
**Verification Method:** Send the same purchase twice with the same key: stock rises once.

**Issue ID:** CODE-017
**Severity:** Medium · **Category:** Security (rate limiting)
**File:** `src/routes/api.js`, `admin.js`, `store.js`, `technician.js`, `vacation.js` · **Line Number:** api.js 62–68, 103–109, 302–309; admin.js 66–76; store.js login limiter; technician.js 51–64; vacation.js 30–42
**Affected Feature:** All rate limits
**Problem:** Every limiter uses express-rate-limit's in-memory store. Counts are lost whenever the process restarts (LiteSpeed stops it after 5 minutes idle) and are not shared if LiteSpeed runs more than one process.
**Root Cause:** The default store.
**Failure Scenario:** Wrong-password attempts spaced more than 5 minutes apart never accumulate. Each one finds a freshly started process with an empty counter.
**Potential Impact:** Sign-in and OTP limits are weaker than they look.
**Recommended Fix:** A small MySQL-backed store, using a table keyed by limiter + IP with expiry.
**Fallback Recommendation:** If the store fails, fall back to memory (fail open), as now.
**Verification Method:** Restart the process between failed sign-ins: the counter persists.

**Issue ID:** CODE-018
**Severity:** Medium · **Category:** Performance (request latency)
**File:** `src/job-actions.js` · **Line Number:** 113–117, 171
**Affected Feature:** Assign / reject (admin and vacation link)
**Problem:** After the change is committed, Telegram messages are sent **one after another** while the admin's request waits, each with an 8 s time-out.
**Root Cause:** Alerts are awaited so their status can be shown to the admin.
**Failure Scenario:** Telegram is slow or blocked. Assigning 3 technicians and taking 2 off waits up to 40 s, and the admin may click again or think it failed.
**Potential Impact:** Slow or confusing UI, and possible double clicks (safe here, since assignment replaces).
**Recommended Fix:** Send the alerts in parallel with `Promise.allSettled`, with an overall cap (~8 s); report unfinished ones as "pending".
**Fallback Recommendation:** Show "alert not confirmed" instead of waiting.
**Verification Method:** With Telegram unreachable, assigning finishes in about 8 s or less.

**Issue ID:** CODE-019
**Severity:** Medium · **Category:** Monitoring
**File:** none (missing) · **Line Number:** —
**Affected Feature:** Operations
**Problem:** There is no health endpoint, and nothing shows whether the database, cache, mail, Telegram or OCR are working. All errors go to `stderr.log` as plain text, with no time stamps, request IDs or user context. The current log on the server has no time stamps at all.
**Root Cause:** Not implemented.
**Failure Scenario:** Emails stopped two days ago because the mailbox password expired. Nobody notices until an indentor complains.
**Potential Impact:** Failures are found late, and it's hard to trace what happened when.
**Recommended Fix:**
- Add `GET /healthz`: checks the database, schema version, and cache state; reports the last mail and Telegram success or failure times.
- Prefix log lines with an ISO time stamp and request ID.
- Show mail and Telegram status on the admin dashboard.
**Fallback Recommendation:** —
**Verification Method:** Stop the database: `/healthz` reports it within a second.

## 5. Low-severity issues

**Issue ID:** CODE-020
**Severity:** Low · **Category:** Logic
**File:** `src/auth/session-auth.js` · **Line Number:** 28, 219–231
**Affected Feature:** Sign-in sessions (refresh token rotation)
**Problem:** If the browser misses the response that carried a rotated refresh cookie (network drop) and retries more than 30 s later, the old token is treated as stolen. The session is ended and logged as "token reuse detected".
**Root Cause:** Strict reuse detection with a 30 s grace window.
**Failure Scenario:** A technician on weak mobile data is signed out, and a false "stolen token" entry appears in Login activity.
**Potential Impact:** An occasional unexpected sign-out and a misleading security entry.
**Recommended Fix:** Widen the grace window to a few minutes, and label it "Signed out for safety (old token reused)".
**Fallback Recommendation:** —
**Verification Method:** Replay the previous refresh cookie after 60 s: the session continues.

**Issue ID:** CODE-021
**Severity:** Low · **Category:** Error handling
**File:** `src/auth/session-auth.js` · **Line Number:** 258–268
**Affected Feature:** Every signed-in request
**Problem:** A database error while loading the session is caught by the same `catch` as "expired token", then retried through the refresh path. The real error is hidden. A second failure surfaces as a 500; if it succeeds, the refresh token is rotated for no reason.
**Root Cause:** One `try` wraps both JWT verification and the DB lookup.
**Failure Scenario:** A brief DB error rotates tokens needlessly, adding to CODE-020's false positives.
**Potential Impact:** Minor.
**Recommended Fix:** Catch only JWT errors in that `try`.
**Fallback Recommendation:** —
**Verification Method:** Unit test: a DB error propagates without touching the refresh path.

**Issue ID:** CODE-022
**Severity:** Low · **Category:** Logic (race)
**File:** `src/routes/admin.js` · **Line Number:** 140–147, 270, 321, 355
**Affected Feature:** New technician passcodes
**Problem:** `uniquePasscode()` checks for a free code and then saves it later. Two admins creating technicians at the same moment could pick the same code. The unique index then rejects the second save with a 500, not a retry.
**Root Cause:** Check-then-insert, with no retry on `ER_DUP_ENTRY`.
**Failure Scenario:** Very rare (about 1 in 1,000,000 per pair), but the admin would see "Something went wrong".
**Potential Impact:** One failed save; nothing is corrupted.
**Recommended Fix:** Retry with a new code on duplicate `passcode_lookup`.
**Fallback Recommendation:** —
**Verification Method:** Force a collision in a test: the save succeeds with another code.

**Issue ID:** CODE-023
**Severity:** Low · **Category:** Logic (log accuracy)
**File:** `src/routes/admin.js` · **Line Number:** 355–366 (also create/edit at 280–290, 330–340)
**Affected Feature:** Log book entry for passcodes
**Problem:** The log entry says the passcode "was sent on Telegram and the technician was signed out". It is written **before** either happens, and the Telegram send may fail.
**Root Cause:** The entry is written inside the transaction; sending happens after.
**Failure Scenario:** Telegram fails, but the log book claims the code was sent.
**Potential Impact:** Misleading audit trail.
**Recommended Fix:** Word it as "passcode issued", and record the send result separately (e.g. a second entry or a `details.sent` field updated afterwards — but the log book is append-only, so use a second entry).
**Fallback Recommendation:** —
**Verification Method:** With Telegram off, the log shows "issued; Telegram message not sent".

**Issue ID:** CODE-024
**Severity:** Low · **Category:** Logic
**File:** `src/job-actions.js` · **Line Number:** 60–61, 82
**Affected Feature:** Assign technicians
**Problem:**
- If a chosen child's parent is inactive, the parent is silently left out, against the rule "a child brings its parent along".
- `assigned_at` is reset on every reassignment, which moves the job to the end of the technicians' lists and changes "assigned on" in the history.
**Root Cause:** `load(parents)` filters `active = 1`, and the UPDATE always sets `assigned_at`.
**Failure Scenario:** An inactive parent's child is assigned alone with no warning.
**Potential Impact:** Minor rule drift and confusing dates.
**Recommended Fix:** Warn (400) when a child's parent is inactive. Keep the first `assigned_at` and add `reassigned_at` if needed.
**Fallback Recommendation:** —
**Verification Method:** Deactivate a parent and assign its child: a clear message appears.

**Issue ID:** CODE-025
**Severity:** Low · **Category:** Error handling / files
**File:** `src/routes/admin.js` · **Line Number:** 1248–1290 (writeFileSync at 1273)
**Affected Feature:** Yearly preventive service reset
**Problem:**
- The CSV copy is written with `fs.writeFileSync` (blocks the event loop) **inside** the transaction. If the transaction then rolls back or retries, the file stays on disk while nothing was reset.
- The "reset allowed" check runs outside the transaction, so two simultaneous resets both pass; the second archives 0 rows and leaves an extra reset record.
**Root Cause:** File write and DB work aren't tied together, and the check isn't locked.
**Failure Scenario:** A lock-wait time-out on the final DELETE leaves an export file for a reset that never happened.
**Potential Impact:** Confusing export folder and an extra empty reset record.
**Recommended Fix:**
- Write the file asynchronously after the commit, or to a temporary name renamed after commit.
- Re-check `resetStatus()` inside the transaction with a lock.
**Fallback Recommendation:** —
**Verification Method:** Force a rollback after the write: no file is left behind.

**Issue ID:** CODE-026
**Severity:** Low · **Category:** Security (headers)
**File:** `src/server.js` · **Line Number:** 34–41
**Affected Feature:** All pages
**Problem:** There is no `Content-Security-Policy` for pages and no `Strict-Transport-Security`. Output escaping is careful (all `<%-` uses are includes, or JSON with `<` escaped), so no injection was found, but there is no second line of defence.
**Root Cause:** Not set.
**Failure Scenario:** A future template mistake becomes exploitable XSS.
**Potential Impact:** Defence in depth only.
**Recommended Fix:** Add a CSP allowing `'self'` scripts and styles (the inline JSON blocks are `type="application/json"`, so they're allowed), and HSTS when `NODE_ENV=production`.
**Fallback Recommendation:** —
**Verification Method:** Check the response headers; the browser console shows no CSP violations on every page.

**Issue ID:** CODE-027
**Severity:** Low · **Category:** Security (CSRF)
**File:** `src/auth/session-auth.js` · **Line Number:** 294–304
**Affected Feature:** All POST/PUT/DELETE
**Problem:** `sameOriginOnly` lets requests with **no** `Origin` header through. Modern browsers send `Origin` on cross-site POSTs, and cookies are `SameSite=Strict`, so this is only a gap for very old browsers.
**Root Cause:** Missing Origin is treated as same-site.
**Failure Scenario:** Theoretical, with legacy browsers.
**Potential Impact:** Very low.
**Recommended Fix:** For unsafe methods, also accept a matching `Referer` and reject when both are missing.
**Fallback Recommendation:** —
**Verification Method:** A POST with neither header gets a 403.

**Issue ID:** CODE-028
**Severity:** Low · **Category:** Security (uploads)
**File:** `src/routes/api.js`, `technician.js`, `store.js` · **Line Number:** api.js 18–31 (extension at 24); store.js 296–303
**Affected Feature:** File uploads
**Problem:** The allowed types are checked from the browser-supplied MIME type only, and the stored file name keeps the uploaded extension (e.g. `…uuid.html`). PDFs aren't checked to be PDFs. Images are safe because they are re-encoded.
**Root Cause:** Trusting the client's `Content-Type`.
**Failure Scenario:** A file labelled `application/pdf` named `x.html` is stored as `uuid.html`. It is served with `Content-Type: application/pdf`, `nosniff` and `CSP: sandbox`, so it is **not** exploitable today; only defence in depth.
**Potential Impact:** Low.
**Recommended Fix:** Check the first bytes (`%PDF-`) for PDFs, and set the stored extension from the verified type.
**Fallback Recommendation:** Reject with "Only real PDF files are allowed".
**Verification Method:** Upload an HTML file renamed `.pdf`: rejected.

**Issue ID:** CODE-029
**Severity:** Low · **Category:** Logic
**File:** `src/routes/admin.js` · **Line Number:** 731–733 (same in store.js 387–390)
**Affected Feature:** Viewing attachments
**Problem:** `Content-Disposition: inline; filename="<encodeURIComponent(name)>"` shows names like `photo%20of%20AC.jpg` when downloaded.
**Root Cause:** Should use the RFC 6266 `filename*=UTF-8''…` form.
**Failure Scenario:** Every download with spaces or non-ASCII characters.
**Potential Impact:** Cosmetic.
**Recommended Fix:** `filename="<ascii fallback>"; filename*=UTF-8''<encoded>`.
**Fallback Recommendation:** —
**Verification Method:** Download a file with spaces: the name is kept.

**Issue ID:** CODE-030
**Severity:** Low · **Category:** Error handling
**File:** `src/routes/login-activity.js` · **Line Number:** 107–116
**Affected Feature:** Admin: sign out any device
**Problem:** `opts.all[req.params.role]` with a role like `constructor` or `toString` finds a built-in object property. That passes the check and causes a SQL error (500).
**Root Cause:** Plain object lookup without `Object.hasOwn`.
**Failure Scenario:** Admin-only, so only by tampering.
**Potential Impact:** One 500 response.
**Recommended Fix:** `if (!Object.hasOwn(SESSION_TABLES, role)) return 400`.
**Fallback Recommendation:** —
**Verification Method:** POST `/admin/api/login-activity/all/sessions/constructor/<uuid>/revoke` gets a 400.

**Issue ID:** CODE-031
**Severity:** Low · **Category:** Logic
**File:** `src/server.js` · **Line Number:** 83
**Affected Feature:** Footer year
**Problem:** `app.locals.year` is computed once at start, so a process running across 31 December shows last year.
**Root Cause:** Computed once.
**Failure Scenario:** Rare on this host (processes restart when idle).
**Potential Impact:** Cosmetic.
**Recommended Fix:** Compute it per render.
**Fallback Recommendation:** —
**Verification Method:** —

**Issue ID:** CODE-032
**Severity:** Low · **Category:** Stability (database)
**File:** `src/db.js` · **Line Number:** 71–75, 96–109
**Affected Feature:** All queries
**Problem:** There is no client-side time-out per query. MariaDB's `max_statement_time` (60 s) covers slow queries, but if the network to MySQL silently stops (no reset), a query can wait until TCP keep-alive gives up (minutes). Meanwhile its connection is held, and with 10 such the pool is exhausted (then `queueLimit` gives fast 503s).
**Root Cause:** mysql2 queries have no `timeout` option set.
**Failure Scenario:** A dropped connection between the app and a remote database (e.g. the PC pointing at the live DB).
**Potential Impact:** Hanging requests for minutes.
**Recommended Fix:** Pass `{ sql, timeout: 65_000 }` to `conn.query` (slightly above the server limit).
**Fallback Recommendation:** 503 "busy".
**Verification Method:** Drop packets to MySQL mid-query: the request fails after ~65 s.

**Issue ID:** CODE-033
**Severity:** Low · **Category:** Logic (transaction retries)
**File:** `src/db.js` · **Line Number:** 150–159
**Affected Feature:** All `withTransaction` callers
**Problem:** On a deadlock the whole callback runs again. Callers must therefore not have side effects inside it. All callers were checked and comply, except the file write in CODE-025 (which is repeat-safe). This is a rule to keep, not a current bug.
**Root Cause:** By design.
**Failure Scenario:** A future change sends an email or Telegram message inside a transaction, and it is sent twice on a retry.
**Potential Impact:** Future duplicates.
**Recommended Fix:** Keep the comment; add a code-review checklist item.
**Fallback Recommendation:** —
**Verification Method:** —

**Issue ID:** CODE-034
**Severity:** Low · **Category:** Front-end reliability
**File:** `public/js/*.js` (e.g. `admin.js` 11–23, `log-book.js` 14–20) · **Line Number:** shared `api()` helpers
**Affected Feature:** All dashboard actions
**Problem:** `fetch` calls have no time-out. If the server or network hangs, buttons stay disabled and "Loading…" stays forever, with no message.
**Root Cause:** No `AbortSignal.timeout`.
**Failure Scenario:** A request stuck behind CODE-003 or CODE-004.
**Potential Impact:** The user has to reload the page.
**Recommended Fix:** `signal: AbortSignal.timeout(30000)` with the message "The server took too long. Please try again."
**Fallback Recommendation:** Re-enable the button on time-out.
**Verification Method:** Block a request in DevTools: the error shows after 30 s.

**Issue ID:** CODE-035
**Severity:** Low · **Category:** Performance
**File:** `src/auth/admin-auth.js` 8, `store-auth.js` 8, `technician-auth.js` 17
**Affected Feature:** Start-up
**Problem:** Three `bcrypt.hashSync(…, 12)` calls at import time block start-up for roughly 0.5–1 s (bcryptjs is pure JavaScript). On this host the app starts on the first visit after idle, so that visitor waits longer.
**Root Cause:** Dummy hashes computed at start-up.
**Failure Scenario:** Every cold start.
**Potential Impact:** Slower first page after idle.
**Recommended Fix:** Hard-code a precomputed dummy hash string.
**Fallback Recommendation:** —
**Verification Method:** Measure cold-start time before and after.

**Issue ID:** CODE-036
**Severity:** Low · **Category:** Configuration
**File:** `.env.example`, `README.md` · **Line Number:** README 144 vs server.js 23–28
**Affected Feature:** Set-up documentation
**Problem:**
- `.env.example` doesn't list `COMPRESS_ALL`, `TELEGRAM_MODE`, `TELEGRAM_WEBHOOK_URL` or `TELEGRAM_API_BASE`, which the code reads.
- README says to set `TRUST_PROXY=1` behind a proxy, while `server.js` says the default (`loopback`) is right for cPanel. Setting `TRUST_PROXY=1` there would let visitors fake their IP via `X-Forwarded-For` if LiteSpeed appends rather than replaces it.
**Root Cause:** Docs not updated.
**Failure Scenario:** Someone follows the README on cPanel; rate limits and login IPs become spoofable.
**Potential Impact:** Weaker rate limits; wrong IPs in Login activity.
**Recommended Fix:** Add the four names to `.env.example`; make README match `server.js` (only for a proxy on another machine).
**Fallback Recommendation:** —
**Verification Method:** Every `process.env` name appears in `.env.example`.

**Issue ID:** CODE-037
**Severity:** Low · **Category:** Dependencies
**File:** `package.json`, `package-lock.json`
**Affected Feature:** Front-end UI library and others
**Problem:**
- `bootstrap 6.0.0-alpha.1` (pre-release) has 2 moderate advisories (Toggler `data-*` handler, Datepicker options). They matter only when the page shows HTML from users, which it doesn't.
- `6.0.0-alpha.2` is available. `mysql2` 3.24.6 → 3.26.5, `nodemailer` 10.6.0 → 10.6.6 and `sharp` 0.35.5 → 0.35.6 are behind.
- `nodemailer`, `sharp`, `bwip-js`, `driver.js` and `tesseract.js` are pinned exactly, so security patches won't arrive with `npm install`.
**Root Cause:** Alpha dependency and exact pins.
**Failure Scenario:** A known bug fixed upstream stays in production.
**Potential Impact:** Low.
**Recommended Fix:** Move to bootstrap alpha.2 (or 6.0 stable when released) after testing, use `^` ranges for patch updates, and run `npm audit` monthly.
**Fallback Recommendation:** —
**Verification Method:** `npm audit --omit=dev` reports 0.

**Issue ID:** CODE-038
**Severity:** Low · **Category:** Testing
**File:** `package.json` · **Line Number:** `scripts`
**Affected Feature:** Whole project
**Problem:** There is no `test`, `lint` or `build` script, and no automated tests in the repository. Today's end-to-end checks were throwaway scripts outside the repo.
**Root Cause:** Not set up.
**Failure Scenario:** A future change breaks sign-in or stock maths and nobody finds out before deploy.
**Potential Impact:** Regressions reach production.
**Recommended Fix:** Add `npm test` with the main flows: submit, assign, issue, close, log book, sessions. Run it against a Docker MariaDB, as was done today, and add ESLint.
**Fallback Recommendation:** —
**Verification Method:** `npm test` passes in CI or before each deploy.

## 6. Infinite loop & recursion report

| Location | Kind | Can it run forever? | Verdict |
|---|---|---|---|
| `telegram.js` 224–234 `startTelegram` | `for(;;)` polling | Yes by design; waits 10–20 s on errors, but **no pause when a poll returns early** | **CODE-011** |
| `telegram.js` 185–191 `syncForCron` | `for(;;)` + drain loop | No: ends at the deadline; the drain loop ends when Telegram has nothing left | OK |
| `image-pipeline.js` 34–45 `compressImage` | `for(;;)` | No: `side` drops 400 px each pass and stops at ≤1200 | OK |
| `image-pipeline.js` 123–131 OCR | 4 rotations | No, but each pass has no time-out | CODE-008 |
| `keytag.js` 70 | `while` font shrink | No: stops at size 30 | OK |
| `db.js` 97–108 `direct` | retry loop | No: one retry, reads only | OK |
| `db.js` 150–159 `withTransaction` | retry loop | No: 3 tries, deadlock or lock-wait only | OK |
| `cache.js` 111–118 bump timer | `setInterval` 2 s | Stops once the bump succeeds; keeps retrying while MySQL is down (cheap, `unref`'d) | OK |
| `admin.js` 140–147 `uniquePasscode` | 50 tries | No | OK |
| `server.js` 120 prune | daily `setInterval` | `unref`'d; errors caught | OK |
| `public/js/stats.js` 134 | 10-min refresh | Skips hidden tabs | OK |
| `public/js/admin-sections.js` 251 | 1 s countdown | Cleared at 0 and on retry | OK |
| Recursion | none found in server code | — | OK |
| Circular imports | `db.js` ↔ `cache.js` avoided with `useVersionStore` | — | OK |

## 7. Unhandled exception report

- **Process level:** no `unhandledRejection` or `uncaughtException` handlers (CODE-013). No floating promise was found that can reject:
  - `startTelegram()` catches inside its loop;
  - `pruneLoginEvents()` catches;
  - location lookups end in `.catch(() => {})`;
  - email sends end in `.catch(log)`;
  - `sendTechnicianAlert` never throws;
  - rate-limit handlers call `record()`, which never throws.
- **Route level:** Express 5 forwards rejected async handlers to the error middleware, and every route also uses `asyncRoute` or `try/catch`. Both multer callback handlers (`api.js` 323, `technician.js` 262/311, `store.js` 310) wrap their work in `try/catch`.
- **Start-up:** `initDb()` failure exits the process (CODE-002). A missing `JWT_SECRET` or `PASSCODE_PEPPER` throws at import with a clear message (good).
- **Streams:** PDF errors after the response starts (CODE-015).

## 8. Missing error handling report

CODE-010 (email retries), CODE-014 (final error handler), CODE-015 (streams), CODE-021 (session DB errors), CODE-022 (duplicate passcode), CODE-025 (reset file write), CODE-030 (role lookup), CODE-034 (front-end time-outs).

## 9. Missing or broken fallback report

| Dependency fails | What happens now | Fallback works? | Finding |
|---|---|---|---|
| MySQL down at start | Process exits; site down | No | CODE-002 |
| MySQL down while running | Requests get 500/503; recovers when it returns | Yes (wording: CODE-014) | — |
| MySQL query hangs | Server limit 60 s; network hang: minutes | Partly | CODE-032 |
| Version bump fails | Own process stops using the cache; others stale ≤10 min | Partly | CODE-006 |
| `cache_versions` missing | Cache off, reads go to MySQL; rechecked each minute | Yes | — |
| Email provider down | Logged; email lost | No | CODE-010 |
| Telegram down | Alerts reported "failed"; admin dashboard waits 15 s | Partly | CODE-004, CODE-018 |
| Telegram returns at once | Polling loop spins | No | CODE-011 |
| IP-location services down or 429 | Location unknown; dialog slow | Partly | CODE-012 |
| OCR fails | Receipt accepted without the ARN check (intended) | Yes | — |
| OCR hangs | Request hangs | No | CODE-008 |
| Photo can't be read | 400 with a clear message | Yes | — |
| Upload too large or wrong type | 400 with a clear message; temp files removed | Yes | — |
| Double submit of job card | Same ARN returned (submission key) | Yes | — |
| Double submit of purchase or issue | Stock counted twice | No | CODE-016 |
| Browser closed mid-request | Transaction commits or rolls back as a whole | Yes | — |
| Server restart mid-request | Transaction rolled back; uploaded files orphaned | Partly | CODE-013 |
| Two schema updates at once | `GET_LOCK` makes the second wait or fail clearly | Yes | — |
| Cron `telegram-sync` overlaps the portal | 409 back-off | Yes | — |

## 10. Server crash & stability risk report

- **A single request crashing the server:** not found.
- **Memory exhaustion:** possible through large decoded images (CODE-009) and the long-lived OCR worker (CODE-008).
- **Event-loop stalls:** large PDFs (CODE-003), the synchronous CSV write (CODE-025), and cold-start hashing (CODE-035).
- **External slowness spreading to unrelated pages:** Telegram and the admin dashboard (CODE-004).
- **Recovery after temporary failures:** automatic while running; not at start-up (CODE-002).
- **Background jobs:** the daily prune and the Telegram loop are isolated from requests and catch their own errors. The cron script runs in its own process.

## 11. Memory leak & resource management report

| Item | Bounded? | Notes |
|---|---|---|
| Query cache | Yes, 32 MB LRU + TTL | Cleared when suspended |
| `geoCache` | Yes, 2,000 entries, 7-day TTL | — |
| `lockedSeen` | Yes, cleared at 5,000 | — |
| Rate-limit memory stores | Yes, per window | Reset on restart (CODE-017) |
| Tesseract worker | Not released | ~100–200 MB after the first receipt (CODE-008) |
| sharp | `cache(false)`, concurrency 1 | Pixel limit high (CODE-009) |
| DB connections | Released in `finally`; dropped ones destroyed | Pool 10, queue 100 |
| Upload temp files | Removed on every handled error | Orphaned if the process dies mid-request (CODE-013) |
| Timers | All `unref`'d or bounded | — |
| Front-end listeners | Added once per page; none in loops | — |
| `exports/` CSVs | Grow over time (by design, one per reset) | — |

## 12. API endpoint audit

| Area | Auth | Validation | Errors | Notes |
|---|---|---|---|---|
| `/api/ac-search`, `/api/job-cards-by-email` | Public, rate-limited | Yes | `next(err)` | OK |
| `/api/ac/:crew`, `/api/stats` | Public, **no rate limit** | Yes | OK | Low data sensitivity |
| `/api/job-cards/:arn` | Public, **no rate limit** | Yes | OK | **CODE-001** |
| `POST /api/job-cards` | Public, rate-limited, idempotent | Thorough | Files cleaned | OK |
| `/technician/*` | Session + same-origin | Yes | Text 500 page | CODE-008, CODE-014 |
| `/admin/*` (≈55 routes) | Session + same-origin; JSON error handler | Thorough | OK | CODE-003, CODE-004, CODE-015, CODE-022 to CODE-025 |
| `/store/*` and the shared inventory routes | Session + same-origin; JSON error handler | Thorough | OK | CODE-016 |
| `/vacation/:token/*` | Token + email OTP + 1-hour session | Yes; atomic OTP attempts | OK | CODE-017 |
| `/telegram/webhook` | Secret header, timing-safe | Body type check | Always 200 | OK |
| Login activity | Per role; admin "all" routes | Yes | OK | CODE-012, CODE-030 |
| Log book API | Admin only | Filters validated | OK | — |

**Request lifecycle:**
- Every route reached answers or calls `next()`.
- No double responses were found, except PDF errors (CODE-015).
- Body limits are Express defaults (100 KB); CSV uploads are 5 MB; files are 10–15 MB.
- CORS isn't enabled; same-origin only, which is correct.

## 13. Front-end stability audit

Plain JavaScript; no React or other framework.

**Good:**
- All dynamic HTML goes through `esc()`.
- The shared `api()` helpers handle 401 by redirecting to sign-in, and surface server messages.
- Buttons are disabled during submits on every form that writes.
- Empty and error states exist for each list.

**Gaps:**
- No request time-outs (CODE-034).
- The log book's filters reload on every keystroke after 300 ms, and a slow earlier response could overwrite a newer one. This is a minor race (part of CODE-034's fix: ignore stale responses).

## 14. Asynchronous execution & race condition report

**Correct:**
- Row locks (`FOR UPDATE`) on job cards, ACs, items, numbering counters, OTP attempts and session replacement.
- Atomic counters (`LAST_INSERT_ID`).
- An idempotent job card submission.
- Refresh-token rotation that tolerates parallel requests.

**Races found:** CODE-016 (duplicate store writes), CODE-022 (passcode pick), CODE-025 (double reset), CODE-006 (cache bump across processes).

**Promises:**
- `Promise.all` is used only where all results are needed: login-activity summary, lookups that catch their own errors, keytag images.
- CODE-018 should use `allSettled` with a cap.

## 15. Third-party integration reliability report

| Service | Time-out | Retry | Fallback | Findings |
|---|---|---|---|---|
| MySQL / MariaDB | Connect 10 s, statement 60 s, lock wait 15 s | One retry for reads; 3 for deadlocks | 503 "busy" | CODE-002, CODE-032 |
| Telegram Bot API (or relay) | 8–15 s per call | Polling back-off on errors only | Alerts reported as failed | CODE-004, CODE-011, CODE-018 |
| Microsoft 365 (SMTP or Graph) | 15–30 s | None | Logged only | CODE-010 |
| ipwho.is / ipapi.co | 4 s each | Fallback provider | Location unknown | CODE-012 |
| Tesseract (local) | None | — | Accept on failure | CODE-008 |
| sharp (local) | — | — | 400 on bad image | CODE-009 |

No API keys or tokens are logged; a Telegram failure logs only the description. Secrets are read from `.env`, which is not committed.

## 16. Security findings

| Severity | Finding |
|---|---|
| High | CODE-001 (public ARN enumeration) |
| Medium | CODE-007 (technician passcode brute force), CODE-017 (rate limits reset on restart) |
| Low | CODE-026 (CSP/HSTS), CODE-027 (missing-Origin POSTs), CODE-028 (upload type trust), CODE-030 (role lookup), CODE-036 (TRUST_PROXY guidance) |

**Verified good:**
- SQL is parameterised everywhere; table names come only from constants.
- bcrypt cost 12, constant-time dummy comparisons, HMAC passcode lookup.
- httpOnly + SameSite=Strict cookies.
- Separate JWT audiences and session tables per role, with session revocation.
- Path checks on file serving.
- CSV formula-injection guard.
- Log book is append-only, with DB triggers.
- No secrets in the repository.

**Could not verify:** whether `NODE_ENV=production` is set on the live server. Without it, cookies are not marked `Secure`.

## 17. Dependency & configuration findings

CODE-036, CODE-037.
- `engines.node >=20.9`; the server runs Node 24 (OK).
- No unused or missing packages were found (redis was removed earlier).

## 18. Build & test results

| Check | Result |
|---|---|
| `node --check` on every tracked JS file (62 files) | **Pass**: no syntax errors |
| `npm audit --omit=dev` | 1 moderate (bootstrap alpha) — CODE-037 |
| `npm outdated` | 4 packages behind (all minor or patch, plus bootstrap alpha) |
| `.env.example` vs code | 4 names missing — CODE-036 |
| Lint / type check / unit tests / build | **Not available**: no such scripts in `package.json` (CODE-038) |
| Runtime fault tests in this audit | **Not run** (audit only). Earlier today, separately: end-to-end flows, single-session sign-in, cache invalidation, log book, compression, and schema update tested on a throwaway MariaDB; all passed |

## 19. Feature-by-feature implementation assessment

| Feature | Status | Notes |
|---|---|---|
| New job card (public form, photos, AC lookup, QR) | Fully implemented | Idempotent, validated, transactional. Email has no retry (CODE-010) |
| Check status (ARN / email) | Implemented, **privacy gap** | CODE-001 |
| Home page statistics | Fully implemented | Cached; refreshes every 10 minutes |
| Admin: job cards list, view, assign, reject, PDF | Fully implemented | CODE-015, CODE-018, CODE-024 |
| Admin: sections and technicians (Telegram link, passcodes) | Fully implemented | CODE-004, CODE-022, CODE-023 |
| Admin: AC database, CSV import, keytags, history PDF | Fully implemented | CODE-003 |
| Preventive services (raise, register, receipts, yearly reset) | Fully implemented | CODE-025 |
| Memos and memo year | Fully implemented | — |
| Inventory (items, purchases, issue slips, keytags, corrections) | Fully implemented | CODE-016 |
| Technician: My Jobs, receipt upload with checks, service history | Fully implemented | CODE-008 |
| Vacation link (OTP, assign, reject) | Fully implemented | CODE-017 |
| Login activity and single session | Fully implemented | CODE-012, CODE-020 |
| Log book | Fully implemented (tested today) | CODE-023 |
| Memory cache | Implemented, small gain per hit | CODE-005, CODE-006 |
| Emails (SMTP / Graph) | Implemented, no retry | CODE-010 |
| Telegram bot (polling, cron, webhook) | Implemented | CODE-011 |
| Monitoring / health | **Missing** | CODE-019 |

## 20. Prioritized recommended fixes

1. **CODE-001:** rate-limit and reduce the public ARN lookup. *Privacy; small change.*
2. **CODE-002:** start without the database and retry `initDb`. *Availability.*
3. **CODE-004:** don't wait for Telegram when rendering the admin dashboard. *Small change, big UX gain.*
4. **CODE-003:** cap keytag PDFs, or build them off the main thread.
5. **CODE-009, CODE-008:** lower the image pixel limit; order the receipt checks; add an OCR time-out and rate limit.
6. **CODE-010:** email outbox with retries.
7. **CODE-016:** idempotency keys for purchases and issue slips.
8. **CODE-014, CODE-015:** correct status codes and stream-safe error handling.
9. **CODE-011, CODE-018, CODE-012:** Telegram poll pacing, parallel capped alerts, bounded location lookups.
10. **CODE-007, CODE-017:** shared, persistent rate limits plus a global technician sign-in budget.
11. **CODE-005, CODE-006:** make cache hits cheaper; tighten cross-process staleness.
12. **CODE-013, CODE-019:** graceful shutdown, crash logging, a health endpoint, and time-stamped logs.
13. Low items (CODE-020 to CODE-038), in any order; CODE-036 and CODE-038 first.

## Coverage matrix

| Audit Category | Status | Issues Found | Verification |
|---|---|---|---|
| Syntax & Logic | Complete | 7 (CODE-021–025, 031, 033) | `node --check` on every file; logic read by hand |
| Infinite Loops | Complete | 1 (CODE-011) | Every loop and timer listed in section 6 |
| Error Handling | Complete | 8 | Section 8; every route's error path traced |
| Fallback Mechanisms | Complete | 7 | Section 9 table; not fault-injected |
| Server Stability | Partial | 7 | Static analysis; no load or kill tests in this audit |
| API Endpoints | Complete | 9 | Section 12; every router's auth and error handler read |
| Async Operations | Complete | 4 | Locks and promise use traced |
| Frontend Stability | Partial | 1 (CODE-034 + race) | Helpers, timers and escaping surveyed; not every UI path read line by line |
| Memory Management | Complete | 2 | Section 11 |
| External Integrations | Complete | 5 | Section 15 |
| Authentication & Security | Complete | 8 | Section 16; live `NODE_ENV` not verifiable |
| Dependencies | Complete | 2 | `npm audit`, `npm outdated`, env-name diff |
| Build & Testing | Partial | 1 | No test, lint or build scripts exist to run |
| Feature Verification | Partial | — | Section 19; runtime-verified earlier today for the newest features only |

No fixes have been made. Waiting for your review and approval.
