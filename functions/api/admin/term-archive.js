import { CLUBS } from '../../../lib/clubs.js';
import { json, requireAdmin, readJson } from '../../../lib/http.js';

const tables = ['registrations', 'registration_choices'];
const snapshotSql = `SELECT
  (SELECT json_group_array(json_array(id,registration_no,student_name,grade,class_name,
    student_id_hash,student_id_masked,guardian_phone,guardian_email,submitted_at,last_result_email_at))
    FROM (SELECT * FROM registrations ORDER BY id)) AS students,
  (SELECT json_group_array(json_array(id,registration_id,club_id,status,waitlist_no,reviewed_at,result_email_sent_at))
    FROM (SELECT * FROM registration_choices ORDER BY id)) AS choices`;

export async function onRequest({ request, env }) {
  const unauthorized = await requireAdmin(request, env);
  if (unauthorized) return unauthorized;
  const db = env.DB;
  const exporting = request.method === 'GET';
  const [state, students, choices, schema] = await db.batch([
    db.prepare(snapshotSql),
    ...(exporting ? [
      ...tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`)),
      db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name IN ('registrations','registration_choices') AND sql IS NOT NULL ORDER BY type DESC, name"),
    ] : []),
  ]);
  const snapshot = state.results[0];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(snapshot)));
  const fingerprint = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  if (exporting) {
    return json({ term: '115-1', fingerprint, clubs: CLUBS, registrations: students.results,
      registration_choices: choices.results, schema: schema.results.map(row => row.sql) });
  }
  if (request.method !== 'POST') return json({ error: 'Invalid method' }, 405);
  const payload = await readJson(request);
  if (payload.term !== '115-1' || payload.fingerprint !== fingerprint ||
      !JSON.parse(snapshot.students).length || JSON.parse(snapshot.students).some(row => !row[1].startsWith('115-'))) {
    return json({ error: 'Archive mismatch' }, 409);
  }
  const [deleted, remaining] = await db.batch([
    db.prepare(`DELETE FROM registrations WHERE (SELECT students = ? AND choices = ? FROM (${snapshotSql}))`)
      .bind(snapshot.students, snapshot.choices),
    db.prepare('SELECT (SELECT count(*) FROM registrations) AS students, (SELECT count(*) FROM registration_choices) AS choices'),
  ]);
  return json({ deleted: deleted.meta.changes, remaining: remaining.results[0] });
}
