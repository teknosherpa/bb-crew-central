'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

async function upload(c, fields) {
  const fd = new FormData(); fd.append('_csrf', c.csrf);
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  fd.append('files', new Blob(['%PDF-1.4 demo'], { type: 'application/pdf' }), 'inspection.pdf');
  return c.req('POST', '/admin/documents', { body: fd });
}

test('annual vehicle inspection documents update the truck\'s annual inspection date', async () => {
  const admin = await as(t.base, 'admin');
  await admin.post('/admin/fleet', { unit_number: 'A1', name: 'DEMO Truck', kind: 'Box truck', annual_inspection_exp: '2027-01-15' });
  const vid = t.db.prepare("SELECT id FROM vehicles WHERE unit_number = 'A1'").get().id;
  assert.match((await admin.get(`/admin/fleet/${vid}`)).text, /Upload annual inspection/);
  const form = (await admin.get(`/admin/documents/new?vehicle=${vid}&category=Annual%20Vehicle%20Inspection`)).text;
  assert.match(form, /<option value="Annual Vehicle Inspection" selected/);
  assert.match(form, /updates that truck/);
  // Needs a truck and an expiration date
  assert.equal((await upload(admin, { title: 'DEMO Annual', category: 'Annual Vehicle Inspection', audience_type: 'none' })).status, 400);
  let r = await upload(admin, { title: 'DEMO Annual 2026', category: 'Annual Vehicle Inspection', vehicle_id: vid, expiration_date: '2027-12-31', audience_type: 'none' });
  assert.equal(r.status, 302);
  assert.equal(t.db.prepare('SELECT annual_inspection_exp e FROM vehicles WHERE id = ?').get(vid).e, '2027-12-31');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'vehicle.annual_inspection_from_document'").get());
  // An older report never moves the date backward
  r = await upload(admin, { title: 'DEMO Annual 2025', category: 'Annual Vehicle Inspection', vehicle_id: vid, expiration_date: '2026-12-31', audience_type: 'none' });
  assert.equal(r.status, 302);
  assert.equal(t.db.prepare('SELECT annual_inspection_exp e FROM vehicles WHERE id = ?').get(vid).e, '2027-12-31');
  // A new version with a later date moves it forward
  const doc = t.db.prepare("SELECT id FROM documents WHERE title = 'DEMO Annual 2026'").get();
  const fd = new FormData(); fd.append('_csrf', admin.csrf); fd.append('change_note', 'Renewed'); fd.append('expiration_date', '2028-12-31');
  fd.append('files', new Blob(['%PDF-1.4 v2'], { type: 'application/pdf' }), 'inspection2.pdf');
  assert.equal((await admin.req('POST', `/admin/documents/${doc.id}/version`, { body: fd })).status, 302);
  assert.equal(t.db.prepare('SELECT annual_inspection_exp e FROM vehicles WHERE id = ?').get(vid).e, '2028-12-31');
  assert.ok(require('../src/routes/documents').REGULATORY.has('Annual Vehicle Inspection'));
});
