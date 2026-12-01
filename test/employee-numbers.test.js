'use strict';
// Owners can change employee numbers and hide them on screens.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('an Owner can change an employee number; duplicates are refused and the change is recorded', async () => {
  const owner = await as(t.base, 'owner'); const admin = await as(t.base, 'admin');
  const crewId = userId(t.db, 'crew'); const leadNo = t.db.prepare('SELECT employee_number FROM users WHERE id = ?').get(userId(t.db, 'lead')).employee_number;
  assert.doesNotMatch((await admin.get(`/admin/employees/${crewId}`)).text, /Save number/);
  assert.equal((await admin.post(`/admin/employees/${crewId}/number`, { employee_number: '1001' })).status, 403);
  assert.equal((await owner.post(`/admin/employees/${crewId}/number`, { employee_number: leadNo.toLowerCase() })).status, 400, 'no duplicates');
  assert.equal((await owner.post(`/admin/employees/${crewId}/number`, { employee_number: 'bad number!' })).status, 400);
  assert.equal((await owner.post(`/admin/employees/${crewId}/number`, { employee_number: '1001', reason: 'Match payroll' })).status, 302);
  assert.equal(t.db.prepare('SELECT employee_number FROM users WHERE id = ?').get(crewId).employee_number, '1001');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'employee.number_changed' AND entity_id = ?").get(String(crewId)));
  // New employees still get a fresh number.
  const crewRole = t.db.prepare("SELECT id FROM roles WHERE key = 'crew'").get().id;
  assert.equal((await admin.post('/admin/employees', { legal_name: 'Next Person', email: 'next.person@example.test', role_id: crewRole })).status, 200);
  assert.match(t.db.prepare("SELECT employee_number FROM users WHERE email = 'next.person@example.test'").get().employee_number, /^EMP-\d+$/);
});

test('employee numbers can be hidden on screens and shown again', async () => {
  const owner = await as(t.base, 'owner'); const crew = await as(t.base, 'crew');
  const no = t.db.prepare('SELECT employee_number FROM users WHERE id = ?').get(userId(t.db, 'lead')).employee_number;
  assert.ok((await owner.get('/admin/employees')).text.includes(no));
  await owner.post('/admin/settings/employee-numbers', {});
  assert.equal(t.db.prepare("SELECT value FROM settings WHERE key = 'show_employee_numbers'").get().value, '0');
  assert.ok(!(await owner.get('/admin/employees')).text.includes(no), 'hidden in the employee list');
  assert.ok(!(await owner.get(`/admin/employees/${userId(t.db, 'lead')}`)).text.includes(`· ${no}`));
  assert.doesNotMatch((await crew.get('/profile')).text, /Employee ID/);
  assert.equal((await crew.post('/admin/settings/employee-numbers', { show_employee_numbers: '1' })).status, 403);
  await owner.post('/admin/settings/employee-numbers', { show_employee_numbers: '1' });
  assert.ok((await owner.get('/admin/employees')).text.includes(no));
});
