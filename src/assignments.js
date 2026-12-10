// Technicians assigned to job cards (several per job card; see job_card_technicians).
// job_cards.technician_id / technician_name keep the lead technician and a
// snapshot of all names, for old rows and simple lists.
import { cachedQuery } from "./db.js";

// SQL expression: "Name A, Name B" for the job card aliased as `alias`.
export const techNamesSql = (alias = "jc") =>
  `COALESCE((SELECT GROUP_CONCAT(tt.name ORDER BY jt.sort_order, tt.name SEPARATOR ', ')
               FROM job_card_technicians jt JOIN technician_accounts tt ON tt.id = jt.technician_id
              WHERE jt.job_card_id = ${alias}.id), ${alias}.technician_name)`;

// SQL condition: job card `alias` is visible to technician ? (assigned to them,
// or to one of their child technicians). Takes two arguments: [id, id].
export const visibleToTechSql = (alias = "jc") =>
  `EXISTS (SELECT 1 FROM job_card_technicians jv JOIN technician_accounts tv ON tv.id = jv.technician_id
            WHERE jv.job_card_id = ${alias}.id AND (tv.id = ? OR tv.parent_id = ?))`;

// The technicians of one job card, in assignment order.
// Outside a transaction the result may come from the memory cache.
export async function techniciansOfJob(jobCardId, q = cachedQuery) {
  const { rows } = await q(
    `SELECT t.id, t.name, t.mobile, t.phone, t.role, t.parent_id, t.telegram_user_id
       FROM job_card_technicians jt JOIN technician_accounts t ON t.id = jt.technician_id
      WHERE jt.job_card_id = ?
      ORDER BY jt.sort_order, t.name`,
    [jobCardId],
  );
  return rows;
}

// "98xxxxxxxx" or "Ext. 1234" or null.
export const techContact = (t) => (t.mobile ? t.mobile : t.phone ? `Ext. ${t.phone}` : null);
