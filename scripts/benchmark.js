// Latency report: how long each portal service takes to load its data
// straight from MySQL ("before caching") and through the Redis cache ("after
// caching"), as a PDF.
//
//   node scripts/benchmark.js [output.pdf] [--runs=20]
//
// Run it on the server (cPanel terminal) for production numbers: there MySQL
// is on the same machine, so its round trip is much shorter than from a PC.
//
// Read-only: it only runs the SELECTs the portal runs (with sample ARNs, CREW
// numbers, etc. taken from the database). It uses its own Redis key prefix,
// so it never touches the portal's live cache, and removes its keys at the end.
import "dotenv/config";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";

process.env.REDIS_PREFIX = "jcbench:"; // before cache.js is loaded
const { query, cachedQuery, pool } = await import("../src/db.js");
const cache = await import("../src/cache.js");
const { techniciansOfJob } = await import("../src/assignments.js");
const { techniciansFor } = await import("../src/job-actions.js");
const { techNamesSql, visibleToTechSql } = await import("../src/assignments.js");
const { STATUS, PS_STATUS } = await import("../src/constants.js");

const args = process.argv.slice(2);
const RUNS = Math.max(5, Math.min(200, Number(args.find((a) => a.startsWith("--runs="))?.slice(7)) || 20));
const OUT = path.resolve(args.find((a) => !a.startsWith("--")) ?? "exports/cache-latency-report.pdf");

if (!cache.redisConfigured()) {
  console.error("REDIS_URL is not set in .env: nothing to compare.");
  process.exit(1);
}

// ---------- sample values from the database ----------

const one = async (sql) => (await query(sql)).rows[0] ?? {};
const sample = {
  crew: (await one("SELECT crew_serial_number AS v FROM ac_units ORDER BY sr_no DESC LIMIT 1")).v,
  inCharge: String((await one("SELECT in_charge AS v FROM ac_units WHERE in_charge IS NOT NULL AND CHAR_LENGTH(in_charge) >= 4 ORDER BY sr_no LIMIT 1")).v ?? "prof").split(" ").find((w) => w.length >= 3) ?? "prof",
  job: await one("SELECT id, arn, email, section FROM job_cards ORDER BY id DESC LIMIT 1"),
  tech: await one("SELECT id, section FROM technician_accounts WHERE active = 1 AND passcode_hash IS NOT NULL ORDER BY id LIMIT 1"),
  item: (await one("SELECT id AS v FROM inventory_items ORDER BY id LIMIT 1")).v,
  adminSid: (await one("SELECT id AS v FROM admin_sessions ORDER BY last_used_at DESC LIMIT 1")).v,
};

// ---------- the services (same SQL as the routes) ----------

const PAGE = 20;
const services = [
  {
    group: "Public pages", name: "AC lookup by CREW serial number", where: "New job card form: GET /api/ac/:crew",
    run: async (q) => {
      const { rows } = await q("SELECT * FROM ac_units WHERE crew_serial_number = ?", [sample.crew]);
      await q("SELECT arn FROM job_cards WHERE crew_serial_number = ? AND status NOT IN (?, ?) LIMIT 1", [rows[0]?.crew_serial_number, STATUS.CLOSED, STATUS.REJECTED]);
    },
  },
  {
    group: "Public pages", name: "AC search by in-charge name", where: "New job card form: GET /api/ac-search",
    run: (q) => q(`SELECT crew_serial_number, in_charge, school, room_number, brand FROM ac_units
                    WHERE in_charge LIKE ? ORDER BY in_charge, room_number, sr_no LIMIT 51`, [`%${sample.inCharge}%`]),
  },
  {
    group: "Public pages", name: "Check status by ARN", where: "Dashboard: GET /api/job-cards/:arn",
    run: async (q) => {
      const { rows: [jc] } = await q("SELECT jc.* FROM job_cards jc WHERE jc.arn = ?", [sample.job.arn]);
      await techniciansOfJob(jc.id, q);
    },
  },
  {
    group: "Public pages", name: "Check status by email", where: "Dashboard: GET /api/job-cards-by-email",
    run: (q) => q(`SELECT arn, first_name, last_name, section, created_at
         FROM job_cards WHERE email = ?
        ORDER BY created_at DESC LIMIT 50`, [sample.job.email]),
  },
  {
    group: "Public pages", name: "Home page statistics", where: "Home page charts: GET /api/stats",
    run: async (q) => {
      await q("SELECT section, COUNT(*) AS n FROM job_cards GROUP BY section");
      await q("SELECT COUNT(*) AS n FROM preventive_services");
    },
  },
  {
    group: "Sign-in", name: "Sign-in session check", where: "Every signed-in page and API call",
    run: (q, mode) => {
      const sql = `SELECT s.*, a.id AS account_id, a.active AS account_active, a.name, a.email, a.contact_number, a.department
         FROM admin_sessions s JOIN admin_accounts a ON a.id = s.admin_id WHERE s.id = ?`;
      if (mode === "before") return q(sql, [sample.adminSid]);
      return cache.cached(cache.redisKey("sess", "admin", sample.adminSid), ["admin_sessions", "admin_accounts"],
        async () => (await query(sql, [sample.adminSid])).rows[0] ?? null, { force: true, ttl: 900 });
    },
  },
  {
    group: "Admin", name: "Manage job card applications (list)", where: "GET /admin/api/job-cards",
    run: async (q) => {
      await q("SELECT COUNT(*) AS n FROM job_cards jc ", []);
      await q(`SELECT jc.arn, jc.created_at, jc.first_name, jc.last_name, jc.department, jc.section,
            jc.crew_serial_number, jc.status, jc.technician_id, jc.assigned_at, ${techNamesSql()} AS technician
       FROM job_cards jc
      ORDER BY jc.created_at DESC
      LIMIT ? OFFSET ?`, [PAGE, 0]);
    },
  },
  {
    group: "Admin", name: "Open one job card application", where: "GET /admin/api/job-cards/:arn",
    run: async (q) => {
      const { rows: [jc] } = await q("SELECT jc.* FROM job_cards jc WHERE jc.arn = ?", [sample.job.arn]);
      await q("SELECT id, original_name, mime_type, size_bytes, kind, uploaded_at FROM job_card_attachments WHERE job_card_id = ? ORDER BY id", [jc.id]);
      await techniciansOfJob(jc.id, q);
      await q("SELECT id, name, phone, mobile, role, parent_id FROM technician_accounts WHERE section = ? AND active = 1 ORDER BY name", [jc.section]);
    },
  },
  {
    group: "Admin", name: "Manage AC database (list)", where: "GET /admin/api/ac-units",
    run: async (q) => {
      await q("SELECT COUNT(*) AS n FROM ac_units WHERE 1=1 ", []);
      await q(`SELECT sr_no, crew_serial_number, brand, ac_type, capacity_tr, room_number, in_charge, school, amc
       FROM ac_units WHERE 1=1
      ORDER BY sr_no LIMIT ? OFFSET ?`, [PAGE, 0]);
    },
  },
  {
    group: "Admin", name: "Search the AC database", where: "GET /admin/api/ac-units?q=",
    run: async (q) => {
      const like = `%${sample.inCharge}%`;
      const cond = "AND (crew_serial_number LIKE ? OR crew_serial_number = ? OR room_number LIKE ?\n              OR in_charge LIKE ? OR school LIKE ? OR brand LIKE ?)";
      const a = [like, sample.inCharge, like, like, like, like];
      await q(`SELECT COUNT(*) AS n FROM ac_units WHERE 1=1 ${cond}`, a);
      await q(`SELECT sr_no, crew_serial_number, brand, ac_type, capacity_tr, room_number, in_charge, school, amc
       FROM ac_units WHERE 1=1 ${cond}
      ORDER BY sr_no LIMIT ? OFFSET ?`, [...a, PAGE, 0]);
    },
  },
  {
    group: "Admin", name: "Preventive service: ACs under AMC", where: "GET /admin/api/preventive/acs",
    run: async (q) => {
      await q("SELECT COUNT(*) AS n FROM ac_units a WHERE a.amc = 'Yes'  ", []);
      await q(`SELECT a.sr_no, a.crew_serial_number, a.brand, a.capacity_tr, a.room_number, a.in_charge, a.school,
            a.amc_end_date, GROUP_CONCAT(DISTINCT ps.service_type ORDER BY ps.service_type) AS done,
            GROUP_CONCAT(DISTINCT IF(ps.status = '${PS_STATUS.CLOSED}', ps.service_type, NULL) ORDER BY ps.service_type) AS completed
       FROM ac_units a LEFT JOIN preventive_services ps ON ps.crew_serial_number = a.crew_serial_number
       WHERE a.amc = 'Yes'
      GROUP BY a.crew_serial_number
      ORDER BY a.sr_no LIMIT ? OFFSET ?`, [PAGE, 0]);
    },
  },
  {
    group: "Admin", name: "Preventive service register (list)", where: "GET /admin/api/preventive/services",
    run: async (q) => {
      await q("SELECT COUNT(*) AS n FROM preventive_services ps ", []);
      await q(`SELECT ps.*, a.room_number, a.school
       FROM preventive_services ps JOIN ac_units a ON a.crew_serial_number = ps.crew_serial_number

      ORDER BY (ps.ref LIKE 'WS/AC/P/%') DESC, CAST(SUBSTRING_INDEX(ps.ref, '/', -1) AS UNSIGNED) DESC, ps.created_at DESC, ps.id DESC
      LIMIT ? OFFSET ?`, [PAGE, 0]);
    },
  },
  {
    group: "Admin", name: "Manage sections (technician counts)", where: "GET /admin/api/sections",
    run: (q) => q(`SELECT section, SUM(active = 1) AS active, SUM(active = 1 AND role = 'CHILD') AS children
       FROM technician_accounts GROUP BY section`),
  },
  {
    group: "Admin", name: "Technicians of a section", where: "GET /admin/api/sections/:section/technicians",
    run: (q) => q("SELECT * FROM technician_accounts WHERE section = ? ORDER BY active DESC, name", [sample.tech.section]),
  },
  {
    group: "Technician", name: "My Jobs (jobs + preventive services)", where: "GET /technician",
    run: async (q) => {
      await q(`SELECT jc.arn, jc.first_name, jc.last_name, jc.contact_number, jc.department, jc.crew_serial_number,
            jc.description, jc.assigned_at, ${techNamesSql("jc")} AS team
       FROM job_cards jc
      WHERE ${visibleToTechSql("jc")} AND jc.section = ? AND jc.status <> ? AND jc.assigned_at IS NOT NULL
      ORDER BY jc.assigned_at ASC`, [sample.tech.id, sample.tech.id, sample.tech.section, STATUS.CLOSED]);
      await q(`SELECT ps.ref, ps.service_type, ps.assigned_at, ps.requester_name, ps.requester_contact,
            ps.crew_serial_number, a.room_number, a.school, a.in_charge, ps.technician_name
       FROM preventive_services ps JOIN ac_units a ON a.crew_serial_number = ps.crew_serial_number
      WHERE ps.technician_id IN (SELECT id FROM (SELECT id FROM technician_accounts WHERE id = ? OR parent_id = ?) own) AND ps.status = ?`,
      [sample.tech.id, sample.tech.id, PS_STATUS.ASSIGNED]);
    },
  },
  {
    group: "Store", name: "Inventory item list (all items)", where: "GET /store/api/inventory/items",
    run: (q) => q(`SELECT id, item_code, item_name, make, unit, decimal_allowed, quantity FROM inventory_items
      WHERE active = 1
      ORDER BY item_code LIMIT 2000`, []),
  },
  {
    group: "Store", name: "One inventory item with purchases", where: "GET /store/api/inventory/items/:id",
    run: async (q) => {
      await q("SELECT * FROM inventory_items WHERE id = ?", [sample.item]);
      await q("SELECT * FROM inventory_purchases WHERE item_id = ? ORDER BY created_at DESC, id DESC", [sample.item]);
    },
  },
  {
    group: "Store", name: "Memo record book", where: "GET /store/api/memos",
    run: (q) => q("SELECT * FROM store_memos ORDER BY memo_date DESC, id DESC"),
  },
];

// ---------- measuring ----------

const plain = (sql, p) => query(sql, p);
const viaCache = (sql, p) => cachedQuery(sql, p);
const stats = (ts) => {
  const s = [...ts].sort((a, b) => a - b);
  return { median: s[Math.floor(s.length / 2)], p95: s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)], min: s[0] };
};
async function time(fn, before) {
  const ts = [];
  for (let i = 0; i < RUNS; i++) {
    if (before) await before();
    const t = performance.now();
    await fn();
    ts.push(performance.now() - t);
  }
  return stats(ts);
}
async function ping(fn) {
  const ts = [];
  for (let i = 0; i < 15; i++) { const t = performance.now(); await fn(); ts.push(performance.now() - t); }
  return stats(ts).median;
}

console.log(`Measuring ${services.length} services, ${RUNS} runs each...`);
await query("SELECT 1");
await cache.tryRedis((c) => c.ping());
const env = {
  host: os.hostname(),
  when: new Date(),
  runs: RUNS,
  mysqlPing: await ping(() => query("SELECT 1")),
  redisPing: await ping(() => cache.tryRedis((c) => c.ping())),
  rows: Object.fromEntries(await Promise.all(["ac_units", "job_cards", "preventive_services", "inventory_items", "technician_accounts", "store_memos"]
    .map(async (t) => [t, Number((await one(`SELECT COUNT(*) AS v FROM ${t}`)).v)]))),
};

const results = [];
for (const s of services) {
  // Before: straight from MySQL (the cache switched off).
  process.env.CACHE_ENABLED = "false";
  await s.run(plain, "before"); // warm the MySQL connection / query cache
  const before = await time(() => s.run(plain, "before"));
  // After, first visit after any change: the cache has to be refilled.
  process.env.CACHE_ENABLED = "true";
  const miss = await time(() => s.run(viaCache, "after"), () => cache.flushCache());
  // After, first visit after the portal (re)started: answered from the shared Redis copy.
  await s.run(viaCache, "after");
  const shared = await time(() => s.run(viaCache, "after"), () => cache.clearMemory());
  // After, normal visits: answered from this process's memory (versions kept current through Redis).
  await s.run(viaCache, "after");
  const after = await time(() => s.run(viaCache, "after"));
  results.push({ ...s, run: undefined, before, after, shared, miss });
  console.log(`${s.name.padEnd(48)} before ${before.median.toFixed(2).padStart(8)} ms   after ${after.median.toFixed(3).padStart(7)} ms   restart ${shared.median.toFixed(1).padStart(6)} ms   change ${miss.median.toFixed(1).padStart(6)} ms`);
}

// Clean up this script's keys.
await cache.tryRedis(async (c) => {
  const keys = [];
  for await (const batch of c.scanIterator({ MATCH: "jcbench:*", COUNT: 500 })) keys.push(...[].concat(batch));
  for (let i = 0; i < keys.length; i += 500) await c.del(keys.slice(i, i + 500));
});
await pool.end();

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT.replace(/\.pdf$/i, ".json"), JSON.stringify({ env, results }, null, 2));
await writePdf(OUT, env, results);
console.log(`\nReport: ${OUT}`);

// ---------- PDF ----------

function writePdf(file, env, results) {
  const M = 42;
  const doc = new PDFDocument({ size: "A4", margins: { top: M, bottom: 50, left: M, right: M }, bufferPages: true,
    info: { Title: "Portal latency: before and after Redis caching", Author: "IACS Workshop Online Job Card Portal" } });
  const W = doc.page.width - M * 2;
  const INK = "#111827", MUTED = "#6b7280", LINE = "#d1d5db", HEAD = "#1f3a5f", ZEBRA = "#f3f4f6", GOOD = "#166534", BAD = "#b91c1c";
  const ms = (v) => (v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2));
  const when = env.when.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "long", timeStyle: "short" });

  // Title
  const logo = path.resolve("public", "img", "logo-bw.png");
  if (fs.existsSync(logo)) doc.image(logo, M, M - 4, { height: 34 });
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(17).text("Portal latency: before and after Redis caching", M + (fs.existsSync(logo) ? 44 : 0), M);
  doc.font("Helvetica").fontSize(9.5).fillColor(MUTED).text(`IACS Online Job Card Portal  ·  measured ${when} (IST) on ${env.host}`);
  doc.moveDown(1.2);

  // Summary
  const sumB = results.reduce((a, r) => a + r.before.median, 0);
  const sumA = results.reduce((a, r) => a + r.after.median, 0);
  const faster = results.filter((r) => r.after.median < r.before.median).length;
  const box = (x, y, w, label, value, color = INK) => {
    doc.roundedRect(x, y, w, 52, 6).fillAndStroke("#f9fafb", LINE);
    doc.fillColor(MUTED).font("Helvetica").fontSize(8.5).text(label, x + 10, y + 9, { width: w - 20 });
    doc.fillColor(color).font("Helvetica-Bold").fontSize(15).text(value, x + 10, y + 25, { width: w - 20 });
  };
  const y0 = doc.y, bw = (W - 24) / 4;
  box(M, y0, bw, "Services measured", String(results.length));
  box(M + (bw + 8), y0, bw, "Faster with the cache", `${faster} of ${results.length}`, faster ? GOOD : BAD);
  box(M + (bw + 8) * 2, y0, bw, "Total, before (median)", `${ms(sumB)} ms`);
  box(M + (bw + 8) * 3, y0, bw, "Total, after (median)", `${ms(sumA)} ms`, sumA < sumB ? GOOD : BAD);
  doc.y = y0 + 64;

  doc.fillColor(INK).font("Helvetica-Bold").fontSize(11).text("How it was measured", M, doc.y);
  doc.font("Helvetica").fontSize(9).fillColor(INK).text(
    `Each service ran the same database reads the portal runs for that screen, ${env.runs} times in a row; the table shows the median ` +
    "(typical) time and the 95th percentile (slow case) in milliseconds. Before: the cache switched off, every read goes to MySQL. " +
    "After: the normal case, answered from the portal's memory with no network trip (Redis keeps every copy current). After a " +
    "restart: the first visit after the portal was started again (cPanel stops it when idle), answered from the shared copy in " +
    "Redis. After a change: the first visit after the data it shows changed (new job card, edit, assignment...), read from MySQL " +
    "again and saved in the cache. Times cover loading the data, not the browser drawing the page.", { width: W, lineGap: 1.5 });
  doc.moveDown(0.6);
  doc.text(`Round trip from this machine: MySQL ${ms(env.mysqlPing)} ms, Redis ${ms(env.redisPing)} ms.  Rows: ` +
    Object.entries(env.rows).map(([t, n]) => `${t} ${n}`).join(", ") + ".", { width: W, lineGap: 1.5 });
  doc.moveDown(1);

  // Table
  const cols = [
    { label: "Service", w: 0.32 },
    { label: "Before\nmedian", w: 0.095, num: true },
    { label: "After\nmedian", w: 0.095, num: true },
    { label: "Speed-up", w: 0.11, num: true },
    { label: "Before\np95", w: 0.085, num: true },
    { label: "After\np95", w: 0.085, num: true },
    { label: "After a\nrestart", w: 0.1, num: true },
    { label: "After a\nchange", w: 0.11, num: true },
  ].map((c) => ({ ...c, w: c.w * W }));
  const header = () => {
    const y = doc.y;
    doc.rect(M, y, W, 26).fill(HEAD);
    let x = M;
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#ffffff");
    for (const c of cols) { doc.text(c.label, x + 5, y + 4, { width: c.w - 10, align: c.num ? "right" : "left" }); x += c.w; }
    doc.y = y + 26;
  };
  header();
  let group = null, zebra = false;
  for (const r of results) {
    if (doc.y > doc.page.height - 110) { doc.addPage(); header(); }
    if (r.group !== group) {
      group = r.group;
      const y = doc.y;
      doc.rect(M, y, W, 17).fill("#e5e7eb");
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.5).text(group, M + 5, y + 4.5);
      doc.y = y + 17;
      zebra = false;
    }
    const y = doc.y, h = 30;
    if (zebra) doc.rect(M, y, W, h).fill(ZEBRA);
    zebra = !zebra;
    const factor = r.before.median / Math.max(r.after.median, 0.001);
    const pct = factor >= 1 ? 1 : -1;
    const change = factor >= 1 ? `${Math.round(factor).toLocaleString("en-IN")}×` : `${factor.toFixed(2)}× (slower)`;
    const cells = [null, ms(r.before.median), ms(r.after.median), change, ms(r.before.p95), ms(r.after.p95), ms(r.shared.median), ms(r.miss.median)];
    let x = M;
    cols.forEach((c, i) => {
      if (i === 0) {
        doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.5).text(r.name, x + 5, y + 4, { width: c.w - 10, lineBreak: false, ellipsis: true });
        doc.fillColor(MUTED).font("Helvetica").fontSize(7.3).text(r.where, x + 5, y + 16, { width: c.w - 10, lineBreak: false, ellipsis: true });
      } else {
        doc.fillColor(i === 3 ? (pct >= 0 ? GOOD : BAD) : INK).font(i === 3 ? "Helvetica-Bold" : "Helvetica").fontSize(8.5)
          .text(cells[i], x + 5, y + 10, { width: c.w - 10, align: "right" });
      }
      x += c.w;
    });
    doc.moveTo(M, y + h).lineTo(M + W, y + h).lineWidth(0.5).strokeColor(LINE).stroke();
    doc.y = y + h;
  }
  doc.font("Helvetica").fontSize(7.5).fillColor(MUTED).text("All times in milliseconds (ms). Lower is better.", M, doc.y + 4);

  // Optional: end-to-end times through the web server (--e2e=file.json with
  // { "note": "...", "rows": [{ "name", "before", "after" }] }).
  const e2eArg = args.find((a) => a.startsWith("--e2e="));
  if (e2eArg) {
    const e2e = JSON.parse(fs.readFileSync(e2eArg.slice(6), "utf8"));
    doc.moveDown(1.2);
    if (doc.y > doc.page.height - 160) doc.addPage();
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(11).text("End to end: request to the portal until the answer arrives", M);
    doc.font("Helvetica").fontSize(9).fillColor(INK).text(e2e.note ?? "", { width: W, lineGap: 1.5 });
    doc.moveDown(0.5);
    const c2 = [0.52, 0.16, 0.16, 0.16].map((f) => f * W);
    let y = doc.y;
    doc.rect(M, y, W, 18).fill(HEAD);
    ["Service", "Before (ms)", "After (ms)", "Speed-up"].forEach((h, i) => {
      doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(8.5)
        .text(h, M + c2.slice(0, i).reduce((a, b) => a + b, 0) + 5, y + 5, { width: c2[i] - 10, align: i ? "right" : "left" });
    });
    y += 18;
    for (const row of e2e.rows) {
      const f = row.before / row.after;
      const vals = [row.name, ms(row.before), ms(row.after), f >= 1 ? `${f.toFixed(f >= 10 ? 0 : 1)}×` : `${f.toFixed(2)}× (slower)`];
      vals.forEach((v, i) => {
        doc.fillColor(i === 3 ? (f >= 1 ? GOOD : BAD) : INK).font(i === 3 ? "Helvetica-Bold" : "Helvetica").fontSize(8.5)
          .text(v, M + c2.slice(0, i).reduce((a, b) => a + b, 0) + 5, y + 5, { width: c2[i] - 10, align: i ? "right" : "left" });
      });
      doc.moveTo(M, y + 18).lineTo(M + W, y + 18).lineWidth(0.5).strokeColor(LINE).stroke();
      y += 18;
    }
    doc.y = y;
  }

  // Notes
  doc.moveDown(1.2);
  if (doc.y > doc.page.height - 230) doc.addPage();
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(11).text("What the cache does", M);
  doc.font("Helvetica").fontSize(9).fillColor(INK);
  const bullets = [
    "MySQL stays the master copy. Redis keeps encrypted copies of query results and of login sessions, shared by every portal process and kept while the portal is asleep; each portal process also keeps the copies it uses in memory. If Redis is unreachable the portal reads MySQL directly and keeps working.",
    "No stale data: every table has a version number in Redis. Any insert, update or delete made by the portal, the vacation link, the Telegram cron job or the import scripts raises the version of the tables it changed right after it is saved (before the page answers), and announces it to every portal process, which drop their copies at once. A copy is only used while the versions it was read under are current. Entries also expire after 10 minutes as a safety net for edits made outside the portal (e.g. phpMyAdmin; run node scripts/cache.js flush after such an edit).",
    "Sign-in sessions are checked from the cache on every signed-in request instead of a MySQL join; signing out, being signed out remotely or a deactivated account takes effect immediately. MySQL keeps the durable record, so a Redis restart signs nobody out.",
    "Database load: with the cache filled, the screens above make no MySQL query at all until their data changes. The 'After a restart' column depends on the round trip to Redis (shown above); the 'After a change' column is about the same as before caching: the data is read from MySQL once and cached again.",
  ];
  for (const b of bullets) { doc.text(`•  ${b}`, { width: W, indent: 0, lineGap: 1.5 }); doc.moveDown(0.35); }

  // Page numbers
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.page.margins.bottom = 0; // the footer sits in the bottom margin; don't start a new page
    doc.font("Helvetica").fontSize(7.5).fillColor(MUTED)
      .text(`Page ${i + 1} of ${range.count}`, M, doc.page.height - 34, { width: W, align: "right", lineBreak: false });
  }
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    out.on("finish", resolve).on("error", reject);
    doc.pipe(out);
    doc.end();
  });
}
