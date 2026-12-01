'use strict';
// Employees enter their own phone, preferred name and emergency contact, starting at first sign-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, Client } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('a new employee is asked for their details right after activating, and every change is recorded', async () => {
  const admin = await as(t.base, 'admin');
  const crewRole = t.db.prepare("SELECT id FROM roles WHERE key = 'crew'").get().id;
  const made = await admin.post('/admin/employees', { legal_name: 'Pat New Hire', email: 'pat.newhire@example.test', role_id: crewRole });
  assert.equal(made.status, 200);
  const link = made.text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];
  const pat = new Client(t.base);
  await pat.get(`/invite/${link}`);
  const accept = await pat.post(`/invite/${link}`, { password: 'brand-new-pass-1', confirm: 'brand-new-pass-1' });
  assert.equal(accept.status, 302);
  assert.equal(accept.location, '/profile/details?welcome=1', 'goes straight to the details step');
  const page = await pat.get('/profile/details?welcome=1');
  assert.match(page.text, /Welcome, Pat/); assert.match(page.text, /Do this later/);

  // Skipping keeps a reminder on the home page.
  assert.match((await pat.get('/')).text, /Add your phone number and emergency contact/);
  // Required fields.
  assert.equal((await pat.post('/profile/details', { phone: '12', emergency_name: 'Sam', emergency_phone: '360-555-0199' })).status, 400);
  assert.equal((await pat.post('/profile/details', { phone: '360-555-0123', emergency_name: '', emergency_phone: '360-555-0199' })).status, 400);
  const ok = await pat.post('/profile/details', { welcome: '1', preferred_name: 'Pat', phone: '360-555-0123', emergency_name: 'Sam New Hire', emergency_relation: 'Spouse', emergency_phone: '360-555-0199' });
  assert.equal(ok.status, 302); assert.equal(ok.location, '/');
  const u = t.db.prepare("SELECT * FROM users WHERE email = 'pat.newhire@example.test'").get();
  assert.equal(u.phone, '360-555-0123'); assert.equal(u.emergency_name, 'Sam New Hire'); assert.equal(u.emergency_relation, 'Spouse'); assert.ok(u.details_confirmed_at);
  const a = t.db.prepare("SELECT * FROM audit_log WHERE action = 'employee.self_updated_details' AND entity_id = ?").get(String(u.id));
  assert.ok(a, 'recorded in the audit log'); assert.match(a.after_json || JSON.stringify(a), /360-555-0123/);
  assert.doesNotMatch((await pat.get('/')).text, /Add your phone number and emergency contact/);

  // Later changes from My Profile; legal name and email still need a correction request.
  const prof = await pat.get('/profile');
  assert.match(prof.text, /\/profile\/details/);
  const sel = prof.text.match(/<select name="field"[\s\S]*?<\/select>/)[0];
  assert.doesNotMatch(sel, /value="phone"|value="emergency_name"/); assert.match(sel, /value="legal_name"/);
  await pat.post('/profile/details', { phone: '360-555-0124', emergency_name: 'Sam New Hire', emergency_phone: '360-555-0199' });
  assert.equal(t.db.prepare('SELECT phone, legal_name, email FROM users WHERE id = ?').get(u.id).phone, '360-555-0124');
  assert.equal(t.db.prepare('SELECT legal_name FROM users WHERE id = ?').get(u.id).legal_name, 'Pat New Hire', 'cannot change legal name directly');
});

test('people whose details were already on file are not asked again', async () => {
  const lead = await as(t.base, 'lead');
  const u = t.db.prepare("SELECT * FROM users WHERE email = 'lead@demo.crewcentral.test'").get();
  const home = (await lead.get('/')).text;
  if (u.phone && u.emergency_name && u.emergency_phone) assert.doesNotMatch(home, /Add your phone number and emergency contact/);
  else assert.match(home, /Add your phone number and emergency contact/);
});
