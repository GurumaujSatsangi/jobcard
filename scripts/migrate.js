// Bring the database schema up to date, on purpose (runs even when
// RUN_MIGRATIONS=false). The portal also does this by itself at start-up,
// unless RUN_MIGRATIONS=false.
//
//   npm run migrate              update the database in .env
//   npm run migrate -- --check   only say whether updates are waiting
//
// Take a backup first when this is the live database.
import "dotenv/config";
import { pool, initDb, schemaBehind } from "../src/db.js";

try {
  const target = `${process.env.DB_NAME} on ${process.env.DB_HOST || "localhost"}`;
  if (process.argv.includes("--check")) {
    console.log((await schemaBehind()) ? `${target}: schema updates are waiting.` : `${target}: schema is up to date.`);
  } else {
    console.log(`Updating the schema of ${target} ...`);
    await initDb({ force: true });
    console.log("Done.");
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
