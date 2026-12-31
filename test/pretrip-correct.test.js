'use strict';
// Owners and Admins can complete or close a pre-trip that was started and not submitted (Kris, 2026-12-31).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');
const { pacificToday } = require('../src/util');

let t; let vid; let crew; let admin; let items; let cv; let n = 0;
test.before(async () => {
  t = await startApp(); admin = await as(t.base, 'admin'); crew = await as(t.base, 'crew');
  await admin.post('/admin/fleet', { unit_number: 'C1', name: 'DEMO Truck', kind: 'Box truck', mileage: '1000' });
  vid = t.db.prepare("SELECT id FROM vehicles WHERE unit_number = 'C1'").get().id;
  t.db.prepare("UPDATE vehicles SET inspection_days = '0,1,2,3,4,5,6' WHERE id = ?").run(vid);
  cv = (await crew.get(`/inspections/new?vehicle=${vid}&kind=pre`)).text.match(/name="checklist_version_id" value="(\d+)"/)[1];
  items = JSON.parse(t.db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE id = ?').get(cv).items_json);
});
test.after(async () => { await t.stop(); });

async function start(answers) {
  const token = `correct-${n += 1}`;
  const r = JSON.parse((await crew.post('/inspections/draft', { vehicle_id: vid, checklist_version_id: cv, client_token: token, answers: JSON.stringify(answers) })).text);
  return { id: r.id, token };
}
const draft = (id) => t.db.prepare('SELECT * FROM pretrip_drafts WHERE id = ?').get(id);
const all = (v) => Object.fromEntries(items.map((_, k) => [`r_${k}`, v]));
const missing = async () => (await admin.get(`/reports/missing-inspections?run=1&vehicle=${vid}&inspkind=pre&from=${pacificToday()}&to=${pacificToday()}`)).text;

test('only Owners and Admins can open or correct one', async () => {
  const d = await start({ mileage: '1001' }); const lead = await as(t.base, 'lead');
  for (const c of [crew, lead]) {
    assert.equal((await c.get(`/inspections/unfinished/${d.id}`)).status, 403);
    assert.equal((await c.post(`/inspections/unfinished/${d.id}/complete`, { ...all('Pass'), reason: 'x' })).status, 403);
    assert.equal((await c.post(`/inspections/unfinished/${d.id}/close`, { reason: 'x' })).status, 403);
  }
  assert.doesNotMatch((await lead.get('/admin/inspections')).text, /inspections\/unfinished/);
  assert.match((await admin.get('/admin/inspections')).text, new RegExp(`/inspections/unfinished/${d.id}">Correct`));
  // Closing needs a reason, records no inspection, and releases the employee
  assert.equal((await admin.post(`/inspections/unfinished/${d.id}/close`, { reason: '' })).status, 400);
  await admin.post(`/inspections/unfinished/${d.id}/close`, { reason: 'DEMO wrong truck' });
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM inspections').get().c, 0);
  assert.equal((await crew.req('GET', '/', { headers: { accept: 'text/html' } })).status, 200);
  const list = (await admin.get('/admin/inspections')).text;
  assert.match(list, /Pre-Trips Closed by Management[\s\S]*DEMO wrong truck/); assert.doesNotMatch(list, /">Correct</);
  // The employee's page is told, instead of starting it again
  const r = JSON.parse((await crew.post('/inspections/draft', { vehicle_id: vid, checklist_version_id: cv, client_token: d.token, draft_id: d.id, answers: '{"mileage":"1002"}' })).text);
  assert.equal(r.done, '/'); assert.equal(draft(d.id).answers_json, '{"mileage":"1001"}');
});

test('completing keeps the driver\'s answers, marks what management entered, and never signs for the driver', async () => {
  const d = await start({ mileage: '1010', r_0: 'Pass', r_1: 'Defect Identified', d_1: 'DEMO dim', ack: '1' });
  const page = (await admin.get(`/inspections/unfinished/${d.id}`)).text;
  assert.match(page, /value="1010"/); assert.match(page, /DEMO dim/); assert.match(page, /Not answered/);
  assert.equal((await admin.post(`/inspections/unfinished/${d.id}/complete`, { ...all('Pass') })).status, 400, 'reason required');
  assert.equal((await admin.post(`/inspections/unfinished/${d.id}/complete`, { mileage: '1010', reason: 'x' })).status, 400, 'nothing checked');
  const r = await admin.post(`/inspections/unfinished/${d.id}/complete`, { ...all('Pass'), r_2: '', mileage: '1010', reason: 'DEMO phone died' });
  const id = Number(r.location.match(/inspections\/(\d+)/)[1]);
  const i = t.db.prepare('SELECT * FROM inspections WHERE id = ?').get(id); const res = JSON.parse(i.results_json);
  assert.equal(i.user_id, userId(t.db, 'crew')); assert.equal(i.inspection_date, pacificToday()); assert.equal(i.mileage, 1010);
  assert.match(i.ack_statement, /^Completed by management\..*did not submit it or sign the driver statement.*DEMO phone died$/); assert.doesNotMatch(i.ack_statement, /I completed this inspection personally/);
  assert.equal(res[0].mgmt, undefined, 'the driver answered this one');
  assert.deepEqual([res[1].result, res[1].mgmt, res[1].was, res[1].was_note], ['Pass', true, 'Defect Identified', 'DEMO dim']);
  assert.equal(res[2].result, 'Not Checked'); assert.equal(res[3].mgmt, true); assert.equal(res[3].was, undefined);
  const view = (await crew.get(`/inspections/${id}`)).text;
  assert.match(view, /Completed by management/); assert.match(view, /driver had marked Defect: DEMO dim/); assert.match(view, /Some items not checked/); assert.doesNotMatch(view, /<dt>Driver statement/);
  assert.equal((await admin.get(`/inspections/${id}/pdf`)).status, 200);
  assert.equal(t.db.prepare('SELECT mileage FROM vehicles WHERE id = ?').get(vid).mileage, 1010);
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title LIKE 'Management completed your unfinished pre-trip%'").get(i.user_id));
  assert.equal((await admin.post(`/inspections/unfinished/${d.id}/close`, { reason: 'x' })).status, 400, 'only once');
  assert.match(await missing(), /some items were not checked/, 'does not count as done with items unchecked');
  // Filling in the unchecked item with a normal edit completes the day
  const f = Object.fromEntries(res.map((x, k) => [`r_${k}`, x.result])); f.r_2 = 'Pass';
  await admin.post(`/inspections/${id}/edit`, { ...f, mileage: 1010, reason: 'DEMO checked it' });
  assert.doesNotMatch(await missing(), /some items were not checked/);
});

test('an old one is dated the day it was started, and a critical defect takes the truck out of service', async () => {
  const d = await start({ mileage: '900' });
  t.db.prepare('UPDATE pretrip_drafts SET started_at = ? WHERE id = ?').run('2026-11-10T18:00:00.000Z', d.id);
  const k = items.findIndex((x) => x.critical);
  const r = await admin.post(`/inspections/unfinished/${d.id}/complete`, { ...all('Pass'), [`r_${k}`]: 'Defect Identified', [`d_${k}`]: 'DEMO worn', mileage: '900', reason: 'DEMO by phone' });
  const i = t.db.prepare('SELECT * FROM inspections WHERE id = ?').get(Number(r.location.match(/(\d+)$/)[1]));
  assert.equal(i.inspection_date, '2026-11-10'); assert.equal(i.critical, 1);
  const v = t.db.prepare('SELECT status, mileage FROM vehicles WHERE id = ?').get(vid);
  assert.deepEqual([v.status, v.mileage], ['out_of_service', 1010], 'the older mileage does not lower the truck');
  assert.ok(t.db.prepare('SELECT maintenance_request_id m FROM inspection_defects WHERE inspection_id = ?').get(i.id).m);
});
