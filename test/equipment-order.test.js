'use strict';
// Owners drag equipment items into their own order within a category; checklists follow that order.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

test('items can be reordered within a category and checklists follow the order', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    for (const n of ['Blankets', 'Dolly', 'Straps']) await owner.post('/admin/equipment/catalog', { category: 'Order Test', name: n });
    const ids = (n) => t.db.prepare('SELECT id FROM equipment_items WHERE category = ? AND name = ?').get('Order Test', n).id;
    const page = (await owner.get('/admin/equipment/catalog')).text;
    assert.match(page, /data-sortable="\/admin\/equipment\/catalog\/order" data-category="Order Test"/);
    assert.match(page, /data-drag-handle/);
    const r = await owner.req('POST', '/admin/equipment/catalog/order', { form: { category: 'Order Test', ids: [ids('Straps'), ids('Blankets'), ids('Dolly')].join(',') }, headers: { 'x-csrf-token': owner.csrf } });
    assert.equal(r.status, 200);
    const order = t.db.prepare("SELECT name FROM equipment_items WHERE category = 'Order Test' ORDER BY sort").all().map((x) => x.name);
    assert.deepEqual(order, ['Straps', 'Blankets', 'Dolly']);
    await owner.post('/admin/equipment/profiles', { name: 'Order list' });
    const lists = (await owner.get('/admin/equipment/profiles')).text;
    assert.match(lists, /data-sortable="\/admin\/equipment\/catalog\/order" data-category="Order Test"/);
    assert.ok(lists.indexOf('>Straps<') < lists.indexOf('>Blankets<'), 'standard lists follow the order');
    const after = (await owner.get('/admin/equipment/catalog')).text;
    assert.ok(after.indexOf('>Straps<') < after.indexOf('>Blankets<') && after.indexOf('>Blankets<') < after.indexOf('>Dolly<'));
    // A truck checklist uses the same order
    const loc = t.db.prepare('SELECT id FROM locations LIMIT 1').get().id;
    const v = Number(t.db.prepare("INSERT INTO vehicles (unit_number, name, location_id, qr_token, created_at, updated_at) VALUES ('T-902', 'Order truck', ?, 'qr-test-902', datetime('now'), datetime('now'))").run(loc).lastInsertRowid);
    for (const n of ['Blankets', 'Dolly', 'Straps']) t.db.prepare("INSERT INTO equipment_stock (holder_type, holder_id, item_id, required_qty, on_hand, damaged, updated_at) VALUES ('vehicle', ?, ?, 1, 1, 0, datetime('now'))").run(v, ids(n));
    const check = (await owner.get(`/equipment/check/${v}`)).text;
    assert.ok(check.indexOf('<b>Straps</b>') < check.indexOf('<b>Blankets</b>') && check.indexOf('<b>Blankets</b>') < check.indexOf('<b>Dolly</b>'));
    // New items go to the end; items from another category are refused; it is audited
    await owner.post('/admin/equipment/catalog', { category: 'Order Test', name: 'Aardvark pad' });
    assert.equal(t.db.prepare("SELECT name FROM equipment_items WHERE category = 'Order Test' ORDER BY sort DESC LIMIT 1").get().name, 'Aardvark pad');
    const other = t.db.prepare("SELECT id FROM equipment_items WHERE category <> 'Order Test' LIMIT 1").get().id;
    const bad = await owner.req('POST', '/admin/equipment/catalog/order', { form: { category: 'Order Test', ids: `${other},${ids('Dolly')}` }, headers: { 'x-csrf-token': owner.csrf } });
    assert.equal(bad.status, 400);
    assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'equipment.items_reordered'").get());
  } finally { await t.stop(); }
});

test('crew members cannot reorder the catalogue', async () => {
  const t = await startApp();
  try {
    const crew = await as(t.base, 'crew');
    await crew.get('/');
    const id = t.db.prepare('SELECT id FROM equipment_items LIMIT 1').get().id;
    const r = await crew.req('POST', '/admin/equipment/catalog/order', { form: { category: 'x', ids: String(id) }, headers: { 'x-csrf-token': crew.csrf } });
    assert.ok(r.status === 403 || r.status === 302, `got ${r.status}`);
  } finally { await t.stop(); }
});

test('standard lists can be renamed and deleted; vehicles using a deleted list keep their counts', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    await owner.post('/admin/equipment/profiles', { name: 'Box truck' });
    const p = t.db.prepare("SELECT id FROM equipment_profiles WHERE name = 'Box truck'").get().id;
    const item = t.db.prepare("SELECT id FROM equipment_items WHERE status = 'active' LIMIT 1").get().id;
    await owner.post(`/admin/equipment/profiles/${p}`, { [`q_${item}`]: '3' });
    const loc = t.db.prepare('SELECT id FROM locations LIMIT 1').get().id;
    const v = Number(t.db.prepare("INSERT INTO vehicles (unit_number, name, location_id, qr_token, equipment_profile_id, created_at, updated_at) VALUES ('T-903', 'List truck', ?, 'qr-test-903', ?, datetime('now'), datetime('now'))").run(loc, p).lastInsertRowid);
    t.db.prepare("INSERT INTO equipment_stock (holder_type, holder_id, item_id, required_qty, on_hand, damaged, updated_at) VALUES ('vehicle', ?, ?, 3, 2, 0, datetime('now'))").run(v, item);
    const page = (await owner.get(`/admin/equipment/profiles?id=${p}`)).text;
    assert.match(page, /Rename list/); assert.match(page, /Delete list/); assert.match(page, /1 vehicle uses this list/);
    await owner.post(`/admin/equipment/profiles/${p}/rename`, { name: '26-ft truck' });
    assert.equal(t.db.prepare('SELECT name FROM equipment_profiles WHERE id = ?').get(p).name, '26-ft truck');
    const r = await owner.post(`/admin/equipment/profiles/${p}/delete`, {});
    assert.equal(r.status, 302);
    assert.equal(t.db.prepare('SELECT COUNT(*) n FROM equipment_profiles WHERE id = ?').get(p).n, 0);
    assert.equal(t.db.prepare('SELECT equipment_profile_id FROM vehicles WHERE id = ?').get(v).equipment_profile_id, null);
    assert.equal(t.db.prepare("SELECT required_qty FROM equipment_stock WHERE holder_type = 'vehicle' AND holder_id = ? AND item_id = ?").get(v, item).required_qty, 3);
    assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'equipment.profile_deleted'").get());
    const crew = await as(t.base, 'crew'); await crew.get('/');
    const denied = await crew.post(`/admin/equipment/profiles/${p}/rename`, { name: 'x' });
    assert.ok(denied.status === 403 || denied.status === 302);
  } finally { await t.stop(); }
});

test('only Owners and Admins change standard lists; everyone else sees them read-only with Suggest an edit', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    await owner.post('/admin/equipment/profiles', { name: 'Junk truck' });
    const p = t.db.prepare("SELECT id FROM equipment_profiles WHERE name = 'Junk truck'").get().id;
    const item = t.db.prepare("SELECT id, name FROM equipment_items WHERE status = 'active' LIMIT 1").get();
    await owner.post(`/admin/equipment/profiles/${p}`, { [`q_${item.id}`]: '2' });
    const admin = await as(t.base, 'admin');
    assert.match((await admin.get(`/admin/equipment/profiles?id=${p}`)).text, /Delete list/);
    assert.equal((await admin.get(`/equipment/lists?id=${p}`)).location, `/admin/equipment/profiles?id=${p}`);
    for (const who of ['lead', 'crew']) {
      const c = await as(t.base, who);
      assert.equal((await c.get(`/admin/equipment/profiles?id=${p}`)).status, 403);
      const page = (await c.get(`/equipment/lists?id=${p}`)).text;
      assert.match(page, /Suggest an edit/, who);
      assert.doesNotMatch(page, /Delete list|Rename list|Save list|name="q_/, who);
      assert.ok(page.includes(item.name), who);
      const href = page.match(/href="(\/feedback\/new\?[^"]+)"/)[1].replace(/&amp;/g, '&');
      const form = (await c.get(href)).text;
      assert.match(form, /value="Suggested edit: Junk truck standard equipment list"/);
      assert.match(form, /<option value="Equipment recommendation" selected/);
      for (const [url, body] of [[`/admin/equipment/profiles/${p}`, { [`q_${item.id}`]: '9' }], [`/admin/equipment/profiles/${p}/rename`, { name: 'x' }], [`/admin/equipment/profiles/${p}/delete`, {}], ['/admin/equipment/profiles', { name: 'y' }]]) {
        const r = await c.post(url, body);
        assert.ok(r.status === 403, `${who} ${url} got ${r.status}`);
      }
    }
    assert.equal(t.db.prepare('SELECT required_qty FROM equipment_profile_items WHERE profile_id = ? AND item_id = ?').get(p, item.id).required_qty, 2);
    assert.equal(t.db.prepare('SELECT name FROM equipment_profiles WHERE id = ?').get(p).name, 'Junk truck');
  } finally { await t.stop(); }
});

test('the catalogue has a Tool Box section, and sections can be added before they have items', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    let page = (await owner.get('/admin/equipment/catalog')).text;
    assert.match(page, /<summary>Tool Box <span class="cat-count">0 items/);
    assert.match(page, /placeholder="Add an item to Tool Box"/);
    await owner.post('/admin/equipment/catalog', { category: 'Tool Box', name: 'Cordless drill' });
    page = (await owner.get('/admin/equipment/catalog')).text;
    assert.match(page, /<summary>Tool Box <span class="cat-count">1 item</);
    assert.match(page, /data-category="Tool Box"/);
    await owner.post('/admin/equipment/categories', { name: 'Ladders' });
    assert.match((await owner.get('/admin/equipment/catalog')).text, /<summary>Ladders <span class="cat-count">0 items/);
    assert.equal((await owner.post('/admin/equipment/categories', { name: 'tool box' })).status, 400);
    assert.equal((await owner.post('/admin/equipment/categories/delete', { name: 'Tool Box' })).status, 400, 'non-empty section cannot be removed');
    await owner.post('/admin/equipment/categories/delete', { name: 'Ladders' });
    assert.doesNotMatch((await owner.get('/admin/equipment/catalog')).text, /<summary>Ladders /);
  } finally { await t.stop(); }
});

test('the Management menu is grouped and opens the group for the current page', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    const page = (await owner.get('/admin/equipment')).text;
    for (const g of ['Overview', 'Employees', 'Jobs &amp; Safety', 'Fleet &amp; Equipment', 'Communication', 'Company Only']) assert.match(page, new RegExp(`<summary>${g} <span class="nav-n">`), g);
    assert.match(page, /<details class="nav-sec" open><summary>Fleet &amp; Equipment/);
    assert.match(page, /<details class="nav-sec" ><summary>Employees/);
    assert.doesNotMatch(page, /<summary>Other /, 'every management page has a group');
    const crew = await as(t.base, 'crew');
    assert.doesNotMatch((await crew.get('/')).text, /class="nav-sec"/);
  } finally { await t.stop(); }
});

test('catalogue items can be renamed, moved and retyped; past checklists keep their names', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    await owner.post('/admin/equipment/catalog', { category: 'Tool Box', name: 'Drill' });
    await owner.post('/admin/equipment/catalog', { category: 'Tool Box', name: 'Hammer' });
    const id = t.db.prepare("SELECT id FROM equipment_items WHERE name = 'Drill'").get().id;
    assert.match((await owner.get('/admin/equipment/catalog')).text, new RegExp(`href="/admin/equipment/catalog/${id}/edit"`));
    assert.match((await owner.get(`/admin/equipment/catalog/${id}/edit`)).text, /value="Drill"/);
    assert.equal((await owner.post(`/admin/equipment/catalog/${id}/edit`, { name: 'Hammer', category: 'Tool Box' })).status, 400, 'duplicate name refused');
    assert.equal((await owner.post(`/admin/equipment/catalog/${id}/edit`, { name: 'Cordless drill', category: 'Power Tools', safety: '1' })).status, 302);
    const row = t.db.prepare('SELECT * FROM equipment_items WHERE id = ?').get(id);
    assert.equal(row.name, 'Cordless drill'); assert.equal(row.category, 'Power Tools'); assert.equal(row.safety, 1);
    assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'equipment.item_edited'").get());
    const crew = await as(t.base, 'crew'); await crew.get('/');
    assert.equal((await crew.post(`/admin/equipment/catalog/${id}/edit`, { name: 'x', category: 'y' })).status, 403);
  } finally { await t.stop(); }
});

test('inventory counts can be corrected without a reason and are still recorded', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    const loc = t.db.prepare('SELECT id FROM locations LIMIT 1').get().id;
    const v = Number(t.db.prepare("INSERT INTO vehicles (unit_number, name, location_id, qr_token, created_at, updated_at) VALUES ('T-904', 'Count truck', ?, 'qr-test-904', datetime('now'), datetime('now'))").run(loc).lastInsertRowid);
    const item = t.db.prepare("SELECT id FROM equipment_items WHERE status = 'active' LIMIT 1").get().id;
    const page = (await owner.get(`/admin/equipment/stock?holder=vehicle:${v}`)).text;
    assert.doesNotMatch(page, /Reason for any count change/);
    const r = await owner.post('/admin/equipment/stock', { holder: `vehicle:${v}`, [`r_${item}`]: '2', [`o_${item}`]: '3' });
    assert.equal(r.status, 302);
    assert.equal(t.db.prepare("SELECT on_hand FROM equipment_stock WHERE holder_type = 'vehicle' AND holder_id = ? AND item_id = ?").get(v, item).on_hand, 3);
    assert.ok(t.db.prepare("SELECT 1 FROM equipment_transfers WHERE kind = 'adjustment' AND item_id = ?").get(item));
  } finally { await t.stop(); }
});

test('sections can be turned off on a standard list, and trucks using it carry nothing from them', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    await owner.post('/admin/equipment/profiles', { name: 'Junk truck' });
    const p = t.db.prepare("SELECT id FROM equipment_profiles WHERE name = 'Junk truck'").get().id;
    const mv = t.db.prepare("SELECT id FROM equipment_items WHERE category = 'Moving Equipment' AND status = 'active' LIMIT 1").get().id;
    const jk = t.db.prepare("SELECT id FROM equipment_items WHERE category = 'Junk Removal Equipment' AND status = 'active' LIMIT 1").get().id;
    const loc = t.db.prepare('SELECT id FROM locations LIMIT 1').get().id;
    const v = Number(t.db.prepare("INSERT INTO vehicles (unit_number, name, location_id, qr_token, equipment_profile_id, created_at, updated_at) VALUES ('J-1', 'Junk', ?, 'qr-j1', ?, datetime('now'), datetime('now'))").run(loc, p).lastInsertRowid);
    await owner.post(`/admin/equipment/profiles/${p}`, { [`q_${mv}`]: '2', [`q_${jk}`]: '3', apply: '1' });
    let page = (await owner.get(`/admin/equipment/profiles?id=${p}`)).text;
    assert.match(page, /value="off:Moving Equipment"/);
    // Turning a section off keeps other unsaved quantities typed on the form
    await owner.post(`/admin/equipment/profiles/${p}`, { [`q_${mv}`]: '2', [`q_${jk}`]: '5', apply: '1', toggle: 'off:Moving Equipment' });
    page = (await owner.get(`/admin/equipment/profiles?id=${p}`)).text;
    assert.match(page, /Sections Turned Off for This List/);
    assert.match(page, /value="on:Moving Equipment"/);
    assert.doesNotMatch(page, new RegExp(`name="q_${mv}"`));
    const items = new Map(t.db.prepare('SELECT item_id, required_qty FROM equipment_profile_items WHERE profile_id = ?').all(p).map((x) => [x.item_id, x.required_qty]));
    assert.equal(items.get(jk), 5); assert.equal(items.has(mv), false);
    assert.equal(t.db.prepare("SELECT required_qty FROM equipment_stock WHERE holder_type = 'vehicle' AND holder_id = ? AND item_id = ?").get(v, mv).required_qty, 0);
    // Saving the form again (hidden section not on the form) keeps everything
    await owner.post(`/admin/equipment/profiles/${p}`, { [`q_${jk}`]: '5' });
    assert.equal(t.db.prepare('SELECT required_qty FROM equipment_profile_items WHERE profile_id = ? AND item_id = ?').get(p, jk).required_qty, 5);
    await owner.post(`/admin/equipment/profiles/${p}`, { [`q_${jk}`]: '5', toggle: 'on:Moving Equipment' });
    assert.match((await owner.get(`/admin/equipment/profiles?id=${p}`)).text, new RegExp(`name="q_${mv}"`));
  } finally { await t.stop(); }
});

test('the phone Menu page lists everyday pages and the Management groups', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    const page = (await owner.get('/menu')).text;
    assert.match(page, /href="\/menu"/);
    assert.match(page, /<summary>Everyday /);
    assert.match(page, /<summary>Fleet &amp; Equipment /);
    assert.match(page, /href="\/admin\/equipment"/);
    const crew = await as(t.base, 'crew');
    const c = (await crew.get('/menu')).text;
    assert.match(c, /<summary>Everyday /);
    assert.doesNotMatch(c, /Fleet &amp; Equipment|href="\/admin\/equipment"/);
  } finally { await t.stop(); }
});
