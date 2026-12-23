'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });
const tokenOf = (text) => text.match(/name="client_token" value="([^"]+)"/)[1];

test('time off: choose all day or part of the day with times', async () => {
  const crew = await as(t.base, 'crew');
  const form = (await crew.get('/time-off/new')).text;
  assert.match(form, /type="radio" name="partial" value="0" required> All day/);
  assert.match(form, /type="radio" name="partial" value="1" required> Part of the day/);
  assert.match(form, /data-show-field="partial" data-show-value="1"/);
  const row = (id) => t.db.prepare('SELECT * FROM timeoff_requests WHERE id = ?').get(id);
  const idOf = (r) => Number(r.location.match(/time-off\/(\d+)/)[1]);
  // All day
  let r = await crew.post('/time-off', { client_token: tokenOf(form), category: 'Vacation', start_date: '2027-02-01', end_date: '2027-02-01', partial: '0', start_time: '09:00', end_time: '12:00' });
  let q = row(idOf(r)); assert.equal(q.partial, 0); assert.equal(q.start_time, null);
  assert.match((await crew.get(`/time-off/${q.id}`)).text, /all day/);
  // Part of the day: 9 AM to 12 PM, hours worked out
  r = await crew.post('/time-off', { client_token: tokenOf((await crew.get('/time-off/new')).text), category: 'Vacation', start_date: '2027-02-03', end_date: '2027-02-03', partial: '1', start_time: '09:00', end_time: '12:00' });
  q = row(idOf(r)); assert.equal(q.partial, 1); assert.equal(q.start_time, '09:00'); assert.equal(q.end_time, '12:00'); assert.equal(q.hours, 3);
  assert.match((await crew.get(`/time-off/${q.id}`)).text, /9:00 AM–12:00 PM/);
  // Part of the day needs valid times
  r = await crew.post('/time-off', { client_token: tokenOf((await crew.get('/time-off/new')).text), category: 'Vacation', start_date: '2027-02-04', end_date: '2027-02-04', partial: '1', start_time: '13:00', end_time: '12:00' });
  assert.equal(r.status, 400);
});

test('time off: use leave hours on a paycheck without taking days off', async () => {
  const crew = await as(t.base, 'crew'); const admin = await as(t.base, 'admin');
  const form = (await crew.get('/time-off/new')).text;
  assert.match(form, /name="request_type" value="hours"/); assert.match(form, /Use hours on my paycheck/);
  const tok = tokenOf(form);
  assert.equal((await crew.post('/time-off', { client_token: tok, request_type: 'hours', category: 'Sick leave', hours: '0', pay_date: '2026-12-26' })).status, 400);
  const r = await crew.post('/time-off', { client_token: tokenOf((await crew.get('/time-off/new')).text), request_type: 'hours', category: 'Sick leave', hours: '12', pay_date: '2026-12-26', comment: 'TEST light week' });
  assert.equal(r.status, 302);
  const q = t.db.prepare("SELECT * FROM timeoff_requests WHERE request_type = 'hours'").get();
  assert.equal(q.category, 'Sick leave'); assert.equal(q.hours, 12); assert.equal(q.partial, 0); assert.equal(q.protected, 0);
  const page = (await crew.get(`/time-off/${q.id}`)).text;
  assert.match(page, /12 hours on the paycheck/); assert.match(page, /no time off/);
  // Not on the who's-off calendar, even once approved
  const rev = (await admin.get(`/time-off/${q.id}`)).text;
  assert.match(rev, /doesn&#39;t affect the schedule|doesn't affect the schedule/);
  await admin.post(`/time-off/${q.id}/decide`, { action: 'approve', note: '' });
  assert.equal(t.db.prepare('SELECT status FROM timeoff_requests WHERE id = ?').get(q.id).status, 'Approved');
  const cal = (await admin.get('/admin/time-off?month=2026-12')).text;
  assert.doesNotMatch(cal, new RegExp(`href="/time-off/${q.id}"`));
  // Unpaid time can't be used as paycheck hours
  assert.equal((await crew.post('/time-off', { client_token: tokenOf((await crew.get('/time-off/new')).text), request_type: 'hours', category: 'Unpaid time off', hours: '4', pay_date: '2026-12-26' })).status, 400);
});
