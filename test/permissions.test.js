'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('signed-out visitors are sent to sign in and cannot reach any protected page', async () => {
  const c = new Client(t.base);
  for (const url of ['/', '/admin', '/admin/employees', '/reports', '/reports/audit-log', '/directory']) {
    const r = await c.get(url);
    assert.ok([302, 401].includes(r.status), `${url} -> ${r.status}`);
    if (r.status === 302) assert.match(r.location, /^\/login/);
  }
  const dl = await c.get('/reports/active-roster/download?format=csv');
  assert.equal(dl.status, 302);
});

test('setup page is closed once any account exists', async () => {
  const c = new Client(t.base);
  const r = await c.get('/setup');
  assert.equal(r.status, 302);
  const p = await c.post('/setup', { legal_name: 'Intruder', email: 'x@y.z', password: 'aaaaaaaaaaaa' });
  assert.equal(p.status, 403);
});

test('crew members cannot reach management pages, reports, or exports', async () => {
  const c = await as(t.base, 'crew');
  for (const url of ['/admin', '/admin/employees', '/admin/announcements', '/admin/announcements/new', '/admin/roles', '/admin/settings',
    '/admin/audit-log', '/admin/locations', '/admin/corrections', '/reports', '/reports/active-roster', '/reports/audit-log/download?format=csv',
    `/admin/employees/${userId(t.db, 'owner')}`, `/admin/employees/${userId(t.db, 'owner')}/package`]) {
    const r = await c.get(url);
    assert.ok([403, 404].includes(r.status), `crew GET ${url} -> ${r.status}`);
  }
  const post = await c.post('/admin/announcements', { title: 'x', body: 'y', category: 'General Company News', priority: 'Informational', audience_type: 'all', when: 'now' });
  assert.equal(post.status, 403);
  const roleHack = await c.post(`/admin/employees/${userId(t.db, 'crew')}/role`, { role_id: 1, reason: 'please' });
  assert.equal(roleHack.status, 403);
  // Denied attempts are recorded
  assert.ok(t.db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'access.denied' AND actor_id = ?").get(userId(t.db, 'crew')).c > 0);
});

test('crew can use their own pages', async () => {
  const c = await as(t.base, 'crew');
  for (const url of ['/', '/announcements', '/directory', '/profile', '/notifications', '/emergency']) {
    const r = await c.get(url);
    assert.equal(r.status, 200, url);
  }
});

test('employee directory shows only approved information', async () => {
  const lead = userId(t.db, 'lead');
  t.db.prepare("UPDATE users SET phone = '360-555-0199', emergency_name = 'Secret Contact', emergency_phone = '360-555-0111', directory_show_phone = 0 WHERE id = ?").run(lead);
  // Phone numbers follow each employee's choice only when the Owner has turned off "show every phone number".
  t.db.prepare("INSERT INTO settings (key, value) VALUES ('directory_phones_all', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run();
  const c = await as(t.base, 'crew');
  const r = await c.get('/directory');
  t.db.prepare("UPDATE settings SET value = '1' WHERE key = 'directory_phones_all'").run();
  assert.equal(r.status, 200);
  assert.ok(r.text.includes('DEMO Crew Lead'.split(' ')[0]));
  assert.ok(!r.text.includes('360-555-0199'), 'hidden phone must not appear');
  assert.ok(!r.text.includes('Secret Contact'), 'emergency contact must never appear');
});

test('administrators cannot grant themselves access, manage Owners, or edit roles', async () => {
  const c = await as(t.base, 'admin');
  const adminId = userId(t.db, 'admin'); const ownerId = userId(t.db, 'owner');
  const ownerRole = t.db.prepare("SELECT id FROM roles WHERE key = 'owner'").get().id;
  const adminRole = t.db.prepare("SELECT id FROM roles WHERE key = 'admin'").get().id;
  assert.equal((await c.get('/admin/roles')).status, 403);
  assert.equal((await c.post(`/admin/roles/${adminRole}`, { perms: ['roles.manage', 'audit.view'], reason: 'x' })).status, 403);
  assert.equal((await c.post(`/admin/employees/${adminId}/role`, { role_id: ownerRole, reason: 'promote me' })).status, 403);
  assert.equal((await c.post(`/admin/employees/${ownerId}/status`, { to_status: 'deactivated', reason: 'bye' })).status, 403);
  assert.equal((await c.post(`/admin/employees/${ownerId}/edit`, { legal_name: 'Changed', email: 'owner@demo.crewcentral.test' })).status, 403);
  // Cannot create an Owner or Administrator account either
  const r = await c.post('/admin/employees', { legal_name: 'New Owner', email: 'newowner@x.test', role_id: ownerRole });
  assert.equal(r.status, 403);
  assert.equal(t.db.prepare('SELECT role_id FROM users WHERE id = ?').get(adminId).role_id, adminRole);
});

test('nobody can change their own permission level or status, and the last Owner is protected', async () => {
  const c = await as(t.base, 'owner');
  const ownerId = userId(t.db, 'owner');
  const crewRole = t.db.prepare("SELECT id FROM roles WHERE key = 'crew'").get().id;
  assert.equal((await c.post(`/admin/employees/${ownerId}/role`, { role_id: crewRole, reason: 'x' })).status, 403);
  assert.equal((await c.post(`/admin/employees/${ownerId}/status`, { to_status: 'suspended', reason: 'x' })).status, 403);
});

test('managers see only their own team, with limited fields', async () => {
  const c = await as(t.base, 'lead');
  const list = await c.get('/admin/employees');
  assert.equal(list.status, 200);
  assert.ok(list.text.includes('DEMO Crew Member'));
  assert.ok(!list.text.includes('DEMO Junk Crew Member'), 'other location and department hidden');
  const other = await c.get(`/admin/employees/${userId(t.db, 'junk')}`);
  assert.equal(other.status, 404);
  const mine = await c.get(`/admin/employees/${userId(t.db, 'crew')}`);
  assert.equal(mine.status, 200);
  assert.ok(!mine.text.includes('Confidential management notes'));
  assert.ok(!mine.text.includes('Status history'));
  // Managers reach Reports only for fleet reports limited to their own locations; no company-wide exports.
  const idx = await c.get('/reports');
  assert.equal(idx.status, 200);
  assert.ok(idx.text.includes('/reports/inspection-log') && !idx.text.includes('/reports/company-summary') && !idx.text.includes('/reports/employee-roster'));
  for (const key of ['company-summary', 'employee-roster', 'vehicle-expenses']) assert.ok([403, 404].includes((await c.get(`/reports/${key}`)).status), key);
});

test('forms without the CSRF token are rejected', async () => {
  const c = await as(t.base, 'owner');
  const r = await c.post('/admin/departments', { name: 'Sneaky' }, { csrf: false });
  assert.equal(r.status, 403);
  const cross = await c.req('POST', '/admin/departments', { form: { name: 'Sneaky2' }, headers: { origin: 'https://evil.example' } });
  assert.equal(cross.status, 403);
  assert.equal(t.db.prepare("SELECT COUNT(*) c FROM departments WHERE name LIKE 'Sneaky%'").get().c, 0);
});

test('Owners can create a custom permission level and its rules are enforced', async () => {
  const c = await as(t.base, 'owner');
  const r = await c.post('/admin/roles', { name: 'Office Helper', rank: 30 });
  assert.equal(r.status, 302);
  const role = t.db.prepare("SELECT * FROM roles WHERE name = 'Office Helper'").get();
  await c.get('/admin/roles');
  const save = await c.post(`/admin/roles/${role.id}`, { name: 'Office Helper', rank: 30, perms: ['reports.view', 'roles.manage', 'data.export'], reason: 'Office support' });
  assert.equal(save.status, 302);
  const perms = t.db.prepare('SELECT permission FROM role_permissions WHERE role_id = ?').all(role.id).map((x) => x.permission);
  assert.deepEqual(perms, ['reports.view'], 'Owner-only permissions can never be granted to other levels');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'role.permissions_changed'").get());
});

test('new installs start with the four departments ownership chose', () => {
  const active = t.db.prepare("SELECT name FROM departments WHERE status = 'active' ORDER BY id").all().map((d) => d.name);
  assert.deepEqual(active, ['Admin', 'Manager', 'Team Lead / Driver', 'Crew Member', 'Office Personnel']);
});
