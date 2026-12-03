'use strict';
// Company job calendar: a private calendar link with every job, for Owners and Administrators only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, Client, userId } = require('./helpers');
const { pacificToday } = require('../src/util');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });
const plus = (n) => new Date(Date.parse(`${pacificToday()}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const ALL = ['least_access', 'data_reviewed', 'vendor_terms', 'credentials', 'tested', 'shutoff'];
const linkFrom = (text) => text.match(/class="receipt-code">([^<]+)</)[1].replace(/^https?:\/\/[^/]+/, '');

test('company job calendar: every job and its crew, Owners and Administrators only, customer details only if chosen', async () => {
  const owner = await as(t.base, 'owner'); const admin = await as(t.base, 'admin');
  const lead = await as(t.base, 'lead'); const crew = await as(t.base, 'crew');
  assert.equal((await admin.get('/calendar/company')).text.includes('not turned on yet'), true);
  await owner.post('/admin/integrations/google_calendar/authorize', { note: 'Calendars', scope: 'Jobs', confirm: '1' });
  await owner.post('/admin/integrations/google_calendar/security', { checks: ALL });
  await owner.post('/admin/integrations/google_calendar/activate', {});

  const loc = t.db.prepare('SELECT id FROM locations LIMIT 1').get().id;
  const mk = async (extra) => { const r = await admin.post('/admin/jobs', { job_date: plus(2), report_time: '08:00', est_hours: '4', job_type: 'Residential Moving', location_id: loc, ...extra }); return Number(r.location.match(/(\d+)/)[1]); };
  const j1 = await mk({ customer_name: 'TEST Customer Hidden', addresses: '9 Secret Way' });
  const j2 = await mk({ job_type: 'Junk Removal' });
  await admin.post(`/admin/jobs/${j1}/crew`, { lead: userId(t.db, 'lead'), crew: [userId(t.db, 'crew')] });

  assert.equal((await crew.get('/calendar/company')).status, 403);
  assert.equal((await lead.get('/calendar/company')).status, 403, 'managers do not get it by default');
  assert.equal((await crew.post('/calendar/company/link', {})).status, 403);
  assert.doesNotMatch((await crew.get('/calendar')).text, /Company Job Calendar/);
  assert.match((await admin.get('/calendar')).text, /Company Job Calendar/);
  assert.match((await admin.get('/admin/schedule')).text, /\/calendar\/company/);

  const made = await admin.post('/calendar/company/link', {});
  assert.equal(made.status, 200);
  const path = linkFrom(made.text);
  const anon = new Client(t.base);
  const feed = await anon.get(path);
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get('content-type'), /text\/calendar/);
  const n1 = t.db.prepare('SELECT number FROM jobs WHERE id = ?').get(j1).number; const n2 = t.db.prepare('SELECT number FROM jobs WHERE id = ?').get(j2).number;
  assert.match(feed.text, new RegExp(n1)); assert.match(feed.text, new RegExp(n2), 'jobs nobody from this user is on are included');
  assert.match(feed.text.replace(/\r\n /g, ''), /Crew Lead|\(Crew lead\)/);
  assert.match(feed.text, /no crew yet/);
  assert.doesNotMatch(feed.text, /Customer Hidden|Secret Way/, 'customer details are off by default');

  const withCust = await owner.post('/calendar/company/link', { include_customer: '1' });
  const p2 = linkFrom(withCust.text);
  assert.match((await anon.get(p2)).text.replace(/\r\n /g, ''), /TEST Customer Hidden/);
  assert.ok(!t.db.prepare('SELECT 1 FROM company_calendar_feeds WHERE token_hash = ?').get(p2.split('/').pop().replace('.ics', '')), 'only a hash is stored');

  // Removing the permission stops the link at once.
  const adminRole = t.db.prepare("SELECT id FROM roles WHERE key = 'admin'").get().id;
  t.db.prepare("DELETE FROM role_permissions WHERE role_id = ? AND permission = 'calendar.company'").run(adminRole);
  assert.equal((await anon.get(path)).status, 404);
  t.db.prepare("INSERT INTO role_permissions (role_id, permission) VALUES (?, 'calendar.company')").run(adminRole);
  assert.equal((await anon.get(path)).status, 200);
  // Pausing the calendar connection stops it too; withdrawing authorization deletes the links.
  await owner.post('/admin/integrations/google_calendar/pause', { reason: 'Test' });
  assert.equal((await anon.get(p2)).status, 404);
  await owner.post('/admin/integrations/google_calendar/revoke', { reason: 'Test', confirm: '1' });
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM company_calendar_feeds').get().c, 0);
});
