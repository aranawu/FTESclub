import assert from 'node:assert/strict';
import { mock } from 'node:test';
mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T00:00:00+08:00') });
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { onRequestPost as register } from '../functions/api/register.js';
import { onRequestPost as login } from '../functions/api/admin/login.js';
import { onRequestGet as list, onRequestPost as manualRegister } from '../functions/api/admin/registrations.js';
import { onRequestPost as decide } from '../functions/api/admin/decision.js';
import { onRequestGet as notice } from '../functions/api/admin/notice.js';
import { onRequestGet as classNotices } from '../functions/api/admin/class-notices.js';
import { onRequestGet as clubRosters } from '../functions/api/admin/club-rosters.js';
import { onRequestPost as batchNotices } from '../functions/api/admin/notices.js';
import { CLASS_BY_GRADE, CLUB_MAP } from '../lib/clubs.js';
import { resultEmail } from '../lib/email.js';
import { printableNotice } from '../lib/notice.js';

// Exercise the actual schema and SQL through the subset of D1 used by the site.
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
const db = {
  get registrations() { return sqlite.prepare('SELECT * FROM registrations').all(); },
  get choices() { return sqlite.prepare('SELECT * FROM registration_choices').all(); },
  prepare(sql) {
    const stmt = sqlite.prepare(sql);
    let args = [];
    return {
      bind(...values) { args = values; return this; },
      first() { return stmt.get(...args); },
      all() { return { results: stmt.all(...args) }; },
      run() { return { meta: stmt.run(...args) }; },
    };
  },
  batch(statements) { return statements.map((statement) => statement.run()); },
};
const env = { DB: db, ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'test-password', ADMIN_SESSION_SECRET: 'test-session-secret-32-characters-long', ID_HASH_PEPPER: 'test-id-pepper-32-characters-long', SCHOOL_NAME: '測試國小' };
const post = (url, body, headers = {}) => new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

const submitted = await register({ request: post('http://local/api/register', { studentName: '測試學生', grade: '2年級', className: '甲班', studentId: 'A123456789', guardianPhone: '0912345678', guardianEmail: 'parent@example.com', clubs: ['flute', 'yushan-english'] }), env });
assert.equal(submitted.status, 201);
const submission = await submitted.json();
assert.match(submission.registrationNo, /^115-2-/);
assert.equal(submission.emailSent, false);
assert.equal(db.registrations[0].student_id_masked, 'A******789');
assert.equal(db.registrations[0].class_name, '二年忠班');
assert.equal(db.choices.length, 2);
assert.ok(db.choices.every((choice) => choice.status === 'pending'), '不限額與有限額社團都必須先進入人工審核');
assert.ok(submission.choices.every((choice) => choice.status === 'pending'), '報名回應不得自動錄取任何社團');
assert.deepEqual(CLASS_BY_GRADE, {
  '1年級': '一年忠班', '2年級': '二年忠班', '3年級': '三年忠班',
  '4年級': '四年忠班', '5年級': '五年忠班', '6年級': '六年忠班',
});
assert.ok(!JSON.stringify(db).includes('A123456789'), '身分證明碼不得寫入資料庫');

const duplicate = await register({ request: post('http://local/api/register', { studentName: '測試學生', grade: '2年級', className: '甲班', studentId: 'A123456789', guardianPhone: '0912345678', guardianEmail: 'parent@example.com', clubs: ['flute'] }), env });
assert.equal(duplicate.status, 409);

const invalidDays = await register({ request: post('http://local/api/register', { studentName: '另一學生', grade: '2年級', className: '乙班', studentId: 'F123456782', guardianPhone: '0912345678', guardianEmail: 'parent@example.com', clubs: ['flute', 'diabolo'] }), env });
assert.equal(invalidDays.status, 400);

const invalidDiaboloGrade = await register({ request: post('http://local/api/register', { studentName: '另一學生', grade: '1年級', className: '乙班', studentId: 'F123456782', guardianPhone: '0912345678', guardianEmail: 'parent@example.com', clubs: ['diabolo'] }), env });
assert.equal(invalidDiaboloGrade.status, 400);

assert.equal((await login({ request: post('http://local/api/admin/login', { username: 'admin', password: 'wrong' }), env })).status, 401);
const loggedIn = await login({ request: post('http://local/api/admin/login', { username: 'admin', password: env.ADMIN_PASSWORD }), env });
assert.equal(loggedIn.status, 200);
const loginData = await loggedIn.json();
assert.ok(loginData.token);
const adminHeaders = { authorization: `Bearer ${loginData.token}` };

const unauthorizedManual = await manualRegister({ request: post('http://local/api/admin/registrations', { studentName: '後台學生', grade: '1年級', clubs: ['young-english'] }), env });
assert.equal(unauthorizedManual.status, 401);
const invalidManual = await manualRegister({ request: post('http://local/api/admin/registrations', { studentName: '後台學生', grade: '3年級', clubs: ['flute', 'diabolo'] }, adminHeaders), env });
assert.equal(invalidManual.status, 400);
const manualAdded = await manualRegister({ request: post('http://local/api/admin/registrations', { studentName: '後台學生', grade: '1年級', guardianPhone: '', guardianEmail: '', clubs: ['young-english'] }, adminHeaders), env });
assert.equal(manualAdded.status, 201);
const manualData = await manualAdded.json();
assert.match(manualData.registrationNo, /^115-2-/);
assert.equal(manualData.emailSent, false);
assert.equal(manualData.emailReason, 'NO_EMAIL');
assert.ok(manualData.choices.every((choice) => choice.status === 'pending'));
const manualRegistration = db.registrations.find((registration) => registration.registration_no === manualData.registrationNo);
assert.equal(manualRegistration.class_name, '一年忠班');
assert.equal(manualRegistration.student_id_masked, '後台新增');
assert.match(manualRegistration.student_id_hash, /^admin:/);

const listed = await list({ request: new Request('http://local/api/admin/registrations', { headers: adminHeaders }), env });
assert.equal(listed.status, 200);
assert.equal((await listed.json()).registrations.length, 2);

const decided = await decide({ request: post('http://local/api/admin/decision', { registrationNo: submission.registrationNo, clubId: 'flute', status: 'accepted' }, adminHeaders), env });
assert.equal(decided.status, 200);
const decision = await decided.json();
assert.equal(decision.registration.choices.find((choice) => choice.clubId === 'flute').status, 'accepted');
assert.equal(decision.emailSent, false);
assert.equal(decision.emailReason, 'REVIEW_INCOMPLETE');
assert.equal(decision.reviewComplete, false);

const rejectedDecision = await decide({ request: post('http://local/api/admin/decision', { registrationNo: submission.registrationNo, clubId: 'yushan-english', status: 'rejected' }, adminHeaders), env });
assert.equal(rejectedDecision.status, 200);
const rejectedDecisionData = await rejectedDecision.json();
assert.equal(rejectedDecisionData.emailReason, 'EMAIL_NOT_CONFIGURED');
assert.equal(rejectedDecisionData.reviewComplete, true);
const manualDecision = await decide({ request: post('http://local/api/admin/decision', { registrationNo: manualData.registrationNo, clubId: 'young-english', status: 'accepted' }, adminHeaders), env });
assert.equal(manualDecision.status, 200);
const manualDecisionData = await manualDecision.json();
assert.equal(manualDecisionData.emailSent, false);
assert.equal(manualDecisionData.emailReason, 'NO_EMAIL');
assert.equal(manualDecisionData.reviewComplete, true);
const consolidatedEmail = resultEmail(rejectedDecisionData.registration, '測試國小').html;
assert.ok(consolidatedEmail.includes('星期三'));
assert.ok(consolidatedEmail.includes('星期五'));
assert.ok(consolidatedEmail.includes('直笛音樂社'));
assert.ok(consolidatedEmail.includes('玉山英語社'));
assert.ok(!consolidatedEmail.includes('身分證識別'));

const singleDayRegistration = {
  ...rejectedDecisionData.registration,
  choices: rejectedDecisionData.registration.choices.filter((choice) => choice.club.day === '三'),
};
const singleDayEmail = resultEmail(singleDayRegistration, '測試國小').html;
assert.ok(singleDayEmail.includes('星期三'));
assert.ok(!singleDayEmail.includes('星期五'));
assert.ok(!singleDayEmail.includes('未報名'));
const singleDayNotice = printableNotice(singleDayRegistration, '測試國小', 'http://local/print.css');
assert.ok(singleDayNotice.includes('星期三'));
assert.ok(!singleDayNotice.includes('星期五'));
assert.ok(!singleDayNotice.includes('未報名'));

const printed = await notice({ request: new Request(`http://local/api/admin/notice?registrationNo=${submission.registrationNo}`, { headers: adminHeaders }), env });
assert.equal(printed.status, 200);
const printedHtml = await printed.text();
assert.ok(printedHtml.includes('測試學生'));
assert.ok(printedHtml.includes('錄取'));
assert.ok(printedHtml.includes('二年忠班'));
assert.ok(!printedHtml.includes('<img'));
assert.ok(printedHtml.includes('http://local/print.css'));
assert.ok(printedHtml.includes('class="personal-notice-page"'));
assert.ok(printedHtml.includes('data-print-button'));
assert.ok(!printedHtml.includes('onclick='));
assert.ok(printedHtml.includes('星期三'));
assert.ok(printedHtml.includes('星期五'));
assert.ok(printedHtml.includes('直笛音樂社'));
assert.ok(printedHtml.includes('玉山英語社'));
assert.ok(printedHtml.includes('class="club-day-grid"'));
assert.ok(printedHtml.includes('class="notice-hero"'));
assert.ok(!printedHtml.includes('身分證識別'));
assert.ok(!printedHtml.includes('A******789'));
assert.equal((printedHtml.match(/data-print-sheet/g) || []).length, 1);

const classPrinted = await classNotices({ request: new Request('http://local/api/admin/class-notices', { headers: adminHeaders }), env });
assert.equal(classPrinted.status, 200);
const classPrintedHtml = await classPrinted.text();
assert.ok(classPrintedHtml.includes('課後社團班級通知單'));
assert.ok(classPrintedHtml.includes('二年忠班'));
assert.ok(classPrintedHtml.includes('測試學生'));
assert.ok(!classPrintedHtml.includes('<img'));
assert.ok(classPrintedHtml.includes('http://local/print.css'));
assert.ok(classPrintedHtml.includes('class="class-notice-page"'));
assert.ok(classPrintedHtml.includes('class="class-summary-table"'));
assert.ok(classPrintedHtml.includes('每位學生固定一列'));
assert.ok(classPrintedHtml.includes('審核結果及上課地點均彙整如下'));
assert.ok(classPrintedHtml.includes('錄取 <strong>'));
assert.ok(classPrintedHtml.includes('候補／審核中'));
assert.ok(classPrintedHtml.includes('未錄取 <strong>'));
assert.ok(classPrintedHtml.includes('<th rowspan="2">班級</th>'));
assert.ok(classPrintedHtml.includes('<th rowspan="2">姓名</th>'));
assert.equal((classPrintedHtml.match(/<th>地點<\/th>/g) || []).length, 4);
assert.ok(classPrintedHtml.includes('開始：待公告'));
assert.ok(classPrintedHtml.includes('音樂教室'));
assert.ok(classPrintedHtml.includes('colspan="3">星期三'));
assert.ok(classPrintedHtml.includes('colspan="3">星期五'));
assert.equal((classPrintedHtml.match(/class="sheet class-sheet"/g) || []).length, 2);
assert.equal((classPrintedHtml.match(/class="class-summary-table"/g) || []).length, 2);
assert.ok(classPrintedHtml.includes('data-sheet-filter'));
assert.ok(classPrintedHtml.includes('data-print-current'));
assert.ok(classPrintedHtml.includes('data-print-all'));
assert.ok(classPrintedHtml.includes('只列印目前班級'));
assert.ok(classPrintedHtml.includes('列印全部班級'));
assert.ok(!classPrintedHtml.includes('<script>'));
assert.equal(CLUB_MAP.get('flute').location, '音樂教室');
assert.equal(CLUB_MAP.get('diabolo').location, '活動中心');
assert.equal(CLUB_MAP.get('young-english').location, '多功能教室');
assert.equal(CLUB_MAP.get('yushan-english').location, '音樂教室');
assert.equal(CLUB_MAP.get('table-tennis').location, '活動中心B1');

const clubRosterResponse = await clubRosters({ request: new Request('http://local/api/admin/club-rosters', { headers: adminHeaders }), env });
assert.equal(clubRosterResponse.status, 200);
const clubRosterHtml = await clubRosterResponse.text();
assert.ok(clubRosterHtml.includes('課後社團名單'));
assert.ok(clubRosterHtml.includes('顯示社團'));
assert.ok(clubRosterHtml.includes('測試學生'));
assert.ok(clubRosterHtml.includes('直笛音樂社'));
assert.ok(clubRosterHtml.includes('二年忠班'));
assert.ok(clubRosterHtml.includes('<th>上課時間</th>'));
assert.ok(clubRosterHtml.includes('<th>開始日期</th>'));
assert.ok(clubRosterHtml.includes('<th>地點</th>'));
assert.ok(clubRosterHtml.includes('本名單僅列已錄取學生'));
assert.ok(!clubRosterHtml.includes('家長電子郵件'));
assert.ok(clubRosterHtml.includes('data-sheet-filter'));
assert.ok(clubRosterHtml.includes('data-print-button'));
assert.ok(!clubRosterHtml.includes('<script>'));

const secondSubmitted = await register({ request: post('http://local/api/register', { studentName: '第二位學生', grade: '2年級', className: '甲班', studentId: 'A223456781', guardianPhone: '0912345678', guardianEmail: 'parent2@example.com', clubs: ['diabolo', 'table-tennis'] }), env });
assert.equal(secondSubmitted.status, 201);
const secondSubmission = await secondSubmitted.json();
assert.equal(db.registrations.find((registration) => registration.registration_no === secondSubmission.registrationNo).class_name, '二年忠班');

const batchPrinted = await batchNotices({ request: post('http://local/api/admin/notices', { registrationNos: [submission.registrationNo, secondSubmission.registrationNo] }, adminHeaders), env });
assert.equal(batchPrinted.status, 200);
const batchPrintedHtml = await batchPrinted.text();
assert.ok(batchPrintedHtml.includes('測試學生'));
assert.ok(batchPrintedHtml.includes('第二位學生'));
assert.equal((batchPrintedHtml.match(/class="sheet"/g) || []).length, 2);
assert.ok(batchPrintedHtml.includes('列印／另存 PDF（共 2 位）'));

const printCss = await readFile(new URL('../print.css', import.meta.url), 'utf8');
assert.match(printCss, /@page personal-notice/);
assert.match(printCss, /\.personal-notice-page \.sheet \{[\s\S]*?height:\s*140mm;/);
assert.match(printCss, /\.personal-notice-page \.sheet:nth-of-type\(2n\)[\s\S]*?page-break-after:\s*always;/);
assert.match(printCss, /\.personal-notice-page \.notice-hero > p:last-child \{\s*display:\s*none;/);
assert.match(printCss, /\.personal-notice-page \.notice-hero h1 \{[\s\S]*?font-size:\s*16pt;/);
const adminJs = await readFile(new URL('../admin.js', import.meta.url), 'utf8');
assert.ok(adminJs.includes("querySelector('[data-print-current]')"));
assert.ok(adminJs.includes("querySelector('[data-print-all]')"));
assert.ok(adminJs.includes("classList.remove('filtered-out')"));

const decisions = (clubId, status, selection, headers = adminHeaders) => decide({
  request: post('http://local/api/admin/decision', { clubId, status, selection }, headers), env,
});
function snapshot(clubId) {
  return sqlite.prepare(`SELECT registration_no AS registrationNo, status, reviewed_at AS reviewedAt
    FROM registrations r JOIN registration_choices c ON r.id = c.registration_id
    WHERE club_id = ? ORDER BY c.id`).all(clubId);
}
for (let i = 0; i < 21; i++) {
  const added = await manualRegister({ request: post('http://local/api/admin/registrations', {
    studentName: `學員${i}號`, grade: '2年級', guardianEmail: `student${i}@example.com`, clubs: ['diabolo'],
  }, adminHeaders), env });
  assert.equal(added.status, 201);
}
const initial = snapshot('diabolo');
assert.equal((await decisions('diabolo', 'accepted', initial, {})).status, 401);
assert.equal((await decisions('diabolo', 'accepted', [])).status, 400);
assert.equal((await decisions('diabolo', 'accepted', [initial[0], initial[0]])).status, 400);
assert.equal((await decisions('diabolo', 'accepted', [initial[0], ...snapshot('flute')])).status, 404);
assert.equal((await decisions('diabolo', 'accepted', initial)).status, 409);
assert.deepEqual(snapshot('diabolo'), initial);

const letters = [];
env.BREVO_API_KEY = 'local-test';
env.FROM_EMAIL = 'test@example.com';
const mailMock = mock.method(globalThis, 'fetch', async (_, options) => {
  letters.push(JSON.parse(options.body));
  return Response.json({ messageId: 'test' });
});
const acceptedBatch = await decisions('diabolo', 'accepted', initial.slice(0, 19));
assert.equal(acceptedBatch.status, 200);
assert.deepEqual(await acceptedBatch.json(), { updated: 19, unchanged: 0, incomplete: 1, noEmail: 0, sent: 18, unconfirmed: 0 });
assert.equal(snapshot('table-tennis')[0].status, 'pending');
assert.equal(letters.length, 1);
assert.equal(letters[0].messageVersions.length, 18);
assert.equal(letters[0].to, undefined);
letters[0].messageVersions.forEach((version, i) => {
  assert.equal(version.to.length, 1);
  assert.equal(version.to[0].email, `student${i}@example.com`);
  assert.ok(version.htmlContent.includes(`學員${i}號`));
  assert.equal(version.htmlContent.match(/學員/g).length, 1);
});
const afterAcceptance = snapshot('diabolo');
assert.equal((await decisions('diabolo', 'rejected', initial.slice(0, 2))).status, 409);
assert.equal((await decisions('diabolo', 'accepted', afterAcceptance)).status, 409);
assert.deepEqual(snapshot('diabolo'), afterAcceptance);
assert.equal((await (await decisions('diabolo', 'accepted', afterAcceptance.slice(0, 20))).json()).updated, 1);
assert.equal((await decisions('diabolo', 'accepted', snapshot('diabolo').slice(-1))).status, 409);
assert.equal(letters.length, 2);

const waitlisted = () => sqlite.prepare(`SELECT waitlist_no FROM registration_choices
  WHERE club_id = 'diabolo' AND status = 'waitlist' ORDER BY id`).all().map((c) => c.waitlist_no);
await decisions('diabolo', 'waitlist', snapshot('diabolo').slice(-1));
await decisions('diabolo', 'waitlist', snapshot('diabolo').slice(-3).reverse());
assert.deepEqual(waitlisted(), [2, 3, 1]);
const beforeRepeat = letters.length;
await decisions('diabolo', 'waitlist', snapshot('diabolo').slice(-3));
assert.equal(letters.length, beforeRepeat);
assert.deepEqual(waitlisted(), [2, 3, 1]);
await decisions('diabolo', 'rejected', snapshot('diabolo').slice(-2));
assert.deepEqual(waitlisted(), [2]);
assert.equal(snapshot('diabolo').at(-1).status, 'rejected');
await decisions('table-tennis', 'accepted', snapshot('table-tennis'));
assert.equal(letters.at(-1).to[0].email, 'parent2@example.com');
assert.match(letters.at(-1).htmlContent, /扯鈴社[\s\S]*桌球社/);
mailMock.mock.restore();
sqlite.close();
console.log('Integration tests passed for registration, admin auth, individual and batch decisions, capacity, waitlists, email, notices and rosters.');
