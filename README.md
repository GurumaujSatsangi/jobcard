# IACS Online Job Card Portal

Express + EJS + MySQL/MariaDB rebuild of the IACS CREW job card portal. Frontend is plain HTML, CSS and JS on **Bootstrap 6.0.0-alpha.1** (served from `node_modules`, no CDN).

## Run

```bash
npm install
npm start          # or: npm run dev  (auto-restart on change)
```

Open http://localhost:3000. Tables are created on first start (`src/db.js`), and three sample AC records (`AC-0001` to `AC-0003`) are seeded so the CREW lookup can be tried.

`.env` needs: `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `JWT_SECRET`, `PASSCODE_PEPPER` (see `.env.example`).

> **PowerShell:** PowerShell drops the `--` in `npm run <script> -- <args>`, so npm swallows options like `--email`. In PowerShell run the scripts with node directly, e.g. `node scripts/admin.js list` instead of `npm run admin -- list`.

## Updating the live site (cPanel)

The app runs from `/home/fcroveif/home/fcroveif/jobcard` under cPanel "Setup Node.js App" (LiteSpeed). After pushing to GitHub, in cPanel **Terminal**:

```bash
cd ~/home/fcroveif/jobcard
git checkout -- package-lock.json   # Run NPM Install rewrites it, which blocks git pull
git pull
```

Then **Setup Node.js App → Run NPM Install** (needed when packages changed), and restart the app. LiteSpeed doesn't always pick up the Restart button, so stop the old process; it starts again with the new code on the next visit:

```bash
pkill -u $USER -f 'lsnode|app.cjs'
cat stderr.log   # after opening the site once; empty = started fine
```

Files under `public/` (CSS, JS) update as soon as you pull; server code only after the restart.

## Database

MariaDB 10.6+ (the live site runs MariaDB 10.11). MySQL 8 can't run the schema as it is: `arn_counters.last_value` is a reserved word there. Create an empty database with collation `utf8mb4_unicode_ci` and a user with all privileges on it. The app creates its tables on first start. Times are stored in UTC and shown in India time.

Each connection is set up with UTC, strict mode (a value that doesn't fit is an error, never silently cut off), a 15 s row-lock wait and a 60 s limit per statement. A deadlock or lock timeout re-runs the whole transaction (up to 3 tries); if the database is still busy the user sees "The system is busy right now. Please try again in a moment."

### Schema updates (migrations)

The app brings the schema up to date when it starts (`initDb` in `src/db.js`):

- Only one process at a time does this (a MySQL named lock).
- Finished one-off steps are recorded in `schema_migrations`.
- Every step can safely run again, so a start that failed half-way just carries on next time.
- A new rule that existing rows break (for example a duplicate technician mobile number) is skipped with a warning in the log, and tried again on the next start.

**A development PC connected to the live database must not change the live schema.** Set this in its `.env`:

```bash
RUN_MIGRATIONS=false
```

Then a local start only warns when the database is behind the code. To update the schema on purpose, take a backup first, then:

```bash
npm run migrate -- --check   # are updates waiting?
npm run migrate              # apply them
```

The live server has no `RUN_MIGRATIONS` set, so it applies updates itself on the first start after a deploy.

Best of all, give development its own database: a local MariaDB, or a second cPanel database restored from a backup.

### Clean-up and archives

- Sign-in sessions that ended more than 30 days ago, and vacation codes and sessions over a day old, are deleted daily, together with login history older than `LOGIN_HISTORY_DAYS`.
- The yearly preventive service reset moves every record into `preventive_services_archive` (with its `reset_id`) instead of deleting it. The CSV it downloads includes every stored column.

On cPanel:

- Create the database and user under **MySQL Databases** (cPanel adds your account prefix, e.g. `fcroveif_`).
- If the app runs on the same server (e.g. **Setup Node.js App**), use `DB_HOST=localhost`.
- If it runs elsewhere, add that machine's IP under **Remote MySQL** and use the server's hostname. The connection is unencrypted unless the server supports SSL and you set `DB_SSL=true`, so prefer running the app on the same server or connecting through an SSH tunnel.

### AC inventory

`ac_units` holds the IACS AC data sheet ("FINAL DATA-SHEET -IACS-AC"). Export its **AC** tab as CSV and load it:

```bash
npm run import:ac -- "path/to/FINAL DATA-SHEET -IACS-AC ... - AC.csv" --dry-run   # check first
npm run import:ac -- "path/to/FINAL DATA-SHEET -IACS-AC ... - AC.csv"
```

- Rows are added or updated by **CREW SR No.**, so re-running with an updated sheet is safe.
- Reserved numbers with no AC details are skipped; "Not Available" becomes empty.
- Values that can't be read (e.g. a date typed as `19.11.20224`) are left empty and listed so the sheet can be fixed.
- An AC listed on two rows (same unit for two rooms) is merged into one record.
- `QTY` and `Total` are not stored (always 1 / 1.00 in the sheet).

People can type the CREW number in full (`IACS/CREW/AC/00007`) or just the number (`7`, `00007`).

## Admin panel

Admins sign in at `/admin/login` with their official email and a password. The dashboard has three cards:

- **Manage job card applications**: every job card, filter by section and status, search by ARN or CREW number, view details and files, and assign or reassign a technician from that job's section.
- **Manage AC database**: search, add, edit and delete rows of `ac_units`. An AC with job cards or preventive services can't be deleted.
  - **Add AC** numbers the AC automatically: highest existing SR No. + 1 (e.g. after `IACS/CREW/AC/00190` comes `…00191`).
  - **Import CSV**: download the template, fill it in, upload it, check the preview, then **Import**. Blank CREW Serial No. = new AC (auto-numbered); a CREW Serial No. = update that AC (only filled-in cells change). All rows are imported together or not at all.
  - **Keytag**: a printable A6 PDF with the CREW serial number and a QR code, generated on the fly (not stored).
- **Scan QR on keytag** (job card form): reads the keytag's QR with the camera (HTTPS or localhost) or from a photo, fills the CREW Serial No. and fetches the AC details automatically.
- **Preventive service**: ACs with AMC = Yes; apply for Preventive Service 1–4 (each once per AC), assigned straight to an AC technician. The requester is the signed-in admin's profile. Technicians see these on My Jobs with a "Preventive Service" badge and close them with a receipt photo. The **Applications** tab lists all of them.
  - **Download & reset** is enabled during April (India time), once per financial year. It downloads the register as CSV, keeps a copy in `exports/`, and empties `preventive_services`. Set `PS_RESET_ALWAYS_ENABLED=true` only to test it outside April.

Manage admins from the command line (the profile is used on preventive services):

```bash
npm run admin -- create --name "Jane Doe" --email jane.doe@iacs.res.in --phone 1703 --department "Workshop"
npm run admin -- set-password --email jane.doe@iacs.res.in     # choose your own, typed hidden
npm run admin -- reset-password --email jane.doe@iacs.res.in   # random, printed once
npm run admin -- update --email jane.doe@iacs.res.in --phone 1704
npm run admin -- deactivate --email jane.doe@iacs.res.in
npm run admin -- list
```

## Technicians

Technicians log in at `/technician/login` with a 6-digit passcode (no user ID). They see only open job cards that are **assigned to them** and in **their own section**. Uploading a photo or PDF of the signed receipt closes the job card (`APPLICATION CLOSED`).

Until the admin panel exists, manage accounts from the command line:

```bash
npm run technician -- create --name "Ramesh Das" --phone 2239 --section AC_REFRIGERATION
npm run technician -- reset-passcode --id 3
npm run technician -- deactivate --id 3
npm run technician -- list
```

The passcode is printed once and stored only as a hash. For local testing, `npm run seed:demo` creates two demo technicians and job cards (passcodes are at the top of `scripts/seed-demo.js`).

### How login works

- The passcode is found by HMAC (`PASSCODE_PEPPER`) and checked against a bcrypt hash. Wrong attempts are rate-limited (10 per 15 minutes per IP, and 200 a day for everyone together; see "Rate limits").
- A successful login creates a row in `technician_sessions` and sets two httpOnly, SameSite=Strict cookies:
  - `jc_tat`: access token, a JWT valid for 15 minutes.
  - `jc_trt`: refresh token, valid for 7 days, stored only as a SHA-256 hash.
- When the access token expires, the refresh token is swapped for a new pair (rotation). Replaying an old refresh token revokes the session.
- Logging out, resetting a passcode or deactivating a technician revokes their sessions at once.
- Set `NODE_ENV=production` so cookies are HTTPS-only. Leave `TRUST_PROXY` unset on cPanel (the default trusts only LiteSpeed on the same machine); set it only behind a proxy on another machine, or visitors could fake their IP address.

### Rate limits

Counts are kept in MySQL (`rate_limits`, hashed keys, no IP addresses or
emails), so they are shared by every portal process and survive restarts
(cPanel stops an idle portal after 5 minutes, which used to reset them).

| What | Limit |
|---|---|
| Check status by ARN (public) | 20 per 10 minutes and 200 a day per IP address |
| Admin / store sign-in | 10 wrong passwords per 15 minutes per IP, and 10 per 15 minutes per account (from any IP) |
| Technician sign-in | 10 wrong passcodes per 15 minutes per IP; after 200 wrong passcodes in a day, technician sign-in pauses for everyone until the day is over (signed-in technicians stay signed in) |
| Vacation link | 6 code requests and 15 code attempts per 15 minutes per IP; 15 codes a day per link (5 tries each) |
| Receipt uploads | 20 per 15 minutes per technician |
| AC search, email search, AC details, statistics | 20-60 per minute per IP |
| New job cards | 15 per 15 minutes per IP |

Limits are per IP address because a device can't be recognised reliably (a
script simply doesn't keep cookies). A whole office behind one address
shares the ARN limit, which is why it is 20, not 3.

### Health check

`GET /healthz` answers 200 when the database is reachable, 503 when not (or
while the portal is still starting). It also shows whether the cache works,
how many emails are waiting or failed, and when Telegram last answered.
Every server log line starts with the time (UTC).

## Structure

```
src/server.js         Express app, static files, EJS
src/db.js             mysql2 pool + schema (ac_units, job_cards, technicians, sessions, ARN counter)
src/constants.js      Sections, item types, help-desk details
src/routes/api.js     JSON API + file uploads (multer -> uploads/)
src/routes/technician.js  Technician login, job list, receipt upload
src/auth/             Passcode check, JWT access + rotating refresh tokens
scripts/              Technician account CLI, demo seed
views/                index.ejs + partials (head, header, footer, two dialogs)
public/css/app.css    Theme on top of Bootstrap
public/js/app.js      Dialog logic, CREW lookup, validation, light/dark toggle
```

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/ac/:crew` | AC details for a CREW Serial Number (+ any active job card ARN) |
| POST | `/api/job-cards` | Submit a job card (multipart, up to 5 files, 10 MB each, JPG/PNG/WEBP/PDF) |
| GET | `/api/job-cards/:arn` | Status of a job card |

ARNs look like `JC2026000001`. Only one open job card is allowed per AC.

## Bootstrap 6 notes

Bootstrap 6 is still alpha and differs from v5: modals are native `<dialog class="dialog">` opened with `data-bs-toggle="dialog"`; radios use `class="radio"`; buttons are `btn btn-solid theme-primary`; responsive classes use `md:col-6`; the JS bundle is an ES module (`<script type="module">`).

## Cache, compression and sign-in sessions

**Query cache.** Each portal process keeps copies of what the portal reads
most (AC details, job card lists and status, preventive services,
technicians, inventory, memos, home page counts) in its own memory. MySQL
stays the master copy. Nothing outside the server is used: the hosting blocks
outgoing connections to Redis, so Redis is no longer used.

- **No stale data.** Every table has a version number in the
  `cache_versions` table. Every insert, update or delete made through
  `src/db.js` (the portal, the vacation link, the Telegram cron job, the
  import scripts) raises the version of the tables it changed as soon as it is
  saved, before the page answers. Before a copy is used, its versions are
  checked (one tiny query on the local MySQL), so every portal process sees a
  change at once, even when cPanel runs several.
- **Changes made outside the portal** (phpMyAdmin) aren't seen by the cache:
  run `node scripts/cache.js flush` afterwards. Copies also expire after
  2 minutes anyway.
- If `cache_versions` is missing (schema not updated yet) or can't be read,
  the portal simply reads MySQL directly.
- Versions read in the last half second are reused, so a page with several
  cached queries reads them once. Another process's change shows up within
  that half second (`CACHE_VERSION_REUSE_MS`, 500; 0 reads them every time).
- `CACHE_ENABLED=false` turns it off; `CACHE_TTL_SECONDS` (120) and
  `CACHE_MEMORY_MB` (32 per process) tune it.
- **Check it:** `node scripts/cache.js status`.
- **Measure it:** `node scripts/benchmark.js` writes
  `exports/cache-latency-report.pdf`: the time each service takes straight
  from MySQL and through the cache. Run it on the server for production
  numbers. It only reads data (and raises the `_all` version once, which
  makes the portal re-read its cached data).

**Compression and browser caching.** Scripts, styles and `/vendor` files are
sent compressed (Brotli or gzip, usually 70-80% smaller). Pages and JSON are
left for LiteSpeed to compress: its firewall refuses some compressed pages
with a blank 403 (set `COMPRESS_ALL=true` where there is no such firewall). Browsers keep Bootstrap,
icons, the other `/vendor` libraries and images for a week without asking
again. The portal's own scripts and styles (`/js`, `/css`) are kept too but
checked on every use (an unchanged file costs a tiny "304 Not Modified"), so
after an update nobody runs old code. After upgrading Bootstrap or another
`/vendor` library, some browsers may keep the old copy for up to a week:
ask users to press Ctrl+F5 if a page looks broken.

**Sign-in sessions.** One session per account: signing in on a new device
(or browser) signs the account out everywhere else. The other device is sent
to the sign-in page with "You were signed out because your account was signed
in on another device.", and the login history records it ("Signed out
remotely: Signed in on another device"). Sessions are always read from MySQL,
so signing out, signing a device out remotely or deactivating an account takes
effect immediately.

## Login activity (login history)

Every sign-in, wrong password / passcode, lockout (too many attempts),
sign-out, remote sign-out and stolen-token detection of admins, technicians
and store users is recorded in `login_events` with the time, IP address,
browser and device, and the approximate location (city, region, country,
internet provider) looked up from the IP. A sign-in from a city the account
has never used before is marked **New location**. Passcodes and passwords are
never recorded.

- **Admin:** dashboard card **Login activity**: own devices and history, plus
  **All users' history** (search and filters) and **All signed-in devices**,
  with **Sign out** for any device.
- **Technician** and **store:** **Login activity** on their dashboards: their
  signed-in devices (sign out other devices) and their own history.
- Locations come from ipwho.is (fallback ipapi.co) after the response is sent,
  so sign-in is never slower; set `GEOIP_LOOKUP=false` to turn lookups off.
- History older than `LOGIN_HISTORY_DAYS` (default 365) is deleted daily.
- The visitor's IP is read from LiteSpeed's `X-Forwarded-For` header only when
  the request comes from the same machine (`trust proxy` = loopback); set
  `TRUST_PROXY` if the portal runs behind a proxy on another machine.

## Log book (admin and store activity)

Every change made by an admin, the store or a vacation link is recorded in
`activity_log` (`src/activity-log.js`): who did it, when, from which IP and
device, what it concerned (ARN, CREW number, item code, technician, memo…), a
plain-language summary, and the old and new values as JSON.

- Recorded: assigning and rejecting job cards; adding, editing, deactivating,
  reactivating and deleting technicians and giving or resetting passcodes; AC
  add / edit / delete / CSV import; preventive services raised and the yearly
  reset; memos and the memo year; inventory items, purchases, stock
  corrections and material issue slips (new and edited); vacation links turned
  on, re-sent and turned off. Sign-ins are in **Login activity** instead.
- Each entry is written in the same database transaction as the change, so a
  change is never saved without its entry, and a refused change leaves none.
- The schema update adds triggers that make the database refuse `UPDATE` and
  `DELETE` on `activity_log`. If the database user isn't allowed to create
  triggers it prints a warning and the log book still works.
- Kept forever. Passcodes and passwords are never recorded.
- **Admin:** dashboard card **Log book**: search, filter by person, action and
  dates, see the old and new values, and **Download CSV** of the filtered list.

## Telegram job alerts for technicians

When a job card (ARN) or preventive service is assigned, the technician gets a
Telegram message from the portal's bot with the ARN, indentor, place and work.
If a job is reassigned, the previous technician is told too.

A bot can only message people who have started it, and Telegram doesn't let
bots look people up by phone number. So each technician links themselves once:

1. Create a bot with @BotFather and put its token in `.env`, then restart the app:
   ```
   TELEGRAM_BOT_TOKEN=<token from @BotFather>
   ```
2. The technician opens the bot on Telegram, taps **Start**, then
   **Share my mobile number**.
3. The admin adds the technician (Admin → Manage sections → Manage technicians)
   with that mobile number. If the number hasn't been shared with the bot yet,
   the account is not created and the admin can retry after 120 seconds.

Technician accounts made before this (without a mobile number) still work but
get no alerts until an admin adds their mobile number. A technician who shares
their number after their account exists is linked automatically.

The portal reads the bot's messages from Telegram (getUpdates) while it runs.
On cPanel the portal is stopped when idle, so **add a cron job** that answers
the bot every minute even while the portal is asleep (cPanel > Cron Jobs,
"Once Per Minute"):

```
cd /home/fcroveif/home/fcroveif/jobcard && /home/fcroveif/nodevenv/home/fcroveif/jobcard/24/bin/node scripts/telegram-sync.js >> telegram-sync.log 2>&1
```

Without it, a technician who shares their number while the portal is asleep
gets no reply until someone opens the portal (and after 24 hours Telegram
drops the message). The same job sends emails waiting for a retry (see
below). `telegram-sync.log` lists how many messages each run handled, and any
errors.

**Emails are retried.** Every email to an indentor is saved in
`email_outbox` before it is sent. If sending fails it is tried again after
1, 5, 15 and 30 minutes, then 1, 2 and 4 hours (8 tries), by the portal and
by the cron job above. Sent emails are kept 30 days, failed ones 90.
`/healthz` shows how many are waiting or failed.

**If the hosting blocks Telegram** (on the server,
`curl -m 15 https://api.telegram.org/` times out), the portal can neither send
alerts nor read messages. Either ask the hosting provider to allow connections
to `api.telegram.org` (Telegram uses `149.154.160.0/20` and `91.108.4.0/22`),
or relay through a Cloudflare Worker: see `scripts/telegram-relay-worker.js`
and set `TELEGRAM_API_BASE` in `.env`.

A webhook (`TELEGRAM_MODE=webhook`, `TELEGRAM_WEBHOOK_URL=https://<site>/telegram/webhook`)
is supported but off by default: the current hosting doesn't let Telegram's
servers connect to the site ("Connection timed out" in getWebhookInfo), and
while a webhook is set getUpdates can't be used. Without `TELEGRAM_MODE=webhook`
the portal removes any webhook it finds at start-up.

## Photo checks and compression

Every uploaded photo (job card attachments, technician receipts, store PO /
invoice photos) is turned the right way up, shrunk to at most 2000 px and saved
as a JPEG under about 400 KB. PDFs are kept as they are.

Technician receipt photos are also checked before the job is closed
(`src/image-pipeline.js`, using `sharp` and `tesseract.js`, all on the server):

- too small, too dark, or blank/washed out -> refused with a "take it again" message;
- the ARN printed on the receipt is read (OCR). If it shows a different ARN, or
  the ARN can't be read (blurry, cut off), the photo is refused.
- Preventive service receipts get the photo checks only (they have no printed
  reference number yet).

These packages need **Node.js 20.9 or newer** (select it in cPanel -> Setup
Node.js App) and **Run NPM Install** after pulling. Reading a receipt takes a
few seconds.

## Email notifications (Outlook / Microsoft 365)

Indentors get an email when they submit a job card and when a technician is
assigned (name, IACS / AMC Staff, contact), with a "Check application status"
button. Emails are sent from one Outlook mailbox (`src/mailer.js`), in the
background: a mail problem never blocks a submission; it is only logged. Until
email is set up in `.env`, no emails are sent.

### Option A: SMTP (mailbox login and password)

1. Put these in `.env` and restart the app:
   ```
   MAIL_FROM=onlinejobcard@iacs.res.in
   SMTP_USER=onlinejobcard@iacs.res.in
   SMTP_PASS=<the mailbox password>
   APP_URL=https://<portal address>
   ```
   (SMTP_HOST defaults to smtp.office365.com and SMTP_PORT to 587.)
2. Test it: `node scripts/test-email.js you@iacs.res.in`.
3. If it says Microsoft refused the password login ("basic authentication is
   disabled" / 5.7.139), Microsoft 365 has switched off password logins for
   SMTP on this mailbox or organisation. The IT admin can turn on
   "Authenticated SMTP" for the mailbox if the organisation still allows it;
   otherwise use option B. If the account uses MFA, use an app password.

### Option B: Microsoft Graph (recommended by Microsoft; no mailbox password)

1. Ask the IACS Microsoft 365 admin (IT) to do steps 2-6 in the Microsoft Entra
   admin centre (https://entra.microsoft.com) with an admin account.
2. App registrations -> New registration. Name: "IACS Job Card Portal".
   Supported account types: this organisation only. No redirect URI. Register.
3. Copy the **Application (client) ID** and **Directory (tenant) ID** shown.
4. Certificates & secrets -> New client secret (e.g. 24 months) -> copy the
   **Value** straight away (it is shown only once).
5. API permissions -> Add a permission -> Microsoft Graph -> Application
   permissions -> **Mail.Send** -> Add, then **Grant admin consent**.
6. Recommended: limit the app to the one sending mailbox only (Exchange Online
   PowerShell: an Application Access Policy, or RBAC for Applications).
7. Put the values in `.env` (leave SMTP_USER / SMTP_PASS empty) and restart:
   ```
   MS_TENANT_ID=<Directory (tenant) ID>
   MS_CLIENT_ID=<Application (client) ID>
   MS_CLIENT_SECRET=<client secret value>
   MAIL_FROM=onlinejobcard@iacs.res.in
   APP_URL=https://<portal address>
   ```
8. Test it: `node scripts/test-email.js you@iacs.res.in`. The secret expires on
   the date chosen in step 4; make a new one before then.

If both are filled in, SMTP is used.
