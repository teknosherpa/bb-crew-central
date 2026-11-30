'use strict';
// Phase 7: Help Us Get Better, Emergency Center, disciplinary records, the final employee dashboard,
// launch readiness, backup restore testing and the new reports.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { startApp, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });
const idFrom = (loc) => Number(loc.match(/\/(\d+)(?:[/?#]|$)/)[1]);
const lastAudit = (action) => t.db.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 1').get(action);

test('feedback: identified submission is followed up and the employee sees only shared replies', async () => {
  const crew = await as(t.base, 'crew');
  const r = await crew.post('/feedback', { pathway: 'standard', category: 'Equipment recommendation', title: 'Need more moving straps', description: 'Truck 12 has only two straps.', proposed_solution: 'Buy six more.', privacy: 'identified' });
  assert.equal(r.status, 302);
  const id = idFrom(r.location);
  const it = t.db.prepare('SELECT * FROM feedback_items WHERE id = ?').get(id);
  assert.equal(it.submitter_id, userId(t.db, 'crew'));
  assert.match(it.number, /^FB-/);

  const admin = await as(t.base, 'admin');
  assert.equal((await admin.get('/admin/suggestions')).status, 200);
  assert.equal((await admin.get(`/admin/suggestions/${id}`)).status, 200);
  // A question must be shared with the employee.
  assert.equal((await admin.post(`/admin/suggestions/${id}/update`, { status: 'Additional Information Needed', body: 'Which straps?' })).status, 400);
  assert.equal((await admin.post(`/admin/suggestions/${id}/update`, { status: 'Under Review', body: 'Internal: check budget' })).status, 302);
  assert.equal((await admin.post(`/admin/suggestions/${id}/update`, { status: 'Approved', body: 'Ordering six this week.', shared: '1' })).status, 302);
  const mine = await crew.get(`/feedback/${id}`);
  assert.match(mine.text, /Ordering six this week/);
  assert.doesNotMatch(mine.text, /Internal: check budget/, 'internal notes are never shown to the submitter');
  assert.equal((await admin.post(`/admin/suggestions/${id}/implemented`, { note: 'Six straps bought for Truck 12.' })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM feedback_items WHERE id = ?').get(id).status, 'Implemented');
  assert.throws(() => t.db.prepare('DELETE FROM feedback_items WHERE id = ?').run(id), /preserved|cannot|not allowed/i);
  assert.throws(() => t.db.prepare("UPDATE feedback_events SET body = 'x' WHERE item_id = ?").run(id), /immutable/);

  // Another crew member cannot open it; crew cannot open management screens.
  const junk = await as(t.base, 'junk');
  assert.equal((await junk.get(`/feedback/${id}`)).status, 404);
  assert.equal((await crew.get('/admin/suggestions')).status, 403);
});

test('feedback: anonymous submissions store no identity and work by receipt code', async () => {
  const crew = await as(t.base, 'crew');
  const before = t.db.prepare('SELECT MAX(id) m FROM audit_log').get().m;
  const r = await crew.post('/feedback', { pathway: 'standard', category: 'Safety concern', title: 'Ramp is slippery', description: 'The warehouse ramp is slick when wet.', privacy: 'anonymous' });
  assert.equal(r.status, 200);
  const code = r.text.match(/class="receipt-code">([^<]+)</)[1];
  const it = t.db.prepare("SELECT * FROM feedback_items WHERE title = 'Ramp is slippery'").get();
  assert.equal(it.submitter_id, null);
  assert.notEqual(it.receipt_hash, code, 'only a hash of the receipt code is stored');
  const logs = t.db.prepare('SELECT * FROM audit_log WHERE id > ?').all(before);
  const crewId = userId(t.db, 'crew');
  for (const l of logs.filter((x) => x.entity_type === 'feedback')) { assert.equal(l.actor_id, null); assert.equal(l.ip, null); assert.match(l.actor_name, /Anonymous/); }
  assert.ok(!t.db.prepare("SELECT 1 FROM files WHERE entity_type = 'feedback' AND entity_id = ? AND uploaded_by = ?").get(it.id, crewId));
  assert.doesNotMatch((await crew.get('/feedback')).text, /Ramp is slippery/, 'anonymous items are not listed under My submissions');

  const admin = await as(t.base, 'admin');
  const view = await admin.get(`/admin/suggestions/${it.id}`);
  assert.match(view.text, /Anonymous/);
  assert.doesNotMatch(view.text, /DEMO Crew/);
  await admin.post(`/admin/suggestions/${it.id}/update`, { status: 'Additional Information Needed', body: 'Which door is it next to?', shared: '1' });
  assert.equal((await crew.post('/feedback/check', { code: 'WRONG-CODE-0000-0000' })).status, 404);
  const look = await crew.post('/feedback/check', { code });
  assert.equal(look.status, 200);
  assert.match(look.text, /Which door is it next to/);
  assert.equal((await crew.post('/feedback/check/reply', { code, body: 'The north loading door.' })).status, 200);
  assert.ok(t.db.prepare("SELECT 1 FROM feedback_events WHERE item_id = ? AND kind = 'submitter_reply' AND body = 'The north loading door.'").get(it.id));
});

test('feedback: serious and confidential concerns are restricted to designated management', async () => {
  const crew = await as(t.base, 'crew');
  const r = await crew.post('/feedback', { pathway: 'serious', category: 'Harassment or discrimination', title: 'Comments on site', description: 'Repeated comments from another crew.', privacy: 'confidential' });
  const id = idFrom(r.location);
  const it = t.db.prepare('SELECT * FROM feedback_items WHERE id = ?').get(id);
  assert.equal(it.pathway, 'serious'); assert.match(it.number, /^SC-/);
  const admin = await as(t.base, 'admin');
  assert.equal((await admin.get(`/admin/suggestions/${id}`)).status, 404, 'administrators without the sensitive permission cannot open serious concerns');
  assert.doesNotMatch((await admin.get('/admin/suggestions')).text, /Comments on site/);
  assert.equal((await admin.get('/reports/serious-concerns?run=1')).status, 403);
  const owner = await as(t.base, 'owner');
  const v = await owner.get(`/admin/suggestions/${id}`);
  assert.equal(v.status, 200);
  assert.match(v.text, /DEMO Crew/, 'designated management sees the confidential submitter');
  const rep = await owner.get('/reports/serious-concerns?run=1');
  assert.match(rep.text, /Comments on site/);

  // Confidential standard submission: admin sees "Confidential", owner sees the name.
  const r2 = await crew.post('/feedback', { pathway: 'standard', category: 'Company culture suggestion', title: 'Break schedule', description: 'Breaks are skipped on long jobs.', privacy: 'confidential' });
  const id2 = idFrom(r2.location);
  const a = await admin.get(`/admin/suggestions/${id2}`);
  assert.equal(a.status, 200);
  assert.doesNotMatch(a.text, /DEMO Crew/);
  const csv = await admin.get('/reports/feedback-suggestions/download?format=csv');
  assert.match(csv.text, /Break schedule/);
  assert.match(csv.text, /Confidential/);
  assert.doesNotMatch(csv.text.split('\n').find((l) => l.includes('Break schedule')), /DEMO Crew/);
});

test('emergency: placeholder procedures cannot be published; approval, acknowledgment and offline copy work', async () => {
  const owner = await as(t.base, 'owner');
  const admin = await as(t.base, 'admin');
  const p = t.db.prepare("SELECT * FROM emergency_procedures WHERE is_starter = 1 ORDER BY id LIMIT 1").get();
  assert.ok(p, 'starter procedure titles are created');
  assert.match(p.draft_body, /Management must/);
  assert.equal((await owner.post(`/admin/emergency/procedures/${p.id}/publish`, { approve: '1', change_note: 'First version' })).status, 400, 'placeholder text cannot be published');
  assert.equal((await admin.post(`/admin/emergency/procedures/${p.id}`, { title: p.title, draft_body: 'TEST procedure: 1. Get everyone to safety. 2. Call 911. 3. Call the office.', requires_ack: '1', sort: '1' })).status, 302);
  assert.equal((await admin.post(`/admin/emergency/procedures/${p.id}/publish`, { approve: '1', change_note: 'First version' })).status, 403, 'administrators cannot approve emergency procedures by default');
  assert.equal((await owner.post(`/admin/emergency/procedures/${p.id}/publish`, { change_note: 'First version' })).status, 400, 'approval box is required');
  assert.equal((await owner.post(`/admin/emergency/procedures/${p.id}/publish`, { approve: '1', change_note: 'First version' })).status, 302);
  const v = t.db.prepare('SELECT * FROM emergency_procedure_versions WHERE procedure_id = ?').get(p.id);
  assert.equal(v.version, 1);
  assert.throws(() => t.db.prepare("UPDATE emergency_procedure_versions SET body = 'x' WHERE procedure_id = ?").run(p.id));

  assert.equal((await admin.post('/admin/emergency/contacts', { name: 'TEST Office', category: 'Office management', phone: '(206) 555-0100' })).status, 302);
  const crew = await as(t.base, 'crew');
  const e = await crew.get('/emergency');
  assert.equal(e.status, 200);
  assert.match(e.text, /href="tel:911"/);
  assert.match(e.text, /href="tel:2065550100"/);
  assert.match(e.text, /Get everyone to safety/);
  assert.match(e.headers.get('cache-control'), /no-cache/);
  assert.equal((await crew.post(`/emergency/procedures/${p.id}/ack`, {})).status, 302);
  assert.ok(t.db.prepare('SELECT 1 FROM emergency_procedure_acks WHERE procedure_id = ? AND user_id = ? AND version = 1').get(p.id, userId(t.db, 'crew')));
  const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  assert.match(sw, /\/emergency/, 'the service worker keeps an offline copy of the emergency page');
  const acks = await owner.get('/reports/emergency-procedure-acks/download?format=csv');
  assert.match(acks.text, /Acknowledged/);
});

test('emergency: safety check-in, need-help alert, recorded on behalf, ended with a note', async () => {
  const admin = await as(t.base, 'admin');
  const r = await admin.post('/admin/emergency/events', { title: 'TEST drill: windstorm', message: 'Tell us you are safe.', is_drill: '1' });
  assert.equal(r.status, 302);
  const ev = t.db.prepare("SELECT * FROM emergency_events WHERE title = 'TEST drill: windstorm'").get();
  const crew = await as(t.base, 'crew');
  assert.match((await crew.get('/')).text, /windstorm/, 'the check-in banner shows on the home screen');
  const n0 = t.db.prepare("SELECT COUNT(*) c FROM notifications WHERE priority = 'urgent'").get().c;
  assert.equal((await crew.post(`/emergency/events/${ev.id}/status`, { status: 'need_help', note: 'Tree on the truck' })).status, 302);
  assert.ok(t.db.prepare("SELECT COUNT(*) c FROM notifications WHERE priority = 'urgent'").get().c > n0, 'need help alerts management urgently');
  const lead = userId(t.db, 'lead');
  assert.equal((await admin.post(`/admin/emergency/events/${ev.id}/record`, { user_id: lead, status: 'safe' })).status, 400, 'recording on behalf needs a note');
  assert.equal((await admin.post(`/admin/emergency/events/${ev.id}/record`, { user_id: lead, status: 'safe', note: 'Called by phone' })).status, 302);
  assert.equal((await admin.get(`/admin/emergency/events/${ev.id}`)).status, 200);
  assert.throws(() => t.db.prepare('DELETE FROM safety_status_reports WHERE event_id = ?').run(ev.id));
  assert.equal((await admin.post(`/admin/emergency/events/${ev.id}/end`, { note: 'Drill complete' })).status, 302);
  assert.equal((await crew.post(`/emergency/events/${ev.id}/status`, { status: 'safe' })).status, 404);
  const rep = await admin.get('/reports/safety-status/download?format=csv');
  assert.match(rep.text, /Tree on the truck/);
  assert.match(rep.text, /Called by phone/);
});

test('discipline: draft, issue, lock, acknowledgment, employee response, addendum, file package', async () => {
  const owner = await as(t.base, 'owner');
  const crewId = userId(t.db, 'crew');
  const crew = await as(t.base, 'crew');
  assert.equal((await crew.get('/admin/discipline')).status, 403);
  const lead = await as(t.base, 'lead');
  assert.equal((await lead.get(`/admin/employees/${crewId}/discipline`)).status, 403);
  assert.equal((await owner.post(`/admin/employees/${userId(t.db, 'owner')}/discipline`, { action_type: 'Verbal warning', title: 'x', description: 'x' })).status, 403, 'no one writes a record about themselves');

  const r = await owner.post(`/admin/employees/${crewId}/discipline`, { action_type: 'Written warning', title: 'TEST: late to three jobs', incident_date: '2026-11-02', description: 'Arrived 30+ minutes late on three jobs.', policy: 'Attendance policy', expectations: 'Arrive at the report time.', follow_up_date: '2026-12-15' });
  assert.equal(r.status, 302);
  const id = idFrom(r.location);
  assert.equal(t.db.prepare('SELECT status FROM disciplinary_actions WHERE id = ?').get(id).status, 'draft');
  assert.equal((await crew.get(`/my-records/discipline/${id}`)).status, 404, 'employees never see drafts');
  assert.doesNotMatch((await crew.get('/profile')).text, /late to three jobs/);
  assert.equal((await owner.post(`/admin/discipline/${id}/issue`, {})).status, 400, 'issuing requires the review confirmation');
  assert.equal((await owner.post(`/admin/discipline/${id}/issue`, { confirm: '1' })).status, 302);
  assert.throws(() => t.db.prepare("UPDATE disciplinary_actions SET description = 'changed' WHERE id = ?").run(id), /locked|preserved|cannot/i);
  assert.throws(() => t.db.prepare('DELETE FROM disciplinary_actions WHERE id = ?').run(id));
  assert.equal((await owner.post(`/admin/discipline/${id}`, { action_type: 'Verbal warning', title: 'changed', description: 'changed' })).status, 400);

  const view = await crew.get(`/my-records/discipline/${id}`);
  assert.equal(view.status, 200);
  assert.match(view.text, /does not mean I agree/);
  assert.match((await crew.get('/profile')).text, /late to three jobs/);
  assert.equal((await crew.post(`/my-records/discipline/${id}/ack`, { ack_name: 'DEMO Crew' })).status, 400);
  assert.equal((await crew.post(`/my-records/discipline/${id}/ack`, { ack_name: 'DEMO Crew', confirm: '1' })).status, 302);
  assert.equal((await crew.post(`/my-records/discipline/${id}/response`, { body: 'Two of those were traffic on I-5.' })).status, 302);
  assert.equal((await owner.post(`/admin/discipline/${id}/entries`, { kind: 'addendum', body: 'Correction: incident date range was Nov 2-6.' })).status, 302);
  const ent = t.db.prepare('SELECT kind FROM disciplinary_entries WHERE action_id = ? ORDER BY id').all(id).map((e) => e.kind);
  assert.deepEqual(ent, ['employee_response', 'addendum']);
  assert.throws(() => t.db.prepare("UPDATE disciplinary_entries SET body = 'x' WHERE action_id = ?").run(id));
  assert.match((await owner.get(`/admin/discipline/${id}`)).text, /traffic on I-5/);
  assert.throws(() => t.db.prepare("UPDATE disciplinary_actions SET status = 'draft' WHERE id = ?").run(id));

  // Another employee cannot read it.
  assert.equal((await lead.get(`/my-records/discipline/${id}`)).status, 404);
  // Register report and the employee file package (only when chosen).
  const reg = await owner.get('/reports/disciplinary-records/download?format=csv');
  assert.match(reg.text, /late to three jobs/);
  const admin = await as(t.base, 'admin');
  assert.equal((await admin.get('/reports/disciplinary-records?run=1')).status, 200, 'administrators hold discipline.manage by default');
  const zip = await owner.post(`/admin/employees/${crewId}/package`, { parts: ['profile', 'discipline'], purpose: 'Phase 7 test' });
  assert.equal(zip.status, 200);
  assert.match(zip.buf.toString('latin1'), /Disciplinary/);
  const zip2 = await owner.post(`/admin/employees/${crewId}/package`, { parts: ['profile'], purpose: 'Phase 7 test' });
  assert.doesNotMatch(zip2.buf.toString('latin1'), /Disciplinary/, 'disciplinary records are excluded unless chosen');

  // Refusal flow on a second record.
  const r2 = await owner.post(`/admin/employees/${crewId}/discipline`, { action_type: 'Documented coaching', title: 'TEST: coaching on lifting', description: 'Reviewed safe lifting.' });
  const id2 = idFrom(r2.location);
  await owner.post(`/admin/discipline/${id2}/issue`, { confirm: '1' });
  assert.equal((await owner.post(`/admin/discipline/${id2}/refused`, { note: 'Declined to sign in the meeting.', witness: 'DEMO Lead' })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM disciplinary_actions WHERE id = ?').get(id2).status, 'refused');
  assert.equal((await owner.post(`/admin/discipline/${id2}/void`, { reason: 'Issued to the wrong person' })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM disciplinary_actions WHERE id = ?').get(id2).status, 'void');
});

test('dashboard: My Work, quick actions, help guides, install page', async () => {
  const crew = await as(t.base, 'crew');
  const home = await crew.get('/');
  for (const label of ['Start Truck Inspection', 'Complete Equipment Checklist', 'View My Schedule', 'Report Scope Change', 'Report Damage or Incident', 'Request Maintenance', 'Request Time Off', 'Contact Management', 'Emergency Resources']) assert.match(home.text, new RegExp(label), label);
  assert.doesNotMatch(home.text, /Admin Dashboard/);
  assert.equal((await crew.get('/my-work')).status, 200);
  assert.equal((await crew.get('/contact-management')).status, 200);
  assert.equal((await crew.get('/install')).status, 200);
  assert.match((await crew.get('/help/employee')).text, /employee guide/i);
  assert.equal((await crew.get('/help/admin')).status, 404);
  assert.equal((await crew.get('/help/backup')).status, 404);
  const owner = await as(t.base, 'owner');
  assert.match((await owner.get('/')).text, /Admin Dashboard/);
  assert.match((await owner.get('/help/admin')).text, /administrator guide/i);
  assert.match((await owner.get('/help/backup')).text, /Backup and restore/);
});

test('launch readiness and restore test', async () => {
  const owner = await as(t.base, 'owner');
  const crew = await as(t.base, 'crew');
  assert.equal((await crew.get('/admin/launch')).status, 403);
  const page = await owner.get('/admin/launch');
  assert.equal(page.status, 200);
  assert.match(page.text, /DEMO account/);
  assert.match(page.text, /does not mean the company is legally compliant/);
  assert.equal((await owner.post('/admin/launch/checks/role_review', { note: 'Reviewed with Kris' })).status, 302);
  assert.ok(t.db.prepare("SELECT 1 FROM launch_checks WHERE key = 'role_review'").get());
  assert.equal((await owner.post('/admin/launch/checks/not_a_check', {})).status, 404);
  const r = await owner.post('/admin/launch/restore-test', {});
  assert.equal(r.status, 302);
  const rt = t.db.prepare("SELECT * FROM launch_checks WHERE key = 'restore_test'").get();
  assert.ok(rt, 'a passing restore test is recorded');
  assert.match(rt.note, /integrity ok/);
  assert.ok(lastAudit('backup.restore_test_passed'));
  // The command-line restore check agrees.
  const b = fs.readdirSync(path.join(t.dataDir, 'backups')).filter((d) => d.startsWith('crew-central-')).sort().pop();
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'restore.js'), '--verify', path.join(t.dataDir, 'backups', b)], { env: { ...process.env, DATA_DIR: t.dataDir } }).toString();
  assert.match(out, /Restore test passed/);
});

test('restore script restores a backup and keeps the previous data aside', async () => {
  const os = require('os');
  const { runBackup } = require('../src/backup');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-restore-'));
  try {
    const src = require('../src/db').open(dir); src.close();
    const r = await runBackup({ dataDir: dir });
    const db2 = new (require('better-sqlite3'))(path.join(dir, 'crew-central.db'));
    db2.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('after_backup', '1', 'x')").run(); db2.close();
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'restore.js'), r.dest], { env: { ...process.env, DATA_DIR: dir } });
    const db3 = new (require('better-sqlite3'))(path.join(dir, 'crew-central.db'), { readonly: true });
    assert.equal(db3.prepare("SELECT 1 FROM settings WHERE key = 'after_backup'").get(), undefined, 'the restored database is the backup');
    db3.close();
    assert.ok(fs.readdirSync(dir).some((d) => d.startsWith('pre-restore-')), 'previous data is kept');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reports: every Phase 7 report runs in every format', async () => {
  const owner = await as(t.base, 'owner');
  const crewId = userId(t.db, 'crew');
  const keys = require('../src/reports/phase7').REPORTS.map((r) => r.key);
  for (const k of keys) for (const fmt of ['', '&format=csv', '&format=xlsx', '&format=pdf']) {
    const r = await owner.get(`/reports/${k}${fmt ? '/download?' + fmt.slice(1) : '?run=1'}&employee=${crewId}`);
    assert.equal(r.status, 200, `${k}${fmt}`);
  }
  const crew = await as(t.base, 'crew');
  const pg = await crew.get('/time-off/new');
  const tok = pg.text.match(/name="client_token" value="([^"]+)"/)[1];
  assert.equal((await crew.post('/time-off', { client_token: tok, category: 'Vacation', start_date: '2027-01-10', end_date: '2027-01-12', comment: 'TEST trip' })).status, 302);
  const act = await owner.get(`/reports/employee-activity/download?format=csv&employee=${crewId}`);
  assert.match(act.text, /Time off,Vacation 2027-01-10 to 2027-01-12/);
  assert.doesNotMatch(act.text, /late to three jobs/, 'disciplinary records stay in their own confidential register');
  for (const k of keys) assert.equal((await crew.get(`/reports/${k}?run=1`)).status, 403, k);
});
