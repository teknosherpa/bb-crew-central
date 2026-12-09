'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('fleet: Owners and Admins add, edit and remove notes on a vehicle; others cannot see them', async () => {
  const admin = await as(t.base, 'admin'); const owner = await as(t.base, 'owner'); const lead = await as(t.base, 'lead');
  await admin.get('/admin/fleet/new');
  const r = await admin.post('/admin/fleet', { unit_number: 'N1', name: 'DEMO Box Truck', kind: 'Box truck' });
  assert.equal(r.status, 302);
  const vid = t.db.prepare("SELECT id FROM vehicles WHERE unit_number = 'N1'").get().id;
  let page = await admin.get(`/admin/fleet/${vid}`);
  assert.match(page.text, /Add a note/);
  assert.equal((await admin.post(`/admin/fleet/${vid}/notes`, { body: '' })).status, 400);
  assert.equal((await admin.post(`/admin/fleet/${vid}/notes`, { body: 'DEMO **Passenger door** sticks in the cold' })).status, 302);
  page = await owner.get(`/admin/fleet/${vid}`);
  assert.match(page.text, /<b>Passenger door<\/b> sticks in the cold/);
  const nid = t.db.prepare('SELECT id FROM vehicle_notes WHERE vehicle_id = ?').get(vid).id;
  // A lead can view the fleet page but not the notes
  const lp = await lead.get(`/admin/fleet/${vid}`);
  if (lp.status === 200) assert.doesNotMatch(lp.text, /Passenger door/);
  assert.ok([403, 404].includes((await lead.post(`/admin/fleet/${vid}/notes`, { body: 'x' })).status));
  assert.ok([403, 404].includes((await lead.post(`/admin/fleet/${vid}/notes/${nid}/remove`, {})).status));
  // Edit and remove
  assert.equal((await owner.post(`/admin/fleet/${vid}/notes/${nid}`, { body: 'DEMO Door fixed' })).status, 302);
  page = await admin.get(`/admin/fleet/${vid}`);
  assert.match(page.text, /DEMO Door fixed/); assert.match(page.text, /edited/);
  assert.equal((await admin.post(`/admin/fleet/${vid}/notes/${nid}/remove`, {})).status, 302);
  assert.doesNotMatch((await admin.get(`/admin/fleet/${vid}`)).text, /DEMO Door fixed/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'vehicle.note_removed'").get());
});
