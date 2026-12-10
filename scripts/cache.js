// Query cache tools (the cache itself lives in each portal process's memory;
// its version numbers are in the cache_versions table).
//
//   node scripts/cache.js status   whether the cache can work on this database
//   node scripts/cache.js flush    make every cached copy stale in every portal
//                                  process (run after editing data outside the
//                                  portal, e.g. in phpMyAdmin)
//
// Signed-in users stay signed in after a flush (sessions are always read from MySQL).
import "dotenv/config";
import { query, pool } from "../src/db.js";
import { cacheEnabled, flushCache } from "../src/cache.js";

const cmd = process.argv[2] ?? "status";
try {
  if (cmd === "flush") {
    await flushCache();
    console.log("Done: every cached copy will be read again from MySQL on its next use.");
  } else if (cmd === "status") {
    const { rows } = await query("SELECT COUNT(*) AS n, COALESCE(SUM(version), 0) AS changes FROM cache_versions");
    console.log(cacheEnabled()
      ? `Cache on. ${rows[0].n} tables tracked, ${rows[0].changes} changes recorded.`
      : "Cache off (CACHE_ENABLED=false): every read goes to MySQL.");
  } else {
    console.log("Usage: node scripts/cache.js status | flush");
  }
} catch (err) {
  if (err.errno === 1146) console.error("The cache_versions table doesn't exist yet: run `npm run migrate` (or start the portal) first.");
  else throw err;
} finally {
  await pool.end();
}
