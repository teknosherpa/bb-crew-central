'use strict';
// Phase 8: integrations center, calendar feed, SmartMoving import history and document references, payroll and
// accounting exports and the integration reports.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, Client, userId } = require('./helpers');
const { pacificToday } = require('../src/util');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });
const plus = (n) => new Date(Date.parse(`${pacificToday()}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const intRow = (k) => t.db.prepare('SELECT * FROM integrations WHERE key = ?').get(k);
const ALL_CHECKS = ['least_access', 'data_reviewed', 'vendor_terms', 'credentials', 'tested', 'shutoff'];

test('every connection starts off; only an Owner can authorize; nothing turns on without the security review', async () => {
  for (const k of require('../src/integrations').KEYS) assert.equal(intRow(k).status, 'not_connected', k);
  const admin = await as(t.base, 'admin');
  assert.equal((await admin.get('/admin/integrations')).status, 200, 'administrators can view');
  assert.equal((await admin.post('/admin/integrations/google_calendar/authorize', { note: 'x', scope: 'y', confirm: '1' })).status, 403);
  const crew = await as(t.base, 'crew');
  assert.equal((await crew.get('/admin/integrations')).status, 403);

  const owner = await as(t.base, 'owner');
  const page = await owner.get('/admin/integrations/smartmoving');
  assert.match(page.text, /Live connection available/);
  assert.match((await owner.get('/admin/integrations/payroll')).text, /Manual for now/);
  assert.match(page.text, /SMARTMOVING_API_KEY/);
  assert.equal((await owner.post('/admin/integrations/google_calendar/activate', {})).status, 400, 'cannot turn on before authorization');
  assert.equal((await owner.post('/admin/integrations/google_calendar/authorize', { note: 'Crew asked for calendar sync', scope: 'Job date, time, type' })).status, 400, 'authorization box required');
  assert.equal((await owner.post('/admin/integrations/google_calendar/authorize', { note: 'Crew asked for calendar sync', scope: 'Job date, time, type', confirm: '1' })).status, 302);
  assert.equal(intRow('google_calendar').status, 'authorized');
  await owner.post('/admin/integrations/google_calendar/security', { checks: ALL_CHECKS.slice(0, 3) });
  assert.equal((await owner.post('/admin/integrations/google_calendar/activate', {})).status, 400, 'incomplete security review blocks turning on');
  await owner.post('/admin/integrations/google_calendar/security', { checks: ALL_CHECKS });
  assert.equal((await owner.post('/admin/integrations/google_calendar/activate', {})).status, 302);
  assert.equal(intRow('google_calendar').status, 'active');

  // SmartMoving cannot be turned on until its API key is set in the container (not set in tests).
  await owner.post('/admin/integrations/smartmoving/authorize', { note: 'Evaluate API', scope: 'Jobs', confirm: '1' });
  await owner.post('/admin/integrations/smartmoving/security', { checks: ALL_CHECKS });
  assert.equal((await owner.post('/admin/integrations/smartmoving/activate', {})).status, 400);
  assert.notEqual(intRow('smartmoving').status, 'active');

  const kinds = t.db.prepare("SELECT kind FROM integration_events WHERE integration_key = 'google_calendar' ORDER BY id").all().map((e) => e.kind);
  assert.deepEqual(kinds, ['authorized', 'security_review', 'security_review', 'activated']);
  assert.throws(() => t.db.prepare('DELETE FROM integration_events').run(), /preserved/);
  assert.throws(() => t.db.prepare("UPDATE integration_events SET message = 'x'").run(), /preserved/);
});

test('calendar feed: private link, minimal information, stops when paused or revoked', async () => {
  const owner = await as(t.base, 'owner');
  const crew = await as(t.base, 'crew');
  const crewId = userId(t.db, 'crew');
  const admin = await as(t.base, 'admin');
  // A job with customer details, and an approved time-off request.
  const loc = t.db.prepare('SELECT id FROM locations LIMIT 1').get().id;
  const j = await admin.post('/admin/jobs', { job_date: plus(3), report_time: '07:30', est_hours: '6', job_type: 'Residential Moving', location_id: loc, report_location: 'Oak Harbor yard', customer_name: 'TEST Customer Secretname', addresses: '123 Private Lane', instructions: 'Gate code 4321' });
  assert.equal(j.status, 302);
  const jobId = Number(j.location.match(/(\d+)/)[1]);
  await admin.post(`/admin/jobs/${jobId}/crew`, { lead: crewId });
  assert.ok(t.db.prepare('SELECT 1 FROM job_crew WHERE job_id = ? AND user_id = ? AND removed_at IS NULL').get(jobId, crewId), 'crew assigned');

  assert.match((await crew.get('/schedule')).text, /Add my schedule to Google Calendar/);
  const made = await crew.post('/calendar/link', { include_timeoff: '1' });
  assert.equal(made.status, 200);
  const url = made.text.match(/class="receipt-code">([^<]+)</)[1];
  assert.match(url, /\/calendar\/feed\/[A-Za-z0-9_-]+\.ics$/);
  const path = url.replace(/^https?:\/\/[^/]+/, '');
  assert.ok(!t.db.prepare('SELECT 1 FROM calendar_feeds WHERE token_hash = ?').get(path.split('/').pop().replace('.ics', '')), 'only a hash is stored');

  const anon = new Client(t.base);
  const ics = await anon.get(path);
  assert.equal(ics.status, 200);
  assert.match(ics.headers.get('content-type'), /text\/calendar/);
  assert.match(ics.text, /BEGIN:VCALENDAR/);
  assert.match(ics.text, /SUMMARY:Residential Moving \(Crew lead\)/);
  assert.match(ics.text, /LOCATION:Oak Harbor yard/);
  assert.match(ics.text, /DTSTART:\d{8}T\d{6}Z/);
  assert.doesNotMatch(ics.text, /Secretname|Private Lane|4321/, 'customer details never go to calendars');
  assert.equal((await anon.get('/calendar/feed/not-a-real-token-at-all-xyz.ics')).status, 404);
  const n = t.db.prepare("SELECT COUNT(*) c FROM integration_events WHERE kind = 'feed'").get().c;
  await anon.get(path);
  assert.equal(t.db.prepare("SELECT COUNT(*) c FROM integration_events WHERE kind = 'feed'").get().c, n, 'feed reads are logged at most once a day per employee');

  // A new link replaces the old one.
  const again = await crew.post('/calendar/link', { include_timeoff: '1' });
  const path2 = again.text.match(/class="receipt-code">([^<]+)</)[1].replace(/^https?:\/\/[^/]+/, '');
  assert.equal((await anon.get(path)).status, 404);
  assert.equal((await anon.get(path2)).status, 200);

  await owner.post('/admin/integrations/google_calendar/pause', { reason: 'Testing pause' });
  assert.equal((await anon.get(path2)).status, 404, 'paused connection stops feeds');
  assert.equal((await crew.post('/calendar/link', {})).status, 400);
  await owner.post('/admin/integrations/google_calendar/activate', {});
  assert.equal((await anon.get(path2)).status, 200);
  await owner.post('/admin/integrations/google_calendar/revoke', { reason: 'Test complete' });
  assert.equal(intRow('google_calendar').status, 'revoked');
  assert.equal((await anon.get(path2)).status, 404);
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM calendar_feeds').get().c, 0, 'withdrawing authorization deletes every link');
});

test('SmartMoving import history and document references on jobs', async () => {
  const admin = await as(t.base, 'admin');
  const loc = t.db.prepare('SELECT name FROM locations LIMIT 1').get().name;
  const r = await admin.post('/admin/jobs/import', { system: 'smartmoving', rows: `job_ref,job_date,report_time,job_type,location\nSM-90001,${plus(5)},08:00,Local Moving,${loc}\nSM-90002,bad-date,08:00,Local Moving,${loc}` });
  assert.equal(r.status, 302);
  const ev = t.db.prepare("SELECT * FROM integration_events WHERE integration_key = 'smartmoving' AND kind = 'import' ORDER BY id DESC").get();
  assert.equal(ev.records, 1); assert.equal(ev.problems, 1); assert.equal(ev.status, 'partial');
  const job = t.db.prepare("SELECT * FROM jobs WHERE job_ref = 'SM-90001'").get();
  const imp = t.db.prepare("SELECT * FROM imported_records WHERE entity_type = 'job' AND entity_id = ?").get(job.id);
  assert.equal(imp.external_ref, 'SM-90001'); assert.equal(imp.event_id, ev.id);

  // Document references.
  assert.equal((await admin.post(`/admin/jobs/${job.id}/doc-refs`, { doc_type: 'Bill of lading', system: 'SmartMoving' })).status, 400, 'needs a reference, link or copy');
  assert.equal((await admin.post(`/admin/jobs/${job.id}/doc-refs`, { doc_type: 'Bill of lading', system: 'SmartMoving', location_url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await admin.post(`/admin/jobs/${job.id}/doc-refs`, { doc_type: 'Bill of lading', system: 'SmartMoving', reference: 'BOL-77', location_url: 'https://example.com/bol/77' })).status, 302);
  const page = await admin.get(`/jobs/${job.id}`);
  assert.match(page.text, /BOL-77/);
  assert.match(page.text, /Imported .* from a SmartMoving export/);
  const ref = t.db.prepare('SELECT * FROM external_doc_refs WHERE reference = ?').get('BOL-77');
  assert.throws(() => t.db.prepare('DELETE FROM external_doc_refs WHERE id = ?').run(ref.id));
  assert.throws(() => t.db.prepare("UPDATE external_doc_refs SET reference = 'x' WHERE id = ?").run(ref.id));
  const crew = await as(t.base, 'crew');
  assert.equal((await crew.post(`/admin/jobs/${job.id}/doc-refs`, { doc_type: 'Inventory', reference: 'x' })).status, 403);

  // Missing documentation report uses the expected-documents setting.
  const owner = await as(t.base, 'owner');
  assert.equal((await owner.post('/admin/integrations/required-docs', { docs: ['Bill of lading', 'Customer authorization'] })).status, 302);
  await admin.post(`/admin/jobs/${job.id}/status`, { to: 'completed' });
  const miss = await owner.get('/reports/missing-external-docs/download?format=csv');
  const line = miss.text.split('\n').find((l) => l.includes(job.number));
  assert.ok(line, 'completed job listed');
  assert.match(line, /Customer authorization/);
  assert.doesNotMatch(line, /Bill of lading/);
  assert.equal((await admin.post(`/admin/doc-refs/${ref.id}/remove`, { reason: 'Wrong job' })).status, 302);
  const miss2 = await owner.get('/reports/missing-external-docs/download?format=csv');
  assert.match(miss2.text.split('\n').find((l) => l.includes(job.number)), /Bill of lading/, 'removed references no longer count');
  assert.match((await owner.get('/reports/external-doc-refs/download?format=csv')).text, /Removed .*Wrong job/);
  assert.match((await owner.get('/reports/imported-records/download?format=csv')).text, /SM-90001/);
});

test('payroll and accounting exports: restricted, logged, and rewards never in payroll', async () => {
  const crew = await as(t.base, 'crew');
  const pg = await crew.get('/time-off/new');
  const tok = pg.text.match(/name="client_token" value="([^"]+)"/)[1];
  const r = await crew.post('/time-off', { client_token: tok, category: 'Vacation', start_date: plus(20), end_date: plus(22), comment: 'TEST' });
  const tid = Number(r.location.match(/(\d+)/)[1]);
  const owner = await as(t.base, 'owner');
  assert.equal((await owner.post(`/time-off/${tid}/decide`, { action: 'approve', note: 'ok' })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM timeoff_requests WHERE id = ?').get(tid).status, 'Approved');
  const admin = await as(t.base, 'admin');
  assert.equal((await admin.get('/reports/payroll-timeoff-export?run=1')).status, 403, 'administrators need confidential report access');
  const before = t.db.prepare("SELECT COUNT(*) c FROM integration_events WHERE integration_key = 'payroll' AND kind = 'export'").get().c;
  const csv = await owner.get(`/reports/payroll-timeoff-export/download?format=csv&from=${plus(19)}&to=${plus(30)}`);
  assert.equal(csv.status, 200);
  assert.match(csv.text, new RegExp(`Vacation,No,${plus(20)},${plus(22)},3`));
  assert.doesNotMatch(csv.text, /reward|points/i);
  assert.equal(t.db.prepare("SELECT COUNT(*) c FROM integration_events WHERE integration_key = 'payroll' AND kind = 'export'").get().c, before + 1);
  assert.equal((await owner.get('/reports/accounting-cost-export/download?format=xlsx')).status, 200);
  assert.equal((await crew.get('/reports/accounting-cost-export?run=1')).status, 403);
});

test('reports: every Phase 8 report runs in every format; crew cannot run them', async () => {
  const owner = await as(t.base, 'owner');
  const crew = await as(t.base, 'crew');
  const keys = require('../src/reports/phase8').REPORTS.map((r) => r.key);
  for (const k of keys) for (const fmt of ['', 'csv', 'xlsx', 'pdf']) {
    const r = await owner.get(fmt ? `/reports/${k}/download?format=${fmt}` : `/reports/${k}?run=1`);
    assert.equal(r.status, 200, `${k} ${fmt}`);
  }
  for (const k of keys) assert.equal((await crew.get(`/reports/${k}?run=1`)).status, 403, k);
  const st = await owner.get('/reports/integration-status/download?format=csv');
  assert.match(st.text, /Google Calendar/);
  assert.doesNotMatch(st.text, /SMARTMOVING_API_KEY=|secret/i);
});
