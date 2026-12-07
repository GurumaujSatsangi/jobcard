// Answer the Telegram bot from a cron job: saves numbers technicians share
// with the bot (and links their accounts), and replies to them, even while
// the portal itself is asleep on cPanel. Runs for about 50 seconds, so a cron
// job every minute keeps the bot listening all the time.
//
//   cPanel > Cron Jobs, "Once Per Minute" (* * * * *):
//   cd /home/fcroveif/home/fcroveif/jobcard && /home/fcroveif/nodevenv/home/fcroveif/jobcard/24/bin/node scripts/telegram-sync.js >> telegram-sync.log 2>&1
//
// When the portal happens to be reading at the same moment, Telegram answers
// one of the two with "Conflict" (409); that run simply ends and the portal
// handles the messages.
import "dotenv/config";
import { pool } from "../src/db.js";
import { syncForCron, telegramConfigured } from "../src/telegram.js";

const seconds = Math.max(5, Math.min(55, Number(process.argv[2]) || 50));
const stamp = () => new Date().toISOString();

let code = 0;
try {
  if (!telegramConfigured()) {
    console.log(`${stamp()} TELEGRAM_BOT_TOKEN is not set; nothing to do.`);
  } else {
    const handled = await syncForCron(seconds);
    if (handled) console.log(`${stamp()} handled ${handled} Telegram message${handled === 1 ? "" : "s"}.`);
  }
} catch (err) {
  if (err.code === 409) {
    // The portal is reading updates right now; it handles them.
  } else {
    console.error(`${stamp()} Telegram sync failed: ${err.message}`);
    code = 1;
  }
} finally {
  await pool.end().catch(() => {});
}
process.exit(code);
