// Assigning technicians to a job card and rejecting a job card. Used by the
// admin panel and by the vacation mode link (/vacation/<token>).
import { query, cachedQuery, withTransaction } from "./db.js";
import { STATUS, REJECTION_REASONS, sectionLabel } from "./constants.js";
import { techniciansOfJob } from "./assignments.js";
import { notifyAssigned, notifyRejected } from "./mailer.js";
import { sendTechnicianAlert, jobAssignedText, jobRemovedText } from "./telegram.js";

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });
const text = (v, max = 100) => (typeof v === "string" ? v.trim().slice(0, max) : "");

// Active technicians of a section for the assign pickers (parents first, each
// followed by its children).
export async function techniciansFor(section) {
  const { rows } = await cachedQuery(
    "SELECT id, name, phone, mobile, role, parent_id FROM technician_accounts WHERE section = ? AND active = 1 ORDER BY name",
    [section],
  );
  const list = rows.map((t) => ({
    id: t.id, name: t.name, phone: t.phone || null, mobile: t.mobile || null,
    role: t.role, parentId: t.parent_id,
  }));
  const ids = new Set(list.map((t) => t.id));
  // A child whose parent is inactive is listed on its own (top level).
  const isTop = (t) => t.role !== "CHILD" || !ids.has(t.parentId);
  return list.filter(isTop).flatMap((p) => [p, ...list.filter((c) => !isTop(c) && c.parentId === p.id)]);
}

// Assign one or more technicians (body.technicianIds; technicianId also
// accepted). A child technician brings its parent along. `log(tx, change)`
// records the change in the log book, inside the same transaction.
export async function assignTechnicians(arn, body, { log } = {}) {
  const raw = Array.isArray(body?.technicianIds) ? body.technicianIds : [body?.technicianId];
  const wanted = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 20);
  if (!wanted.length) throw httpError(400, "Choose at least one technician.");

  const { result, jc, techs, added, removed } = await withTransaction(async (tx) => {
    // Lock only the job card row (a FOR UPDATE on the join would lock the AC
    // row too, in the opposite order to a new job card submission).
    const { rows: [lock] } = await tx.query("SELECT id FROM job_cards WHERE arn = ? FOR UPDATE", [arn]);
    const { rows: [jc] } = lock ? await tx.query(
      `SELECT jc.id, jc.arn, jc.section, jc.status, jc.technician_id, jc.first_name, jc.last_name, jc.contact_number,
              jc.email, jc.department, jc.crew_serial_number, jc.description, jc.lab_in_charge,
              COALESCE(a.room_number, jc.room_number) AS room_number
         FROM job_cards jc LEFT JOIN ac_units a ON a.crew_serial_number = jc.crew_serial_number
        WHERE jc.id = ?`,
      [lock.id],
    ) : { rows: [] };
    if (!jc) throw httpError(404, "Job card not found.");
    if (jc.status === STATUS.CLOSED) throw httpError(409, "This job card is already closed.");
    if (jc.status === STATUS.REJECTED) throw httpError(409, "This job card was rejected.");

    const load = async (ids) => (await tx.query(
      `SELECT id, name, phone, mobile, contact_display, amc_name, section, role, parent_id, telegram_user_id
         FROM technician_accounts WHERE id IN (${ids.map(() => "?").join(",")}) AND active = 1`, ids,
    )).rows;
    let techs = await load(wanted);
    if (techs.length !== wanted.length) throw httpError(400, "One of those technicians is not available.");
    // Add the parents of chosen children.
    const parents = [...new Set(techs.filter((t) => t.role === "CHILD" && t.parent_id && !wanted.includes(t.parent_id)).map((t) => t.parent_id))];
    if (parents.length) techs = [...techs, ...await load(parents)];
    if (techs.some((t) => t.section !== jc.section)) throw httpError(400, "Choose technicians of this job card's section.");
    // Order: parents first (each followed by its children), as on the form.
    const top = techs.filter((t) => t.role !== "CHILD" || !techs.some((p) => p.id === t.parent_id));
    techs = top.flatMap((p) => [p, ...techs.filter((c) => c.role === "CHILD" && c.parent_id === p.id)]);

    const before = await techniciansOfJob(jc.id, (sql, a) => tx.query(sql, a));
    const beforeIds = new Set(before.map((t) => t.id));
    if (!before.length && jc.technician_id) beforeIds.add(jc.technician_id);
    const nowIds = new Set(techs.map((t) => t.id));

    await tx.query("DELETE FROM job_card_technicians WHERE job_card_id = ?", [jc.id]);
    for (const [i, t] of techs.entries()) {
      await tx.query("INSERT INTO job_card_technicians (job_card_id, technician_id, sort_order) VALUES (?,?,?)", [jc.id, t.id, i]);
    }
    // A newly assigned job moves to TECHNICIAN ASSIGNED; a job already further
    // along (e.g. material issued) keeps its status when reassigned.
    const lead = techs[0];
    const nextStatus = jc.status === STATUS.SUBMITTED ? STATUS.TECHNICIAN_ASSIGNED : jc.status;
    await tx.query(
      `UPDATE job_cards
          SET technician_id = ?, technician_name = ?, technician_phone = ?, technician_amc_name = ?, assigned_at = UTC_TIMESTAMP(3),
              status = ?, updated_at = UTC_TIMESTAMP(3)
        WHERE id = ?`,
      [lead.id, techs.map((t) => t.name).join(", ").slice(0, 255), lead.phone, lead.amc_name, nextStatus, jc.id],
    );
    const removedIds = [...beforeIds].filter((id) => !nowIds.has(id));
    const { rows: removed } = removedIds.length
      ? await tx.query(`SELECT name, telegram_user_id FROM technician_accounts WHERE id IN (${removedIds.map(() => "?").join(",")})`, removedIds)
      : { rows: [] };
    if (log) await log(tx, { jc, techs, added: techs.filter((t) => !beforeIds.has(t.id)), removed, status: nextStatus });
    return {
      result: { status: nextStatus, technicians: techs.map((t) => t.name) },
      jc, techs, added: techs.filter((t) => !beforeIds.has(t.id)), removed,
    };
  });

  // Telegram alerts to newly added technicians (after the change is saved; a
  // failed message doesn't undo it). Children usually have no Telegram: their
  // parent is on the job card too and gets the alert.
  const text = jobAssignedText({
    arn: jc.arn,
    sectionLabel: sectionLabel(jc.section),
    indentor: `${jc.first_name} ${jc.last_name}`,
    contact: jc.contact_number,
    department: jc.department,
    crewSerialNumber: jc.section === "AC_REFRIGERATION" ? jc.crew_serial_number : null,
    roomNumber: jc.room_number,
    inCharge: jc.lab_in_charge,
    description: jc.description,
    team: techs.map((t) => t.name),
  }, { reassigned: Boolean(jc.technician_id) });
  // All messages at once (each gives up after 8 s, and never throws), so a
  // slow Telegram keeps the admin waiting 8 s at most, not 8 s per person.
  const [telegramAlerts] = await Promise.all([
    Promise.all(added.map(async (t) => ({ name: t.name, child: t.role === "CHILD", status: await sendTechnicianAlert(t.telegram_user_id, text) }))),
    Promise.all(removed.filter((r) => r.telegram_user_id).map((r) => sendTechnicianAlert(r.telegram_user_id, jobRemovedText(jc.arn)))),
  ]);
  // Email the indentor who the technicians are (only when the team changed).
  if (added.length || removed.length) {
    notifyAssigned(
      { arn: jc.arn, email: jc.email, firstName: jc.first_name, lastName: jc.last_name, section: jc.section, description: jc.description },
      // Only the contact the admin chose for each technician (the other one if that is empty).
      techs.map((t) => (t.contact_display === "EXTENSION" && t.phone
        ? { name: t.name, mobile: null, phone: t.phone }
        : { name: t.name, mobile: t.mobile, phone: t.mobile ? null : t.phone })),
    );
  }
  return { ...result, telegramAlerts };
}

// Reject a job card (duplicate, wrong section, or on the indentor's request).
// Assigned technicians are taken off it (and told on Telegram) and the
// indentor gets an email with the reason and the admin's remarks.
export async function rejectJobCard(arn, body, byName, { log } = {}) {
  const reasonKey = text(body?.reason, 32);
  const remarks = text(body?.remarks, 2001);
  if (!REJECTION_REASONS[reasonKey]) {
    throw Object.assign(httpError(400, "Choose the reason for rejection."), { errors: { reason: "Choose the reason for rejection." } });
  }
  if (remarks.length > 2000) {
    throw Object.assign(httpError(400, "Keep the remarks under 2000 characters."), { errors: { remarks: "Keep the remarks under 2000 characters." } });
  }
  const { jc, removed } = await withTransaction(async (tx) => {
    const { rows: [jc] } = await tx.query(
      "SELECT id, arn, status, email, first_name, last_name, technician_id FROM job_cards WHERE arn = ? FOR UPDATE",
      [arn],
    );
    if (!jc) throw httpError(404, "Job card not found.");
    if (jc.status === STATUS.REJECTED) throw httpError(409, "This job card was already rejected.");
    if (jc.status !== STATUS.SUBMITTED && jc.status !== STATUS.TECHNICIAN_ASSIGNED) {
      throw httpError(409, `A job card can't be rejected once it is "${jc.status}".`);
    }
    const before = await techniciansOfJob(jc.id, (sql, a) => tx.query(sql, a));
    const ids = new Set(before.map((t) => t.id));
    if (!before.length && jc.technician_id) ids.add(jc.technician_id);
    const { rows: removed } = ids.size
      ? await tx.query(`SELECT telegram_user_id FROM technician_accounts WHERE id IN (${[...ids].map(() => "?").join(",")})`, [...ids])
      : { rows: [] };
    await tx.query("DELETE FROM job_card_technicians WHERE job_card_id = ?", [jc.id]);
    await tx.query(
      `UPDATE job_cards
          SET status = ?, rejected_at = UTC_TIMESTAMP(3), rejection_reason = ?, rejection_remarks = ?, rejected_by = ?,
              technician_id = NULL, technician_name = NULL, technician_phone = NULL, technician_amc_name = NULL,
              updated_at = UTC_TIMESTAMP(3)
        WHERE id = ?`,
      [STATUS.REJECTED, reasonKey, remarks || null, String(byName).slice(0, 255), jc.id],
    );
    if (log) await log(tx, { jc, reason: REJECTION_REASONS[reasonKey], remarks, previousStatus: jc.status });
    return { jc, removed };
  });
  await Promise.all(removed.filter((r) => r.telegram_user_id).map((r) => sendTechnicianAlert(r.telegram_user_id, jobRemovedText(jc.arn))));
  notifyRejected(
    { arn: jc.arn, email: jc.email, firstName: jc.first_name, lastName: jc.last_name },
    { reason: REJECTION_REASONS[reasonKey], remarks },
  );
  return { status: STATUS.REJECTED, message: `${jc.arn} was rejected. The indentor has been emailed.` };
}
