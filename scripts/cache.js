// Redis cache tools.
//
//   node scripts/cache.js status   connection, keys and memory used in Redis
//   node scripts/cache.js flush    make every cached copy stale (run after
//                                  editing data outside the portal, e.g. in phpMyAdmin)
//
// Signed-in users stay signed in after a flush (sessions are re-read from MySQL).
import "dotenv/config";
import { redisConfigured, flushCache, cacheStats, tryRedis, closeRedis } from "../src/cache.js";

const cmd = process.argv[2] ?? "status";
if (!redisConfigured()) {
  console.log("REDIS_URL is not set in .env: the portal reads MySQL directly (no cache).");
  process.exit(0);
}
const pong = await tryRedis((c) => c.ping());
if (pong !== "PONG") {
  console.error("Can't reach Redis. Check REDIS_URL, and that the server can connect to its host and port.");
  process.exit(1);
}
if (cmd === "flush") {
  await flushCache();
  console.log("Done: every cached copy will be read again from MySQL on its next use.");
} else if (cmd === "status") {
  const t = performance.now();
  await tryRedis((c) => c.ping());
  const s = await cacheStats();
  console.log(`Redis reachable (round trip ${(performance.now() - t).toFixed(1)} ms). Keys: ${s.redis?.keys ?? "?"}, memory used: ${s.redis?.used ?? "?"}.`);
} else {
  console.log("Usage: node scripts/cache.js status | flush");
}
await closeRedis();
