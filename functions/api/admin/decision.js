import { CLUB_MAP } from '../../../lib/clubs.js';
import { listRegistrations } from '../../../lib/data.js';
import { sendResults } from '../../../lib/email.js';
import { handleApiError, json, readJson, requireAdmin } from '../../../lib/http.js';
import { validEmail } from '../../../lib/security.js';

const STATUSES = new Set(['pending', 'accepted', 'waitlist', 'rejected']);
const conflict = () => json({ error: '名單或審核結果已有變動，請重新整理後再確認。本次未變更任何結果。' }, 409);

// Apply the entire selection in one statement. Check the snapshot, capacity
// and waitlist numbers again under the same write lock as the update.
async function saveChanges(db, club, status, changes, now) {
  const update = await db.prepare(`
    WITH edits AS MATERIALIZED (
      SELECT c.id, json_extract(j.value, '$.number') AS number
      FROM json_each(?) j
      JOIN registrations r ON r.registration_no = json_extract(j.value, '$.no')
      JOIN registration_choices c ON c.registration_id = r.id
      WHERE c.club_id = ? AND c.status = json_extract(j.value, '$.previous')
        AND c.reviewed_at IS json_extract(j.value, '$.reviewedAt')
    ), allowed AS MATERIALIZED (
      SELECT (SELECT COUNT(*) FROM edits) = ?
        AND (? IS NULL OR (SELECT COUNT(*) FROM registration_choices
          WHERE club_id = ? AND status = 'accepted') + (SELECT COUNT(*) FROM edits) <= ?)
        AND NOT EXISTS (SELECT 1 FROM registration_choices c JOIN edits e ON c.waitlist_no = e.number
          WHERE c.club_id = ? AND c.status = 'waitlist' AND c.id <> e.id) AS ok
    )
    UPDATE registration_choices
    SET status = ?, waitlist_no = edits.number, reviewed_at = ?, result_email_sent_at = NULL
    FROM edits WHERE registration_choices.id = edits.id AND (SELECT ok FROM allowed)`)
    .bind(JSON.stringify(changes), club.id, changes.length,
      status === 'accepted' ? club.capacity : null, club.id, club.capacity, club.id, status, now).run();
  return update.meta.changes === changes.length;
}

async function notify(env, students, now) {
  if (!students.length) return { sent: false };
  try {
    const result = await sendResults(env, students);
    if (!result.sent) return result;
    const numbers = JSON.stringify(students.map((r) => r.registrationNo));
    await env.DB.batch([
      env.DB.prepare(`UPDATE registrations SET last_result_email_at = ?
        WHERE registration_no IN (SELECT value FROM json_each(?))`).bind(now, numbers),
      env.DB.prepare(`UPDATE registration_choices SET result_email_sent_at = ?
        WHERE registration_id IN (SELECT id FROM registrations
          WHERE registration_no IN (SELECT value FROM json_each(?))) AND reviewed_at <= ?`).bind(now, numbers, now),
    ]);
    return result;
  } catch {
    return { sent: false, reason: 'EMAIL_UNCONFIRMED' };
  }
}

export async function onRequestPost({ request, env }) {
  const unauthorized = await requireAdmin(request, env);
  if (unauthorized) return unauthorized;
  try {
    if (!env.DB) return json({ error: '資料庫尚未設定。' }, 503);
    const payload = await readJson(request, 100_000) || {};
    const { clubId, status, registrationNo, selection } = payload;
    const club = CLUB_MAP.get(clubId);
    const batch = selection !== undefined;
    const items = batch ? selection : [{ registrationNo }];
    if (!club || !STATUSES.has(status) || (batch && (status === 'pending' || registrationNo !== undefined)) ||
        !Array.isArray(items) || !items.length || items.length > 1000 ||
        items.some((item) => typeof item?.registrationNo !== 'string' || !item.registrationNo ||
          (batch && !STATUSES.has(item.status)))) {
      return json({ error: '審核資料不正確。' }, 400);
    }
    const selected = new Map(items.map((item) => [item.registrationNo, item]));
    if (selected.size !== items.length) return json({ error: '請勿重複選取同一筆報名。' }, 400);
    const applicants = (await listRegistrations(env.DB)).flatMap((r) =>
      r.choices.filter((c) => c.clubId === clubId).map((choice) => ({ no: r.registrationNo, choice })));
    const targets = applicants.filter(({ no }) => selected.has(no));
    if (targets.length !== selected.size) return json({ error: '部分學生未報名此社團，請重新整理。' }, 404);
    if (batch && targets.some(({ no, choice }) => selected.get(no).status !== choice.status ||
      selected.get(no).reviewedAt !== choice.reviewedAt)) return conflict();

    let next = Math.max(0, ...applicants.map(({ choice }) => choice.waitlistNo || 0));
    const changes = [];
    for (const { no, choice } of targets) {
      let number = null;
      if (status === 'waitlist') {
        number = (!batch && payload.waitlistNo) ? Number(payload.waitlistNo) : choice.waitlistNo || ++next;
        if (!Number.isSafeInteger(number) || number < 1) return json({ error: '候補序號須為正整數。' }, 400);
        if (!batch && applicants.some((a) => a.no !== no && a.choice.waitlistNo === number)) {
          return json({ error: '此社團已有相同候補序號，請改用其他號碼。' }, 409);
        }
      }
      if (choice.status !== status || choice.waitlistNo !== number) {
        changes.push({ no, number, previous: choice.status, reviewedAt: choice.reviewedAt });
      }
    }
    if (status === 'accepted' && club.capacity !== null) {
      const remaining = club.capacity - applicants.filter(({ choice }) => choice.status === 'accepted').length;
      if (changes.length > remaining) {
        return json({ error: `${club.name}上限 ${club.capacity} 人，剩餘 ${remaining} 個名額。請重新勾選，本次未變更任何結果。` }, 409);
      }
    }
    const now = new Date().toISOString();
    if (changes.length && !await saveChanges(env.DB, club, status, changes, now)) return conflict();

    // Only single-record saves can retry a previous delivery without changing a decision.
    const changed = new Set(changes.map((c) => c.no));
    const reviewed = (await listRegistrations(env.DB)).filter((r) =>
      batch ? changed.has(r.registrationNo) : r.registrationNo === registrationNo);
    const complete = reviewed.filter((r) => r.choices.every((c) => c.status !== 'pending'));
    const recipients = complete.filter((r) => validEmail(r.guardianEmail) && r.choices.some((c) => !c.resultEmailSentAt));
    const mail = await notify(env, recipients, now);
    if (batch) return json({
      updated: changes.length, unchanged: selected.size - changes.length,
      incomplete: reviewed.length - complete.length, noEmail: complete.filter((r) => !validEmail(r.guardianEmail)).length,
      sent: mail.sent ? recipients.length : 0, unconfirmed: mail.sent ? 0 : recipients.length,
    });
    const registration = reviewed[0];
    if (mail.sent) {
      registration.lastResultEmailAt = now;
      registration.choices.forEach((c) => { c.resultEmailSentAt = now; });
    }
    const emailReason = !complete.length ? 'REVIEW_INCOMPLETE' : !validEmail(registration.guardianEmail) ? 'NO_EMAIL'
      : !recipients.length ? 'UNCHANGED' : mail.reason || null;
    return json({ registration, emailSent: mail.sent, emailReason, reviewComplete: !!complete.length });
  } catch (error) {
    return handleApiError(error);
  }
}
