'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId, Client, DEMO_PASSWORD } = require('./helpers');
const { REPORTS } = require('../src/reports/definitions');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

async function createAnnouncement(c, extra = {}) {
  await c.get('/admin/announcements/new');
  const r = await c.post('/admin/announcements', {
    title: 'Ramp safety update', body: 'Always chock wheels before using the loading ramp.\n\nSecond paragraph.', category: 'Safety Alerts',
    priority: 'Urgent', requires_ack: '1', audience_type: 'all', when: 'now', ...extra,
  });
  assert.equal(r.status, 302, r.text.slice(0, 400));
  return Number(r.location.split('/').pop());
}

test('announcement acknowledgment lifecycle with preserved versions', async () => {
  const owner = await as(t.base, 'owner');
  const id = await createAnnouncement(owner);
  const crew = await as(t.base, 'crew');
  const home = await crew.get('/');
  assert.ok(home.text.includes('Ramp safety update'), 'urgent item on home');
  assert.ok(home.text.includes('alert-banner'), 'urgent banner shown above routine content');
  const view = await crew.get(`/announcements/${id}`);
  assert.equal(view.status, 200);
  assert.ok(t.db.prepare('SELECT 1 FROM announcement_views WHERE announcement_id = ? AND user_id = ?').get(id, userId(t.db, 'crew')), 'view tracked');
  const ack = await crew.post(`/announcements/${id}/ack`, { version: 1, confirm: '1' });
  assert.equal(ack.status, 302);
  const dup = await crew.post(`/announcements/${id}/ack`, { version: 1, confirm: '1' });
  assert.equal(dup.status, 302);
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM announcement_acks WHERE announcement_id = ? AND user_id = ?').get(id, userId(t.db, 'crew')).c, 1, 'no duplicate acks');

  // Meaningful edit requires re-acknowledgment; original text kept
  await owner.get(`/admin/announcements/${id}/edit`);
  const ed = await owner.post(`/admin/announcements/${id}/edit`, { title: 'Ramp safety update (revised)', body: 'Chock wheels AND use a spotter.', category: 'Safety Alerts', priority: 'Urgent', requires_ack: '1', change_note: 'Added spotter rule', reack: '1' });
  assert.equal(ed.status, 302, ed.text.slice(0, 300));
  const versions = t.db.prepare('SELECT * FROM announcement_versions WHERE announcement_id = ? ORDER BY version').all(id);
  assert.equal(versions.length, 2);
  assert.match(versions[0].body, /Always chock wheels/);
  const rows = require('../src/reports/definitions').ackRows(t.db, { announcement: id });
  const crewRow = rows.find((x) => x.user_id === userId(t.db, 'crew'));
  assert.match(crewRow.ack_status, /Re-acknowledgment required \(acknowledged v1\)/);
  // Stale version ack rejected
  await crew.get(`/announcements/${id}`);
  await crew.post(`/announcements/${id}/ack`, { version: 1, confirm: '1' });
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM announcement_acks WHERE announcement_id = ? AND version = 2').get(id).c, 0);
  await crew.post(`/announcements/${id}/ack`, { version: 2, confirm: '1' });
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM announcement_acks WHERE announcement_id = ? AND version = 2').get(id).c, 1);

  // Records cannot be altered at the database level
  assert.throws(() => t.db.prepare('UPDATE announcement_versions SET body = ? WHERE announcement_id = ?').run('tampered', id), /immutable/);
  assert.throws(() => t.db.prepare('DELETE FROM announcement_acks WHERE announcement_id = ?').run(id), /immutable/);

  // Reminder only goes to outstanding people
  await owner.get(`/admin/announcements/${id}`);
  const rem = await owner.post(`/admin/announcements/${id}/remind`, {});
  assert.equal(rem.status, 302);
  const reminded = t.db.prepare("SELECT user_id FROM notifications WHERE kind = 'reminder'").all().map((x) => x.user_id);
  assert.ok(!reminded.includes(userId(t.db, 'crew')), 'acknowledged employee not reminded');
  assert.ok(reminded.includes(userId(t.db, 'junk')));
});

test('targeted announcements only reach the selected location, and attachments stay private', async () => {
  const owner = await as(t.base, 'owner');
  const oak = t.db.prepare("SELECT id FROM locations WHERE name LIKE 'Oak Harbor%'").get().id;
  await owner.get('/admin/announcements/new');
  const fd = new FormData();
  Object.entries({ _csrf: owner.csrf, title: 'Oak Harbor yard closed Friday', body: 'Use the Freeland yard.', category: 'Operational Updates', priority: 'Important', audience_type: 'locations', locations: String(oak), when: 'now' }).forEach(([k, v]) => fd.append(k, v));
  fd.append('files', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), 'yard-map.pdf');
  const res = await fetch(`${t.base}/admin/announcements`, { method: 'POST', body: fd, headers: { cookie: owner.cookieHeader(), origin: t.base }, redirect: 'manual' });
  assert.equal(res.status, 302);
  const id = Number(res.headers.get('location').split('/').pop());
  const file = t.db.prepare("SELECT * FROM files WHERE purpose = 'announcement_attachment' AND entity_id = ?").get(id);
  assert.ok(file && file.sha256.length === 64, 'attachment stored with checksum');
  const crew = await as(t.base, 'crew'); // Oak Harbor
  const junk = await as(t.base, 'junk'); // Freeland
  assert.equal((await crew.get(`/announcements/${id}`)).status, 200);
  assert.equal((await crew.get(`/files/${file.id}`)).status, 200);
  assert.equal((await junk.get(`/announcements/${id}`)).status, 404);
  assert.equal((await junk.get(`/files/${file.id}`)).status, 403);
  assert.equal((await new Client(t.base).get(`/files/${file.id}`)).status, 401);
});

test('scheduled announcements publish on time, not before', async () => {
  const owner = await as(t.base, 'owner');
  await owner.get('/admin/announcements/new');
  const r = await owner.post('/admin/announcements', { title: 'Holiday party', body: 'Details soon.', category: 'Company Events', priority: 'Informational', audience_type: 'all', when: 'schedule', publish_at: '2099-01-01T09:00' });
  const id = Number(r.location.split('/').pop());
  const a = t.db.prepare('SELECT * FROM announcements WHERE id = ?').get(id);
  assert.equal(a.status, 'scheduled');
  assert.equal(a.publish_at, '2099-01-01T17:00:00.000Z', 'Pacific time converted to UTC');
  assert.equal(t.app.locals.svc.publishDue(), 0);
  t.db.prepare("UPDATE announcements SET publish_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(id);
  assert.equal(t.app.locals.svc.publishDue(), 1);
  assert.equal(t.db.prepare('SELECT status FROM announcements WHERE id = ?').get(id).status, 'published');
});

test('deactivating an employee ends access but preserves every record', async () => {
  const owner = await as(t.base, 'owner');
  const crew = await as(t.base, 'crew');
  const crewId = userId(t.db, 'crew');
  await owner.get(`/admin/employees/${crewId}`);
  const noReason = await owner.post(`/admin/employees/${crewId}/status`, { to_status: 'deactivated' });
  assert.equal(noReason.status, 400, 'reason required');
  const r = await owner.post(`/admin/employees/${crewId}/status`, { to_status: 'deactivated', reason: 'Moved out of state', separation_date: '2026-11-15' });
  assert.equal(r.status, 302);
  assert.equal((await crew.get('/')).status, 302, 'existing session ended');
  const relogin = await new Client(t.base).post('/login', { email: 'crew@demo.crewcentral.test', password: DEMO_PASSWORD, next: '/' });
  assert.match(relogin.location, /e=1/);
  assert.throws(() => t.db.prepare('DELETE FROM users WHERE id = ?').run(crewId), /cannot be deleted/);
  assert.ok(t.db.prepare('SELECT COUNT(*) c FROM announcement_acks WHERE user_id = ?').get(crewId).c > 0, 'acknowledgments kept');
  const former = await owner.get('/reports/former-employees?run=1');
  assert.ok(former.text.includes('DEMO Crew Member'));
  assert.ok(former.text.includes('Nov 15, 2026'));
  const hist = await owner.get(`/reports/account-status-history?employee=${crewId}`);
  assert.ok(hist.text.includes('Moved out of state'));
  // Rehire sends a fresh invitation
  await owner.get(`/admin/employees/${crewId}`);
  const re = await owner.post(`/admin/employees/${crewId}/status`, { to_status: 'invited', reason: 'Rehired' });
  assert.equal(re.status, 200);
  const link = re.text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];
  const anon = new Client(t.base);
  assert.equal((await anon.get(`/invite/${link}`)).status, 200);
  const accept = await anon.post(`/invite/${link}`, { password: 'brand-new-pass-1', confirm: 'brand-new-pass-1' });
  assert.equal(accept.status, 302);
  assert.equal(t.db.prepare('SELECT status FROM users WHERE id = ?').get(crewId).status, 'active');
  assert.equal((await new Client(t.base).get(`/invite/${link}`)).text.includes('expired'), true, 'invite links work once');
});

test('the audit trail is append-only and tamper-evident', async () => {
  const n = t.db.prepare('SELECT COUNT(*) c FROM audit_log').get().c;
  assert.ok(n > 10);
  assert.throws(() => t.db.prepare("UPDATE audit_log SET action = 'x'").run(), /append-only/);
  assert.throws(() => t.db.prepare('DELETE FROM audit_log').run(), /append-only/);
  assert.equal(t.app.locals.audit.verifyChain().ok, true);
  const owner = await as(t.base, 'owner');
  const page = await owner.get('/admin/audit-log?verify=1');
  assert.ok(page.text.includes('Integrity verified'));
});

test('every report renders and downloads as PDF, Excel and CSV, and each download is logged', async () => {
  const owner = await as(t.base, 'owner');
  const before = t.db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'report.downloaded'").get().c;
  // Hidden reports (message exports) are only reachable through their purpose-recorded export page.
  for (const def of REPORTS.filter((x) => !x.hidden)) {
    const view = await owner.get(`/reports/${def.key}?run=1`);
    assert.equal(view.status, 200, `${def.key} view`);
    const pdf = await owner.get(`/reports/${def.key}/download?format=pdf&from=2000-01-01&to=2099-12-31`);
    assert.equal(pdf.status, 200, `${def.key} pdf`);
    assert.equal(pdf.buf.subarray(0, 4).toString(), '%PDF');
    const xlsx = await owner.get(`/reports/${def.key}/download?format=xlsx`);
    assert.equal(xlsx.status, 200); assert.equal(xlsx.buf.subarray(0, 2).toString(), 'PK');
    const csv = await owner.get(`/reports/${def.key}/download?format=csv`);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-disposition'), /BackBreakersNW_.*RPT-\d{8}-\d{3}\.csv/);
  }
  const after = t.db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'report.downloaded'").get().c;
  assert.equal(after - before, REPORTS.filter((x) => !x.hidden).length * 3);
  for (const def of REPORTS.filter((x) => x.hidden)) assert.equal((await owner.get(`/reports/${def.key}?run=1`)).status, 404, `${def.key} hidden`);
});

test('report totals match the underlying records and exports include everything, not just one screen', async () => {
  // Add enough records to exceed the on-screen limit
  const { svc } = t.app.locals;
  const role = t.db.prepare("SELECT id FROM roles WHERE key = 'crew'").get().id;
  const ins = t.db.prepare("INSERT INTO users (employee_number, legal_name, email, role_id, status, is_demo, created_at, updated_at) VALUES (?,?,?,?, 'active', 1, ?, ?)");
  t.db.transaction(() => { for (let i = 0; i < 520; i++) ins.run(svc.nextEmployeeNumber(), `DEMO Bulk ${i}`, `bulk${i}@demo.test`, role, new Date().toISOString(), new Date().toISOString()); })();
  const owner = await as(t.base, 'owner');
  const csv = await owner.get('/reports/active-roster/download?format=csv');
  const lines = csv.text.trim().split(/\r\n/).length - 1;
  const actual = t.db.prepare("SELECT COUNT(*) c FROM users WHERE status <> 'deactivated'").get().c;
  assert.equal(lines, actual);
  const view = await owner.get('/reports/active-roster?run=1');
  assert.ok(view.text.includes(`Showing the first 500 of ${actual}`));
});

test('administrators without confidential access cannot export audit logs or employee files', async () => {
  const admin = await as(t.base, 'admin');
  assert.equal((await admin.get('/reports/audit-log/download?format=csv')).status, 403);
  assert.equal((await admin.get('/reports/user-permissions')).status, 403);
  assert.equal((await admin.get(`/admin/employees/${userId(t.db, 'junk')}/package`)).status, 403);
  assert.equal((await admin.get('/reports/active-roster')).status, 200);
});

test('employee file package contains only the selected categories, with checksums', async () => {
  const owner = await as(t.base, 'owner');
  const id = userId(t.db, 'junk');
  t.db.prepare('INSERT INTO management_notes (user_id, body, author_id, created_at) VALUES (?,?,?,?)').run(id, 'PRIVATE NOTE TEXT', userId(t.db, 'owner'), new Date().toISOString());
  await owner.get(`/admin/employees/${id}/package`);
  const r = await owner.post(`/admin/employees/${id}/package`, { parts: ['profile', 'acks'], purpose: 'Test records request' });
  assert.equal(r.status, 200);
  assert.equal(r.buf.subarray(0, 2).toString(), 'PK');
  const names = r.buf.toString('latin1');
  assert.ok(names.includes('SHA256SUMS.txt') && names.includes('00_Document_Index.csv') && names.includes('01_Profile/'));
  assert.ok(!names.includes('Management_Notes'), 'confidential notes excluded unless selected');
});

test('full data export excludes passwords and sign-in secrets', async () => {
  const owner = await as(t.base, 'owner');
  await owner.get('/admin/settings');
  const r = await owner.post('/admin/data-export', {});
  assert.equal(r.status, 200);
  assert.equal(r.buf.subarray(0, 2).toString(), 'PK');
  const admin = await as(t.base, 'admin');
  assert.equal((await admin.post('/admin/data-export', {})).status, 403);
  // Inspect contents
  const fs = require('fs'); const path = require('path'); const os = require('os'); const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-exp-'));
  fs.writeFileSync(path.join(dir, 'x.zip'), r.buf);
  execFileSync('python3', ['-I', '-c', 'import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', path.join(dir, 'x.zip'), path.join(dir, 'out')]);
  const users = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'tables', 'users.json'), 'utf8'));
  assert.ok(users.length > 0 && users.every((u) => !('password_hash' in u) && !('mfa_secret' in u)));
  assert.ok(!fs.existsSync(path.join(dir, 'out', 'tables', 'sessions.json')));
  const Database = require('better-sqlite3');
  const snap = new Database(path.join(dir, 'out', 'database', 'crew-central.db'), { readonly: true });
  assert.equal(snap.prepare('SELECT COUNT(*) c FROM users WHERE password_hash IS NOT NULL').get().c, 0);
  assert.equal(snap.prepare('SELECT COUNT(*) c FROM sessions').get().c, 0);
  snap.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('correction requests change the record only after approval, with an audit entry', async () => {
  const junk = await as(t.base, 'junk');
  await junk.get('/profile');
  await junk.post('/profile/corrections', { field: 'phone', requested_value: '360-555-0123', reason: 'New number' });
  const id = userId(t.db, 'junk');
  assert.equal(t.db.prepare('SELECT phone FROM users WHERE id = ?').get(id).phone, null);
  const admin = await as(t.base, 'admin');
  await admin.get('/admin/corrections');
  const req = t.db.prepare("SELECT id FROM correction_requests WHERE user_id = ? AND status = 'pending'").get(id);
  await admin.post(`/admin/corrections/${req.id}`, { decision: 'approved' });
  assert.equal(t.db.prepare('SELECT phone FROM users WHERE id = ?').get(id).phone, '360-555-0123');
  const entry = t.db.prepare("SELECT * FROM audit_log WHERE action = 'employee.updated' AND entity_id = ? ORDER BY id DESC").get(String(id));
  assert.match(entry.after_json, /360-555-0123/);
  assert.match(entry.reason, /correction request/);
});

test('login lockout after repeated failures', async () => {
  const c = new Client(t.base);
  for (let i = 0; i < 5; i++) await c.post('/login', { email: 'lead@demo.crewcentral.test', password: 'wrong', next: '/' });
  const r = await c.post('/login', { email: 'lead@demo.crewcentral.test', password: DEMO_PASSWORD, next: '/' });
  assert.match(r.location, /e=lock/);
});

test('two-step sign-in works end to end', async () => {
  const { totp } = require('../src/auth');
  const owner = await as(t.base, 'owner');
  await owner.post('/profile/mfa/start', {});
  const secret = t.db.prepare('SELECT mfa_secret FROM users WHERE id = ?').get(userId(t.db, 'owner')).mfa_secret;
  await owner.get('/profile');
  await owner.post('/profile/mfa/enable', { code: totp(secret) });
  assert.equal(t.db.prepare('SELECT mfa_enabled FROM users WHERE id = ?').get(userId(t.db, 'owner')).mfa_enabled, 1);
  const c = new Client(t.base);
  const r = await c.post('/login', { email: 'owner@demo.crewcentral.test', password: DEMO_PASSWORD, next: '/admin' });
  assert.match(r.location, /\/login\/mfa/);
  assert.equal((await c.get('/admin')).status, 302, 'password alone is not enough');
  await c.get('/login/mfa');
  const ok = await c.post('/login/mfa', { code: totp(secret), next: '/admin' });
  assert.equal(ok.location, '/admin');
  assert.equal((await c.get('/admin')).status, 200);
});
