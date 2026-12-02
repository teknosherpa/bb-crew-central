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
