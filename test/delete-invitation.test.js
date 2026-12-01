'use strict';
// Owners can delete invitations that were never accepted. Anyone who has signed in is kept (deactivate instead).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, Client, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });
const crewRole = () => t.db.prepare("SELECT id FROM roles WHERE key = 'crew'").get().id;

test('an Owner can delete a never-accepted invitation; the link stops working and it is recorded', async () => {
  const owner = await as(t.base, 'owner'); const admin = await as(t.base, 'admin');
  const made = await admin.post('/admin/employees', { legal_name: 'Wrong Person', email: 'wrong.person@example.test', role_id: crewRole() });
  const link = made.text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];
  const id = t.db.prepare("SELECT id FROM users WHERE email = 'wrong.person@example.test'").get().id;
  assert.doesNotMatch((await admin.get(`/admin/employees/${id}`)).text, /Delete invitation/, 'administrators do not see it');
  assert.equal((await admin.post(`/admin/employees/${id}/delete-invitation`, {})).status, 403);
  assert.match((await owner.get(`/admin/employees/${id}`)).text, /Delete invitation/);
  const r = await owner.post(`/admin/employees/${id}/delete-invitation`, {});
  assert.equal(r.status, 302);
  assert.equal(t.db.prepare('SELECT 1 FROM users WHERE id = ?').get(id), undefined);
  assert.match((await new Client(t.base).get(`/invite/${link}`)).text, /expired|already used/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'employee.invitation_deleted' AND entity_id = ?").get(String(id)));
  assert.equal(t.app.locals.audit.verifyChain().ok, true);
});

test('people who have signed in, or invitations with linked records, cannot be deleted', async () => {
  const owner = await as(t.base, 'owner'); const admin = await as(t.base, 'admin');
  const crewId = userId(t.db, 'crew');
  assert.equal((await owner.post(`/admin/employees/${crewId}/delete-invitation`, {})).status, 400);
  assert.throws(() => t.db.prepare('DELETE FROM users WHERE id = ?').run(crewId), /cannot be deleted/);
  assert.throws(() => t.db.prepare('DELETE FROM employee_status_history WHERE user_id = ?').run(crewId), /immutable/);
  // Accepted invitation: kept.
  const made = await admin.post('/admin/employees', { legal_name: 'Joined Person', email: 'joined@example.test', role_id: crewRole() });
  const link = made.text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];
  await new Client(t.base).post(`/invite/${link}`, { password: 'brand-new-pass-1', confirm: 'brand-new-pass-1' });
  const joined = t.db.prepare("SELECT id FROM users WHERE email = 'joined@example.test'").get().id;
  assert.doesNotMatch((await owner.get(`/admin/employees/${joined}`)).text, /Delete invitation/);
  assert.equal((await owner.post(`/admin/employees/${joined}/delete-invitation`, {})).status, 400);
  // Invitation already assigned to a job: refused, nothing removed.
  const m2 = await admin.post('/admin/employees', { legal_name: 'Assigned Invitee', email: 'assigned@example.test', role_id: crewRole() });
  assert.equal(m2.status, 200);
  const inv = t.db.prepare("SELECT id FROM users WHERE email = 'assigned@example.test'").get().id;
  const job = t.db.prepare('SELECT id FROM jobs LIMIT 1').get();
  if (job) {
    t.db.prepare("INSERT INTO job_crew (job_id, user_id, role, assigned_at) VALUES (?, ?, 'crew', datetime('now'))").run(job.id, inv);
    const res = await owner.post(`/admin/employees/${inv}/delete-invitation`, {});
    assert.equal(res.status, 400); assert.match(res.text, /records linked/);
    assert.ok(t.db.prepare('SELECT 1 FROM users WHERE id = ?').get(inv));
    assert.ok(t.db.prepare('SELECT 1 FROM employee_status_history WHERE user_id = ?').get(inv), 'rolled back');
  }
});
