'use strict';
// Equipment catalogue and standard lists are grouped by category in collapsible sections.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

test('catalogue and standard lists show one collapsible group per category', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    await owner.post('/admin/equipment/catalog', { category: 'Zeta Supplies', name: 'Shrink wrap', consumable: '1' });
    await owner.post('/admin/equipment/catalog', { category: 'Alpha Safety', name: 'Fire extinguisher', safety: '1' });
    const page = (await owner.get('/admin/equipment/catalog')).text;
    const cats = [...page.matchAll(/<details class="cat-group" open><summary>([^<]+?) </g)].map((m) => m[1]);
    assert.ok(cats.includes('Zeta Supplies') && cats.includes('Alpha Safety'));
    assert.deepEqual(cats, [...cats].sort((a, b) => a.localeCompare(b)), 'categories in alphabetical order');
    assert.match(page, /data-expand-all/);
    await owner.post('/admin/equipment/profiles', { name: 'Test truck list' });
    const lists = (await owner.get('/admin/equipment/profiles')).text;
    assert.match(lists, /<details class="cat-group" open><summary>Alpha Safety/);
    assert.match(lists, /name="q_\d+"/);
  } finally { await t.stop(); }
});

test('each truck checklist, inventory and vehicle page group equipment by category', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    const loc = t.db.prepare('SELECT id FROM locations LIMIT 1').get().id;
    const v = { id: Number(t.db.prepare("INSERT INTO vehicles (unit_number, name, location_id, qr_token, created_at, updated_at) VALUES ('T-901', 'Test truck', ?, 'qr-test-901', datetime('now'), datetime('now'))").run(loc).lastInsertRowid) };
    const items = t.db.prepare("SELECT id FROM equipment_items WHERE status = 'active' LIMIT 4").all();
    for (const i of items) t.db.prepare("INSERT INTO equipment_stock (holder_type, holder_id, item_id, required_qty, on_hand, damaged, updated_at) VALUES ('vehicle', ?, ?, 2, 1, 0, datetime('now')) ON CONFLICT(holder_type, holder_id, item_id) DO UPDATE SET required_qty = 2").run(v.id, i.id);
    const check = (await owner.get(`/equipment/check/${v.id}`)).text;
    assert.match(check, /<details class="cat-group" open><summary>/);
    assert.match(check, /name="a_\d+"/);
    assert.match((await owner.get(`/admin/equipment/stock?holder=vehicle:${v.id}`)).text, /class="cat-group"/);
    assert.match((await owner.get(`/fleet/${v.id}`)).text, /class="cat-group" open/);
  } finally { await t.stop(); }
});
