'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('inspections: Owners and Admins can edit a submitted inspection; originals are kept', async () => {
  const admin = await as(t.base, 'admin'); const lead = await as(t.base, 'lead'); const crew = await as(t.base, 'crew');
  await admin.get('/admin/fleet/new');
  await admin.post('/admin/fleet', { unit_number: 'E1', name: 'DEMO Truck', kind: 'Box truck', mileage: '1000' });
  const vid = t.db.prepare("SELECT id FROM vehicles WHERE unit_number = 'E1'").get().id;
  const page = await crew.get(`/inspections/new?vehicle=${vid}&kind=pre`);
  const cv = page.text.match(/name="checklist_version_id" value="(\d+)"/)[1];
  const items = JSON.parse(t.db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE id = ?').get(cv).items_json);
  const fd = new FormData(); fd.append('_csrf', crew.csrf);
  for (const [k, v] of Object.entries({ vehicle_id: vid, kind: 'pre', checklist_version_id: cv, client_token: 'edit-test-1', mileage: 1010, ack: 1 })) fd.append(k, String(v));
  items.forEach((it, k) => fd.append(`r_${k}`, 'Pass'));
  const sub = await crew.req('POST', '/inspections', { body: fd });
  const id = Number(sub.location.match(/inspections\/(\d+)/)[1]);
  // No direct changes without an amendment
  assert.throws(() => t.db.prepare('UPDATE inspections SET mileage = 5 WHERE id = ?').run(id), /recorded amendment/);
  assert.throws(() => t.db.prepare('UPDATE inspections SET user_id = 1 WHERE id = ?').run(id), /preserved/);
  // Only Owners/Admins
  assert.doesNotMatch((await crew.get(`/inspections/${id}`)).text, /\/edit">Edit/);
  assert.equal((await lead.get(`/inspections/${id}/edit`)).status, 403);
  assert.equal((await crew.post(`/inspections/${id}/edit`, { reason: 'x', mileage: 1 })).status, 403);
  assert.match((await admin.get(`/inspections/${id}`)).text, /\/edit">Edit/);
  const tires = items.findIndex((x) => x.name === 'Tires');
  assert.equal((await admin.post(`/inspections/${id}/edit`, { mileage: 1012, [`r_${tires}`]: 'Defect Identified', [`d_${tires}`]: '' , reason: 'x' })).status, 400, 'defect needs a description');
  assert.equal((await admin.post(`/inspections/${id}/edit`, { mileage: 1012 })).status, 400, 'reason required');
  const r = await admin.post(`/inspections/${id}/edit`, { mileage: 1012, [`r_${tires}`]: 'Defect Identified', [`d_${tires}`]: 'DEMO low tread', x_comments: 'DEMO fixed note', reason: 'DEMO driver misread the odometer' });
  assert.equal(r.status, 302);
  const row = t.db.prepare('SELECT * FROM inspections WHERE id = ?').get(id);
  assert.equal(row.mileage, 1012); assert.equal(row.defect_count, 1); assert.equal(row.critical, 1);
  const a = t.db.prepare('SELECT * FROM inspection_amendments WHERE inspection_id = ?').get(id);
  assert.equal(a.before_mileage, 1010);
  assert.equal(JSON.parse(a.before_results_json)[tires].result, 'Pass');
  assert.ok(t.db.prepare("SELECT 1 FROM inspection_defects WHERE inspection_id = ? AND item = 'Tires'").get(id));
  assert.throws(() => t.db.prepare('DELETE FROM inspection_amendments').run(), /permanent/);
  const view = (await admin.get(`/inspections/${id}`)).text;
  assert.match(view, /Edit History/); assert.match(view, /Mileage: 1010 → 1012/); assert.match(view, /DEMO driver misread the odometer/);
});

test('inspections: fixing a wrong mileage on an inspection also fixes the truck, so the next pre-trip works', async () => {
  const admin = await as(t.base, 'admin'); const crew = await as(t.base, 'crew');
  await admin.get('/admin/fleet/new');
  await admin.post('/admin/fleet', { unit_number: 'M1', name: 'DEMO Truck', kind: 'Box truck', mileage: '84000' });
  const vid = t.db.prepare("SELECT id FROM vehicles WHERE unit_number = 'M1'").get().id;
  async function pre(miles, token) {
    const page = await crew.get(`/inspections/new?vehicle=${vid}&kind=pre`);
    const cv = page.text.match(/name="checklist_version_id" value="(\d+)"/)[1];
    const items = JSON.parse(t.db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE id = ?').get(cv).items_json);
    const fd = new FormData(); fd.append('_csrf', crew.csrf);
    for (const [k, v] of Object.entries({ vehicle_id: vid, kind: 'pre', checklist_version_id: cv, client_token: token, mileage: miles, ack: 1 })) fd.append(k, String(v));
    items.forEach((it, k) => fd.append(`r_${k}`, 'Pass'));
    return crew.req('POST', '/inspections', { body: fd });
  }
  const s1 = await pre(840500, 'm-1'); // typo: extra digit
  const id = Number(s1.location.match(/inspections\/(\d+)/)[1]);
  const miles = () => t.db.prepare('SELECT mileage FROM vehicles WHERE id = ?').get(vid).mileage;
  assert.equal(miles(), 840500);
  assert.match((await pre(84060, 'm-2')).location, /inspections\/new/, 'blocked before the fix');
  await admin.post(`/inspections/${id}/edit`, { mileage: 84050, reason: 'DEMO extra digit' });
  assert.equal(miles(), 84050, 'truck mileage follows the edit');
  assert.match((await pre(84060, 'm-3')).location, /\?done=1/, 'next pre-trip accepted');
  // One-time repair for edits made before this fix
  const I = require('../src/routes/inspections');
  t.db.prepare("DELETE FROM settings WHERE key = 'inspection_mileage_repaired'").run();
  assert.equal(I.repairEditedMileage(t.app.locals), 0, 'nothing to repair when later readings exist');
  // Simulate an edit made before this fix: inspection lowered, truck left high
  const s4 = await pre(940000, 'm-4'); const id4 = Number(s4.location.match(/inspections\/(\d+)/)[1]);
  const row = t.db.prepare('SELECT * FROM inspections WHERE id = ?').get(id4);
  t.db.prepare('INSERT INTO inspection_amendments (inspection_id, before_mileage, before_results_json, before_extra_json, after_mileage, after_results_json, after_extra_json, reason, amended_by, amended_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id4, 940000, row.results_json, row.extra_json, 84070, row.results_json, row.extra_json, 'DEMO old edit', 1, new Date().toISOString());
  t.db.prepare('UPDATE inspections SET mileage = 84070 WHERE id = ?').run(id4);
  assert.equal(miles(), 940000);
  t.db.prepare("DELETE FROM settings WHERE key = 'inspection_mileage_repaired'").run();
  assert.equal(I.repairEditedMileage(t.app.locals), 1);
  assert.equal(miles(), 84070);
});
