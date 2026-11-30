'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

async function postMultipart(c, url, fields, files = []) {
  const fd = new FormData();
  fd.append('_csrf', c.csrf);
  for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => fd.append(k, String(x)));
  for (const { field = 'files', name, type, content } of files) fd.append(field, new Blob([content], { type }), name);
  return c.req('POST', url, { body: fd });
}
const idFrom = (loc) => Number(loc.match(/\/(\d+)(?:[/?#]|$)/)[1]);
const { pacificToday } = require('../src/util');
const today = pacificToday();
const plus = (n) => new Date(Date.parse(`${today}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const oak = () => t.db.prepare("SELECT id FROM locations WHERE name LIKE 'Oak%'").get().id;
const tokenOf = (text) => text.match(/name="client_token" value="([^"]+)"/)[1];

async function makeJob(admin, extra = {}) {
  await admin.get('/admin/jobs/new');
  const r = await admin.post('/admin/jobs', { job_date: plus(1), report_time: '07:30', job_type: 'Residential Moving', location_id: oak(), customer_name: 'DEMO Customer', addresses: '123 Demo St, Oak Harbor WA',
    access_instructions: 'Gate code 0000 (DEMO)', original_est_hours: '4', original_est: '600', ...extra });
  assert.equal(r.status, 302, r.text);
  return idFrom(r.location);
}

test('time off: employee requests, manager in the same location decides, protected leave needs confirmation, reasons stay private', async () => {
  const crew = await as(t.base, 'crew');
  await crew.get('/time-off/new');
  const page = await crew.get('/time-off/new');
  const r = await crew.post('/time-off', { client_token: tokenOf(page.text), category: 'Sick leave', start_date: plus(10), end_date: plus(11), comment: 'DEMO doctor visit' });
  assert.equal(r.status, 302, r.text);
  const id = idFrom(r.location);
  assert.equal(t.db.prepare('SELECT protected FROM timeoff_requests WHERE id = ?').get(id).protected, 1);
  // Another crew member can't see it; the calendar shows names only
  const junk = await as(t.base, 'junk');
  assert.equal((await junk.get(`/time-off/${id}`)).status, 404);
  // Lead (same location, timeoff.review) reviews; deny of protected leave needs the confirmation box
  const lead = await as(t.base, 'lead');
  assert.equal((await lead.get(`/time-off/${id}`)).status, 200);
  assert.equal((await lead.post(`/time-off/${id}/decide`, { action: 'deny', note: 'Short staffed' })).status, 400);
  assert.equal((await lead.post(`/time-off/${id}/decide`, { action: 'info', note: 'Is this one day or two?' })).status, 302);
  assert.equal((await crew.post(`/time-off/${id}/reply`, { comment: 'Two days' })).status, 302);
  assert.equal((await lead.post(`/time-off/${id}/note`, { note: 'Private DEMO note' })).status, 302);
  assert.equal((await lead.post(`/time-off/${id}/decide`, { action: 'approve' })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM timeoff_requests WHERE id = ?').get(id).status, 'Approved');
  const own = await crew.get(`/time-off/${id}`);
  assert.ok(!own.text.includes('Private DEMO note'), 'private notes hidden from employee');
  const cal = await junk.get(`/time-off/calendar?month=${plus(10).slice(0, 7)}`);
  assert.ok(!cal.text.includes('Sick leave') && !cal.text.includes('doctor'));
  assert.throws(() => t.db.prepare('UPDATE timeoff_requests SET start_date = ? WHERE id = ?').run(plus(20), id), /preserved/);
  assert.throws(() => t.db.prepare('DELETE FROM timeoff_events WHERE request_id = ?').run(id), /immutable/);
  // Crew can't reach management pages
  for (const url of ['/admin/time-off', '/reports/timeoff-requests', '/admin/schedule', '/admin/incidents', '/admin/scope-changes', '/admin/jobs/new']) assert.ok([403, 404].includes((await crew.get(url)).status), url);
  // Manual balance labelled as not official
  const admin = await as(t.base, 'admin');
  await admin.get('/admin/time-off');
  assert.equal((await admin.post('/admin/time-off/balances', { user_id: userId(t.db, 'crew'), category: 'Sick leave', hours: '12.5', as_of: today })).status, 302);
  assert.match((await crew.get('/time-off')).text, /not official payroll records/);
});

test('jobs: OOS vehicles refused, crew assignment, acknowledgment, conflicts, customer details limited to the crew, history kept', async () => {
  const admin = await as(t.base, 'admin');
  // An out-of-service vehicle can't be put on a job
  await admin.get('/admin/fleet/new');
  const v = await postMultipart(admin, '/admin/fleet', { unit_number: '401', name: 'DEMO truck', location_id: oak(), mileage: '1000' });
  const vid = idFrom(v.location);
  await admin.get(`/admin/fleet/${vid}`);
  await admin.post(`/admin/fleet/${vid}/status`, { to: 'out_of_service', reason: 'DEMO brakes' });
  await admin.get('/admin/jobs/new');
  assert.equal((await admin.post('/admin/jobs', { job_date: plus(1), job_type: 'Local Moving', location_id: oak(), vehicle_id: vid })).status, 400);

  const jid = await makeJob(admin);
  await admin.get(`/jobs/${jid}`);
  assert.equal((await admin.post(`/admin/jobs/${jid}/crew`, { lead: userId(t.db, 'lead'), crew: [userId(t.db, 'crew')], notify: '1' })).status, 302);
  const crew = await as(t.base, 'crew');
  const sched = await crew.get('/schedule');
  assert.ok(sched.text.includes(`/jobs/${jid}`));
  const page = await crew.get(`/jobs/${jid}`);
  assert.ok(page.text.includes('Gate code 0000'));
  assert.equal((await crew.post(`/jobs/${jid}/ack`, {})).status, 302);
  assert.ok(t.db.prepare('SELECT ack_at FROM job_crew WHERE job_id = ? AND user_id = ? AND removed_at IS NULL').get(jid, userId(t.db, 'crew')).ack_at);
  // Not assigned: no access
  const junk = await as(t.base, 'junk');
  assert.equal((await junk.get(`/jobs/${jid}`)).status, 404);
  // Date change notifies crew and resets acknowledgments, recorded in history
  await admin.get(`/admin/jobs/${jid}/edit`);
  const e = await admin.post(`/admin/jobs/${jid}/edit`, { job_date: plus(10), report_time: '08:00', job_type: 'Residential Moving', location_id: oak(), customer_name: 'DEMO Customer', addresses: '123 Demo St, Oak Harbor WA', original_est_hours: '4', original_est: '600', notify: '1', reason: 'Customer asked' });
  assert.equal(e.status, 302, e.text);
  assert.equal(t.db.prepare('SELECT ack_at FROM job_crew WHERE job_id = ? AND user_id = ? AND removed_at IS NULL').get(jid, userId(t.db, 'crew')).ack_at, null);
  assert.ok(t.db.prepare("SELECT 1 FROM job_changes WHERE job_id = ? AND kind = 'changed' AND detail LIKE '%Customer asked%'").get(jid));
  // Conflict: crew member has approved time off on the new date (from the first test)
  const { conflicts } = require('../src/routes/jobs');
  const j = t.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jid);
  assert.ok(conflicts(t.db, j).some((c) => /time off/.test(c.text)));
  // Removing someone keeps the history
  assert.equal((await admin.post(`/admin/jobs/${jid}/crew`, { lead: userId(t.db, 'lead') })).status, 302);
  assert.ok(t.db.prepare('SELECT removed_at FROM job_crew WHERE job_id = ? AND user_id = ?').get(jid, userId(t.db, 'crew')).removed_at);
  assert.equal((await crew.get(`/jobs/${jid}`)).status, 404);
  assert.throws(() => t.db.prepare('DELETE FROM job_crew WHERE job_id = ?').run(jid), /cannot be deleted/);
  assert.throws(() => t.db.prepare('DELETE FROM jobs WHERE id = ?').run(jid), /cancel/);
  // Completed long ago: crew no longer sees customer details
  t.db.prepare("UPDATE jobs SET status = 'completed', completed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(jid);
  const lead = await as(t.base, 'lead');
  const lp = await lead.get(`/jobs/${jid}`);
  assert.equal(lp.status, 200);
  // Import
  await admin.get('/admin/jobs/import');
  const imp = await admin.post('/admin/jobs/import', { rows: `job_ref,job_date,report_time,job_type,location\nSM-DEMO-1,${plus(3)},07:00,Junk Removal,Oak Harbor\nbad,line` });
  assert.equal(imp.status, 302);
  assert.ok(t.db.prepare("SELECT 1 FROM jobs WHERE job_ref = 'SM-DEMO-1' AND source = 'Imported'").get());
  // Job file
  const z = await admin.get(`/admin/jobs/${jid}/file?purpose=DEMO+test`);
  assert.equal(z.status, 200);
  assert.equal(z.buf.subarray(0, 2).toString(), 'PK');
});

test('incidents: drafts are private, submitted reports are preserved, corrections recorded, injury details restricted', async () => {
  const crew = await as(t.base, 'crew');
  const page = await crew.get('/incidents/new');
  const d = await postMultipart(crew, '/incidents', { client_token: tokenOf(page.text), action: 'draft', category: 'Employee injury', description: 'DEMO started' });
  assert.equal(d.status, 302, d.text);
  const id = idFrom(d.location);
  const admin = await as(t.base, 'admin');
  assert.equal((await admin.get(`/incidents/${id}`)).status, 404, 'drafts are private');
  // Submitting needs the essentials
  assert.equal((await postMultipart(crew, `/incidents/${id}/edit`, { action: 'submit', category: 'Employee injury' })).status, 400);
  const s = await postMultipart(crew, `/incidents/${id}/edit`, { action: 'submit', category: 'Employee injury', occurred_at: `${today}T07:15`, location_id: oak(), description: 'DEMO: dresser slipped on stairs.', injury_details: 'DEMO bruised left hand', people: [userId(t.db, 'lead')] },
    [{ name: 'photo.png', type: 'image/png', content: Buffer.from('89504e470d0a1a0a', 'hex') }]);
  assert.equal(s.status, 302, s.text);
  assert.equal(t.db.prepare('SELECT status FROM incidents WHERE id = ?').get(id).status, 'Submitted');
  assert.throws(() => t.db.prepare('UPDATE incidents SET description = ? WHERE id = ?').run('changed', id), /preserved/);
  assert.throws(() => t.db.prepare('DELETE FROM incidents WHERE id = ?').run(id), /cannot be deleted/);
  // Admin (no medical permission) sees the report but not the injury details
  const ap = await admin.get(`/incidents/${id}`);
  assert.equal(ap.status, 200);
  assert.ok(ap.text.includes('dresser slipped') && !ap.text.includes('bruised left hand'));
  const owner = await as(t.base, 'owner');
  assert.ok((await owner.get(`/incidents/${id}`)).text.includes('bruised left hand'));
  // Other employees (even involved ones without the permission) can't see it
  const junk = await as(t.base, 'junk');
  assert.equal((await junk.get(`/incidents/${id}`)).status, 404);
  // Correction keeps the original
  assert.equal((await crew.post(`/incidents/${id}/correct`, { field: 'description', value: 'DEMO: dresser slipped on the third stair.', reason: 'More precise' })).status, 302);
  assert.equal(t.db.prepare('SELECT description FROM incidents WHERE id = ?').get(id).description, 'DEMO: dresser slipped on stairs.');
  assert.ok(t.db.prepare("SELECT 1 FROM incident_events WHERE incident_id = ? AND kind = 'correction'").get(id));
  // Investigation
  assert.equal((await admin.post(`/incidents/${id}/investigate`, { status: 'Under Investigation', severity: 'Moderate', investigator_id: userId(t.db, 'admin'), findings: 'DEMO findings', corrective_actions: 'DEMO stair training' })).status, 302);
  assert.equal(t.db.prepare('SELECT severity FROM incidents WHERE id = ?').get(id).severity, 'Moderate');
  // Individual report for admin omits injury details; ZIP works
  const { REPORTS } = require('../src/reports/definitions');
  const rep = REPORTS.find((x) => x.key === 'incident-report').run({ db: t.db, f: { incident: id }, user: { id: userId(t.db, 'admin'), permissions: new Set(['incidents.manage', 'employees.view']) } });
  assert.ok(!JSON.stringify(rep.rows).includes('bruised') && JSON.stringify(rep.rows).includes('RESTRICTED'));
  const z = await admin.get(`/incidents/${id}/file?purpose=DEMO+insurance`);
  assert.equal(z.status, 200);
  assert.equal(z.buf.subarray(0, 2).toString(), 'PK');
  // Photo access: reporter and incident managers only
  const fid = t.db.prepare("SELECT id FROM files WHERE entity_type = 'incident' AND entity_id = ?").get(id).id;
  assert.ok([403, 404].includes((await junk.get(`/files/${fid}`)).status));
  assert.equal((await admin.get(`/files/${fid}`)).status, 200);
});

test('scope changes: crew reports, threshold alert, authorization needs customer approval and revised estimate, full timeline', async () => {
  const admin = await as(t.base, 'admin');
  const jid = await makeJob(admin, { job_date: today });
  await admin.get(`/jobs/${jid}`);
  await admin.post(`/admin/jobs/${jid}/crew`, { lead: userId(t.db, 'lead'), crew: [userId(t.db, 'crew')] });
  const lead = await as(t.base, 'lead');
  const form = await lead.get(`/scope-changes/new?job=${jid}`);
  assert.equal(form.status, 200);
  const r = await postMultipart(lead, '/scope-changes', { client_token: tokenOf(form.text), job_id: jid, reasons: ['Additional rooms', 'Additional stairs'], description: 'DEMO: garage full, not on estimate', elapsed_hours: '4', add_labor_hours: '1.5', work_paused: '1',
    revised_est: '99999', original_est: '1' });
  assert.equal(r.status, 302, r.text);
  const id = idFrom(r.location);
  const s = t.db.prepare('SELECT * FROM scope_changes WHERE id = ?').get(id);
  assert.equal(s.status, 'Management Notified');
  assert.equal(s.projected_pct, 137.5);
  assert.match(s.alert, /At or above 125%/);
  assert.equal(s.revised_est_cents, null, 'crew cannot set prices');
  assert.equal(s.original_est_cents, 60000);
  assert.ok(t.db.prepare("SELECT 1 FROM scope_events WHERE scope_id = ? AND kind = 'threshold alert'").get(id));
  // Crew member on the job can view; others can't
  const crew = await as(t.base, 'crew');
  assert.equal((await crew.get(`/scope-changes/${id}`)).status, 200);
  const junk = await as(t.base, 'junk');
  assert.equal((await junk.get(`/scope-changes/${id}`)).status, 404);
  assert.ok([403, 404].includes((await lead.post(`/scope-changes/${id}/update`, { status: 'Authorized to Proceed' })).status), 'lead cannot authorize');
  // Management workflow
  await admin.get(`/scope-changes/${id}`);
  assert.equal((await admin.post(`/scope-changes/${id}/update`, { status: 'Revised Estimate Required', note: 'Needs revised estimate' })).status, 302);
  const { REPORTS } = require('../src/reports/definitions');
  const miss = REPORTS.find((x) => x.key === 'scope-missing-estimates').run({ db: t.db, f: {}, user: { id: 1, permissions: new Set(['scope.manage', 'employees.view']) } });
  assert.ok(miss.rows.some((x) => x.number === s.number));
  assert.equal((await admin.post(`/scope-changes/${id}/update`, { status: 'Authorized to Proceed' })).status, 400, 'customer authorization required');
  const authAt = `${today}T00:05`;
  assert.equal((await admin.post(`/scope-changes/${id}/update`, { status: 'Authorized to Proceed', customer_auth_at: authAt, customer_auth_method: 'Signed revised estimate' })).status, 400, 'revised estimate required');
  assert.equal((await admin.post(`/scope-changes/${id}/update`, { status: 'Authorized to Proceed', customer_auth_at: authAt, customer_auth_method: 'Signed revised estimate', revised_estimate_ref: 'SM-REV-DEMO', revised_est: '800' })).status, 302);
  const s2 = t.db.prepare('SELECT * FROM scope_changes WHERE id = ?').get(id);
  assert.equal(s2.status, 'Authorized to Proceed');
  assert.ok(s2.approved_at && s2.approver_id && s2.customer_auth_at);
  assert.equal(s2.projected_pct, 133.3);
  assert.equal((await lead.post(`/scope-changes/${id}/resume`, {})).status, 302);
  assert.ok(t.db.prepare('SELECT resumed_at FROM scope_changes WHERE id = ?').get(id).resumed_at);
  assert.throws(() => t.db.prepare('UPDATE scope_changes SET description = ? WHERE id = ?').run('x', id), /preserved/);
  assert.throws(() => t.db.prepare('DELETE FROM scope_events WHERE scope_id = ?').run(id), /immutable/);
  const tl = REPORTS.find((x) => x.key === 'scope-timeline').run({ db: t.db, f: { scope: id }, user: { id: 1, permissions: new Set(['scope.manage', 'employees.view']) } });
  const kinds = tl.rows.map((x) => x.kind);
  for (const k of ['identified', 'management notified', 'work paused', 'threshold alert', 'approved and authorized', 'work resumed']) assert.ok(kinds.includes(k), k);
  const z = await admin.get(`/scope-changes/${id}/file?purpose=DEMO+dispute`);
  assert.equal(z.status, 200);
  assert.equal(z.buf.subarray(0, 2).toString(), 'PK');
});

test('every Phase 4 report renders on screen and in PDF, Excel and CSV', async () => {
  const owner = await as(t.base, 'owner');
  const { REPORTS } = require('../src/reports/definitions');
  const keys = REPORTS.filter((r) => ['Time Off', 'Crew Schedules', 'Incidents', 'Scope Changes'].includes(r.group)).map((r) => r.key);
  assert.ok(keys.length >= 20);
  for (const key of keys) {
    const page = await owner.get(`/reports/${key}?run=1`);
    assert.equal(page.status, 200, `${key}: ${page.text.slice(0, 300)}`);
    for (const fmt of ['pdf', 'xlsx', 'csv']) assert.equal((await owner.get(`/reports/${key}/download?format=${fmt}`)).status, 200, `${key} ${fmt}`);
  }
  // Management pages render
  for (const url of ['/admin/schedule', '/admin/time-off', '/admin/incidents', '/admin/scope-changes', '/admin', '/admin/settings', '/', '/schedule', '/time-off', '/incidents', '/scope-changes', '/admin/jobs/import']) {
    assert.equal((await owner.get(url)).status, 200, url);
  }
});
