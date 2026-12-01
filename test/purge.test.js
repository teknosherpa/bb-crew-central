'use strict';
// Permanent employee delete (testing phase): Owner only, typed confirmation, can be switched off.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId, EMAILS } = require('./helpers');
const { pacificToday } = require('../src/util');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('an Owner can permanently delete an employee; company records keep a "Deleted employee" placeholder', async () => {
  const owner = await as(t.base, 'owner'); const admin = await as(t.base, 'admin');
  const crewId = userId(t.db, 'crew');
  // Give the employee some history: a job assignment and a time-off request.
  const loc = t.db.prepare('SELECT id FROM locations LIMIT 1').get().id;
  const j = await admin.post('/admin/jobs', { job_date: pacificToday(), report_time: '08:00', est_hours: '3', job_type: 'Junk Removal', location_id: loc });
  const jobId = Number(j.location.match(/(\d+)/)[1]);
  await admin.post(`/admin/jobs/${jobId}/crew`, { crew: [crewId] });
  const crew = await as(t.base, 'crew');
  await crew.post('/profile/details', { phone: '360-555-0100', emergency_name: 'Someone', emergency_phone: '360-555-0101' });

  assert.doesNotMatch((await admin.get(`/admin/employees/${crewId}`)).text, /Permanently delete this employee/);
  assert.equal((await admin.post(`/admin/employees/${crewId}/purge`, { confirm_name: 'x', reason: 'x' })).status, 403);
  assert.match((await owner.get(`/admin/employees/${crewId}`)).text, /Permanently delete this employee/);
  const name = t.db.prepare('SELECT legal_name FROM users WHERE id = ?').get(crewId).legal_name;
  assert.equal((await owner.post(`/admin/employees/${crewId}/purge`, { confirm_name: 'wrong name', reason: 'Test account' })).status, 400);
  assert.equal((await owner.post(`/admin/employees/${crewId}/purge`, { confirm_name: name, reason: '' })).status, 400);
  assert.ok(t.db.prepare('SELECT 1 FROM users WHERE id = ?').get(crewId), 'nothing deleted yet');

  const r = await owner.post(`/admin/employees/${crewId}/purge`, { confirm_name: name.toUpperCase(), reason: 'Test account' });
  assert.equal(r.status, 302);
  assert.equal(t.db.prepare('SELECT 1 FROM users WHERE id = ?').get(crewId), undefined);
  assert.equal(t.db.prepare('SELECT 1 FROM users WHERE email = ?').get(EMAILS.crew), undefined);
  const ph = t.db.prepare("SELECT id FROM users WHERE email = 'deleted-employee@invalid'").get().id;
  assert.ok(t.db.prepare('SELECT 1 FROM job_crew WHERE job_id = ? AND user_id = ?').get(jobId, ph), 'job history shows the placeholder');
  assert.deepEqual(t.db.pragma('foreign_key_check'), [], 'no broken references');
  assert.equal(t.app.locals.audit.verifyChain().ok, true, 'audit log still intact');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'employee.permanently_deleted' AND entity_id = ?").get(String(crewId)));
  // Protections are back in place afterwards.
  assert.throws(() => t.db.prepare('DELETE FROM job_crew').run(), /cannot be deleted/);
  assert.throws(() => t.db.prepare('DELETE FROM audit_log').run(), /append-only/);
  assert.throws(() => t.db.prepare('DELETE FROM users WHERE id = ?').run(userId(t.db, 'lead')), /cannot be deleted/);
  assert.doesNotMatch((await owner.get('/admin/employees?all=1')).text, /Deleted employee/, 'placeholder is not listed');
  assert.equal((await owner.get(`/jobs/${jobId}`)).status, 200);
});

test('cannot delete yourself; the switch turns it off and Launch readiness flags it while on', async () => {
  const owner = await as(t.base, 'owner');
  const ownerId = userId(t.db, 'owner');
  assert.match((await owner.get('/admin/launch')).text, /Permanent employee delete turned off/);
  assert.equal((await owner.post(`/admin/employees/${ownerId}/purge`, { confirm_name: 'x', reason: 'x' })).status, 403);
  await owner.post('/admin/settings/employee-delete', {});
  const leadId = userId(t.db, 'lead');
  assert.doesNotMatch((await owner.get(`/admin/employees/${leadId}`)).text, /Permanently delete this employee/);
  const name = t.db.prepare('SELECT legal_name FROM users WHERE id = ?').get(leadId).legal_name;
  assert.equal((await owner.post(`/admin/employees/${leadId}/purge`, { confirm_name: name, reason: 'x' })).status, 403);
  assert.ok(t.db.prepare('SELECT 1 FROM users WHERE id = ?').get(leadId));
});
