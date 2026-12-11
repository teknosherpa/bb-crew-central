'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('fleet: managers, leads and authorized drivers can open vehicle documents read-only', async () => {
  const admin = await as(t.base, 'admin'); const lead = await as(t.base, 'lead'); const crew = await as(t.base, 'crew');
  await admin.get('/admin/fleet/new');
  await admin.post('/admin/fleet', { unit_number: 'D1', name: 'DEMO Truck', kind: 'Box truck' });
  const vid = t.db.prepare("SELECT id FROM vehicles WHERE unit_number = 'D1'").get().id;
  await admin.get('/admin/documents/new');
  const fd = new FormData(); fd.append('_csrf', admin.csrf);
  for (const [k, v] of Object.entries({ title: 'DEMO Insurance Card', category: 'Insurance Documentation', vehicle_id: vid, audience_type: 'none', expiration_date: '2030-01-01' })) fd.append(k, String(v));
  fd.append('files', new Blob(['%PDF-1.4 demo'], { type: 'application/pdf' }), 'insurance.pdf');
  const r = await admin.req('POST', '/admin/documents', { body: fd });
  assert.equal(r.status, 302, (r.text.match(/<main[\s\S]{0,600}/) || [""])[0]);
  const doc = t.db.prepare("SELECT d.id, v.file_id FROM documents d JOIN document_versions v ON v.document_id = d.id WHERE d.title = 'DEMO Insurance Card'").get();
  assert.ok(doc && doc.file_id, 'document saved with a file');
  // Lead (manager role) sees and opens it, but can't manage it
  const lp = await lead.get(`/fleet/${vid}`);
  assert.match(lp.text, /Vehicle Documents/); assert.match(lp.text, /DEMO Insurance Card/);
  assert.equal((await lead.get(`/files/${doc.file_id}`)).status, 200);
  assert.ok([403, 404].includes((await lead.get(`/admin/documents/${doc.id}`)).status));
  // Crew member who isn't a driver: no access
  assert.doesNotMatch((await crew.get(`/fleet/${vid}`)).text, /DEMO Insurance Card/);
  assert.ok([403, 404].includes((await crew.get(`/files/${doc.file_id}`)).status));
  // Authorized driver: access
  const now = new Date().toISOString();
  t.db.prepare("INSERT OR REPLACE INTO driver_profiles (user_id, status, updated_at, created_at) VALUES (?, 'authorized', ?, ?)").run(userId(t.db, 'crew'), now, now);
  assert.match((await crew.get(`/fleet/${vid}`)).text, /DEMO Insurance Card/);
  assert.equal((await crew.get(`/files/${doc.file_id}`)).status, 200);
});
