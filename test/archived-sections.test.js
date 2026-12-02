'use strict';
// Archived items sit in a closed "Archived" section, visible only to Owners and Administrators.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('archived departments and equipment move to a closed Archived section', async () => {
  const owner = await as(t.base, 'owner'); const admin = await as(t.base, 'admin');
  await owner.post('/admin/departments', { name: 'Old Test Department' });
  const d = t.db.prepare("SELECT id FROM departments WHERE name = 'Old Test Department'").get().id;
  await owner.post(`/admin/departments/${d}/status`, { status: 'archived' });
  const page = (await owner.get('/admin/locations')).text;
  const main = page.split('Archived departments')[0];
  assert.match(page, /<details class="cat-group archived-group"><summary>Archived departments <span class="cat-count">\d+/);
  const archivedPart = page.split('Archived departments')[1];
  assert.ok(archivedPart.includes('Old Test Department'));
  assert.ok(!main.slice(main.lastIndexOf('<h2>Departments</h2>')).includes('Old Test Department'), 'not in the main list');

  await owner.post('/admin/equipment/catalog', { category: 'Test Cat', name: 'Old dolly' });
  const it = t.db.prepare("SELECT id FROM equipment_items WHERE name = 'Old dolly'").get().id;
  await owner.post(`/admin/equipment/catalog/${it}/archive`, {});
  const cat = (await owner.get('/admin/equipment/catalog')).text;
  assert.match(cat, /Archived items/);
  assert.ok(cat.split('Archived items')[1].includes('Old dolly'));
  assert.ok(!cat.split('Archived items')[0].includes('Old dolly'));
  assert.match((await admin.get('/admin/equipment/catalog')).text, /Archived items/, 'administrators see it');
});

test('other permission levels never see archived sections, even with access to the page', async () => {
  const mgr = t.db.prepare("SELECT id FROM roles WHERE key = 'manager'").get().id;
  t.db.prepare("INSERT OR IGNORE INTO role_permissions (role_id, permission) VALUES (?, 'org.manage')").run(mgr);
  const lead = await as(t.base, 'lead');
  const page = await lead.get('/admin/locations');
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /Archived departments/);
  assert.doesNotMatch(page.text, /Old Test Department/);
});
