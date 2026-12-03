'use strict';
// SmartMoving read-only sync, tested against a local stand-in server that answers in the shapes published in
// SmartMoving's External API v1 definition. The stand-in exists only in tests; the app itself never simulates SmartMoving.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startApp, as, userId } = require('./helpers');
const { pacificToday } = require('../src/util');

const plus = (n) => new Date(Date.parse(`${pacificToday()}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const asInt = (ymd) => Number(ymd.replace(/-/g, ''));
const KEY = 'test-key-not-real';

// ---- stand-in SmartMoving ----
const SM = { requests: [], reject: false, crew: [], jobsByCrew: {}, opps: {} };
const CREW = { crew: '11111111-1111-1111-1111-111111111111', lead: '22222222-2222-2222-2222-222222222222', other: '33333333-3333-3333-3333-333333333333' };
const OPP1 = 'aaaaaaaa-0000-0000-0000-000000000001'; const OPP2 = 'aaaaaaaa-0000-0000-0000-000000000002';
const JOB1 = 'bbbbbbbb-0000-0000-0000-000000000001'; const JOB2 = 'bbbbbbbb-0000-0000-0000-000000000002';
function resetData() {
  SM.crew = [
    { id: CREW.crew, name: 'DEMO Crew Member', status: 'Active', mobile: '555', email: 'CREW@demo.crewcentral.test', role: { id: 'r1', name: 'Mover' }, branch: { id: 'b1', name: 'Oak Harbor' } },
    { id: CREW.lead, name: 'Lead (different email)', status: 'Active', email: 'someone-else@example.test', role: { id: 'r2', name: 'Crew Lead' }, branch: { id: 'b1', name: 'Oak Harbor' } },
    { id: CREW.other, name: 'Unknown Mover', status: 'Active', email: 'nobody@example.test' },
  ];
  SM.jobsByCrew = {
    [CREW.crew]: [{ id: JOB1, jobNumber: 'SM-1001-1', opportunityId: OPP1, serviceType: 1, serviceDate: asInt(plus(3)), completedAtUtc: null, confirmedAtUtc: '2026-11-01T00:00:00Z', closedAtUtc: null },
      { id: JOB2, jobNumber: 'SM-1002-1', opportunityId: OPP2, serviceType: 11, serviceDate: asInt(plus(5)), completedAtUtc: null, confirmedAtUtc: null, closedAtUtc: null }],
    [CREW.lead]: [{ id: JOB1, jobNumber: 'SM-1001-1', opportunityId: OPP1, serviceType: 1, serviceDate: asInt(plus(3)) }],
  };
  SM.opps = {
    [OPP1]: { id: OPP1, quoteNumber: 1001, status: 4, opportunityType: 2, customer: { id: 'c1', name: 'TEST Customer Alvarez' }, branch: { id: 'b1', name: 'Oak Harbor' },
      jobs: [{ id: JOB1, jobNumber: 'SM-1001-1', jobDate: asInt(plus(3)), type: 1, lowRangeTimeMinutes: 240, highRangeTimeMinutes: 330, confirmed: true, jobAddresses: ['1 Private Rd, Oak Harbor WA'],
        jobDocuments: [{ id: 'd1', title: 'Bill of Lading', type: 1, isComplete: false }, { id: 'd2', title: 'Estimate', type: 2, isComplete: true }], arrivalWindow: { id: 'w', description: '8:00 AM - 9:00 AM', startTime: 8, endTime: 9 }, crewMembers: [CREW.crew, CREW.lead, CREW.other] }] },
    [OPP2]: { id: OPP2, quoteNumber: 1002, status: 4, opportunityType: 0, customer: { id: 'c2', name: 'TEST Customer Brown' }, branch: { id: 'b9', name: 'Branch Nobody Has' },
      jobs: [{ id: JOB2, jobNumber: 'SM-1002-1', jobDate: asInt(plus(5)), type: 11, highRangeTimeMinutes: 120, jobAddresses: ['2 Elm St'], jobDocuments: [], crewMembers: [CREW.crew] }] },
  };
}
const page = (items) => ({ pageNumber: 1, pageSize: 100, lastPage: true, totalPages: 1, totalResults: items.length, totalThisPage: items.length, pageResults: items });
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); SM.requests.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), key: req.headers['x-api-key'] });
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (SM.reject || req.headers['x-api-key'] !== KEY) return send(401, { message: 'unauthorized' });
  if (req.method !== 'GET') return send(405, {});
  let m;
  if (u.pathname === '/v1/api/ping') return send(200, {});
  if (u.pathname === '/v1/api/crew-members') return send(200, page(SM.crew));
  if ((m = u.pathname.match(/^\/v1\/api\/crew-members\/([^/]+)\/jobs$/))) {
    const from = Number(u.searchParams.get('From')); const to = Number(u.searchParams.get('To'));
    return send(200, page((SM.jobsByCrew[m[1]] || []).filter((j) => j.serviceDate >= from && j.serviceDate <= to)));
  }
  if ((m = u.pathname.match(/^\/v1\/api\/opportunities\/([^/]+)$/))) return SM.opps[m[1]] ? send(200, SM.opps[m[1]]) : send(404, {});
  return send(404, {});
});

let t; let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}/v1`;
  delete process.env.SMARTMOVING_API_KEY;
  process.env.SMARTMOVING_BASE_URL = base;
  resetData();
  t = await startApp();
});
test.after(async () => { await t.stop(); server.close(); delete process.env.SMARTMOVING_BASE_URL; delete process.env.SMARTMOVING_API_KEY; });
const ALL = ['least_access', 'data_reviewed', 'vendor_terms', 'credentials', 'tested', 'shutoff'];
const jobBy = (ext) => t.db.prepare('SELECT * FROM jobs WHERE external_id = ?').get(ext);
const crewOf = (id) => t.db.prepare('SELECT user_id, role, source FROM job_crew WHERE job_id = ? AND removed_at IS NULL ORDER BY user_id').all(id);

test('SmartMoving cannot be turned on without authorization, security review and the API key', async () => {
  const owner = await as(t.base, 'owner');
  await owner.post('/admin/integrations/smartmoving/authorize', { note: 'Read-only schedule sync', scope: 'Jobs and crew', confirm: '1' });
  await owner.post('/admin/integrations/smartmoving/security', { checks: ALL });
  assert.equal((await owner.post('/admin/integrations/smartmoving/activate', {})).status, 400, 'key missing');
  assert.equal((await owner.post('/admin/integrations/smartmoving/test', {})).status, 400);
  process.env.SMARTMOVING_API_KEY = KEY;
  const page2 = await owner.get('/admin/integrations/smartmoving');
  assert.match(page2.text, /SMARTMOVING_API_KEY<\/code> <span class="pill ok">Set/);
  assert.doesNotMatch(page2.text, new RegExp(KEY), 'the key value is never shown');
});

test('connection test loads crew and matches by identical email only; people confirm the rest', async () => {
  const owner = await as(t.base, 'owner');
  assert.equal((await owner.post('/admin/integrations/smartmoving/test', {})).status, 302);
  const rows = t.db.prepare('SELECT * FROM sm_crew_members ORDER BY sm_id').all();
  assert.equal(rows.length, 3);
  assert.equal(rows.find((r) => r.sm_id === CREW.crew).user_id, userId(t.db, 'crew'), 'matched by email, ignoring letter case');
  assert.equal(rows.find((r) => r.sm_id === CREW.lead).user_id, null);
  const lead = userId(t.db, 'lead');
  const crewPage = await owner.get('/admin/integrations/smartmoving/crew');
  assert.match(crewPage.text, /Unknown Mover/);
  assert.equal((await owner.post('/admin/integrations/smartmoving/crew', { [`u_${CREW.crew}`]: lead, [`u_${CREW.lead}`]: lead })).status, 400, 'one employee per crew member');
  assert.equal((await owner.post('/admin/integrations/smartmoving/crew', { [`u_${CREW.crew}`]: userId(t.db, 'crew'), [`u_${CREW.lead}`]: lead })).status, 302);
  assert.equal(t.db.prepare('SELECT user_id FROM sm_crew_members WHERE sm_id = ?').get(CREW.lead).user_id, lead);
  assert.ok(SM.requests.every((r) => r.method === 'GET' && r.key === KEY));
});

test('sync brings in jobs, crew and document names; never writes to SmartMoving; customer details off by default', async () => {
  const owner = await as(t.base, 'owner');
  const admin = await as(t.base, 'admin');
  assert.equal((await owner.post('/admin/integrations/smartmoving/sync', {})).status, 302);
  assert.equal(jobBy(JOB1), undefined, 'nothing syncs before the connection is turned on');
  assert.equal((await owner.post('/admin/integrations/smartmoving/activate', {})).status, 302);
  // A job imported by hand earlier with the same SmartMoving number is linked, not duplicated.
  const loc = t.db.prepare("SELECT id, name FROM locations WHERE name LIKE 'Oak Harbor%'").get() || t.db.prepare('SELECT id, name FROM locations LIMIT 1').get();
  SM.opps[OPP1].branch.name = loc.name;
  await admin.post('/admin/jobs/import', { system: 'smartmoving', rows: `SM-1001-1,${plus(3)},07:30,Local Moving,${loc.name}` });
  const manual = t.db.prepare("SELECT id FROM jobs WHERE job_ref = 'SM-1001-1'").get();
  const before = SM.requests.length;
  const r = await owner.post('/admin/integrations/smartmoving/sync', {});
  assert.equal(r.status, 302);
  const ev = t.db.prepare("SELECT * FROM integration_events WHERE integration_key = 'smartmoving' AND kind = 'sync' ORDER BY id DESC").get();
  assert.equal(ev.status, 'partial', 'second job has no matching location yet');
  assert.match(ev.detail, /Branch Nobody Has/);
  assert.ok(SM.requests.slice(before).every((x) => x.method === 'GET'), 'only GET requests');
  const j1 = jobBy(JOB1);
  assert.equal(j1.id, manual.id, 'linked to the existing manually imported job');
  assert.equal(t.db.prepare("SELECT COUNT(*) c FROM jobs WHERE job_ref = 'SM-1001-1'").get().c, 1);
  assert.equal(j1.job_date, plus(3));
  assert.equal(j1.job_type, 'Long-Distance Moving', 'interstate moving job');
  assert.equal(j1.est_hours, 5.5);
  assert.equal(j1.arrival_window, '8:00 AM - 9:00 AM');
  assert.equal(j1.report_time, '07:30', 'report time set in Crew Central is kept');
  assert.equal(j1.customer_name, null); assert.equal(j1.addresses, null);
  assert.deepEqual(crewOf(j1.id).map((c) => c.user_id).sort(), [userId(t.db, 'crew'), userId(t.db, 'lead')].sort(), 'only matched crew are added');
  const docs = t.db.prepare("SELECT doc_type, reference, note FROM external_doc_refs WHERE entity_type = 'job' AND entity_id = ? ORDER BY id").all(j1.id);
  assert.deepEqual(docs.map((d) => d.doc_type), ['Bill of lading', 'Original estimate']);
  assert.match(docs[0].note, /Not yet complete/);
  const crew = await as(t.base, 'crew');
  const view = await crew.get(`/jobs/${j1.id}`);
  assert.match(view.text, /8:00 AM - 9:00 AM/);
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title LIKE 'New assignment%'").get(userId(t.db, 'lead')));

  // Default location fixes the second job.
  await owner.post('/admin/integrations/smartmoving/settings', { sm_default_location: loc.id, sm_days_ahead: 14, sm_monthly_cap: 15000, sm_auto_sync: '1' });
  await owner.post('/admin/integrations/smartmoving/sync', {});
  const j2 = jobBy(JOB2);
  assert.equal(j2.job_type, 'Junk Removal'); assert.equal(j2.source, 'SmartMoving sync'); assert.equal(j2.location_id, loc.id);
  assert.ok(t.db.prepare("SELECT 1 FROM imported_records WHERE entity_type = 'job' AND entity_id = ? AND integration_key = 'smartmoving'").get(j2.id));
  assert.equal(t.db.prepare("SELECT status FROM integration_events WHERE integration_key = 'smartmoving' AND kind = 'sync' ORDER BY id DESC").get().status, 'ok');
});

test('changes in SmartMoving update the job, notify crew, keep hand-made crew, and handle cancellation', async () => {
  const owner = await as(t.base, 'owner'); const admin = await as(t.base, 'admin');
  const j1 = jobBy(JOB1);
  // Office makes the lead the crew lead by hand and adds the junk crew member by hand.
  const lead = userId(t.db, 'lead'); const junk = userId(t.db, 'junk'); const crewId = userId(t.db, 'crew');
  await admin.post(`/admin/jobs/${j1.id}/crew`, { lead, crew: [crewId, junk] });
  // In SmartMoving: date moves, the crew member is taken off.
  SM.opps[OPP1].jobs[0].jobDate = asInt(plus(4)); SM.jobsByCrew[CREW.lead][0].serviceDate = asInt(plus(4)); SM.jobsByCrew[CREW.crew][0].serviceDate = asInt(plus(4));
  SM.opps[OPP1].jobs[0].crewMembers = [CREW.lead];
  await owner.post('/admin/integrations/smartmoving/sync', {});
  const after = jobBy(JOB1);
  assert.equal(after.job_date, plus(4));
  assert.ok(t.db.prepare("SELECT 1 FROM job_changes WHERE job_id = ? AND kind = 'SmartMoving sync' AND detail LIKE '%job date%'").get(j1.id));
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title LIKE 'Schedule change from SmartMoving%'").get(lead));
  const c = crewOf(j1.id);
  assert.ok(c.some((x) => x.user_id === lead && x.role === 'lead'), 'crew lead role set in Crew Central is kept');
  assert.ok(c.some((x) => x.user_id === junk), 'hand-added crew are never removed by the sync');
  // Unchanged run makes no new change entries.
  const n = t.db.prepare('SELECT COUNT(*) c FROM job_changes WHERE job_id = ?').get(j1.id).c;
  await owner.post('/admin/integrations/smartmoving/sync', {});
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM job_changes WHERE job_id = ?').get(j1.id).c, n);
  // Cancelled in SmartMoving.
  SM.opps[OPP2].status = 20;
  await owner.post('/admin/integrations/smartmoving/sync', {});
  assert.equal(jobBy(JOB2).status, 'cancelled');
});

test('customer details only when turned on; request limit and rejected key are handled', async () => {
  const owner = await as(t.base, 'owner');
  const loc = jobBy(JOB1).location_id;
  await owner.post('/admin/integrations/smartmoving/settings', { sm_default_location: loc, sm_days_ahead: 14, sm_monthly_cap: 15000, sm_auto_sync: '1', sm_include_customer: '1' });
  await owner.post('/admin/integrations/smartmoving/sync', {});
  assert.equal(jobBy(JOB2).customer_name, 'TEST Customer Brown');
  await owner.post('/admin/integrations/smartmoving/settings', { sm_default_location: loc, sm_days_ahead: 14, sm_monthly_cap: 15000, sm_auto_sync: '1' });
  await owner.post('/admin/integrations/smartmoving/sync', {});
  assert.equal(jobBy(JOB2).customer_name, null, 'turning it off removes synced customer details');

  const used = require('../src/smartmoving').usage(t.db);
  assert.ok(used > 0);
  await owner.post('/admin/integrations/smartmoving/settings', { sm_default_location: loc, sm_days_ahead: 14, sm_monthly_cap: 100, sm_auto_sync: '1' });
  t.db.prepare("UPDATE integration_usage SET calls = 100 WHERE integration_key = 'smartmoving'").run();
  const reqs = SM.requests.length;
  await owner.post('/admin/integrations/smartmoving/sync', {});
  assert.equal(SM.requests.length, reqs, 'no request is sent once the limit is reached');
  assert.match(t.db.prepare("SELECT message FROM integration_events WHERE integration_key = 'smartmoving' AND kind = 'sync' ORDER BY id DESC").get().message, /limit/);
  t.db.prepare("UPDATE integration_usage SET calls = 0 WHERE integration_key = 'smartmoving'").run();

  SM.reject = true;
  await owner.post('/admin/integrations/smartmoving/sync', {});
  const ev = t.db.prepare("SELECT * FROM integration_events WHERE integration_key = 'smartmoving' AND kind = 'sync' ORDER BY id DESC").get();
  assert.equal(ev.status, 'error'); assert.match(ev.message, /rejected the API key/);
  SM.reject = false;
  const err = await owner.get('/reports/sync-errors/download?format=csv');
  assert.match(err.text, /rejected the API key/);
  // Pausing stops syncing.
  await owner.post('/admin/integrations/smartmoving/pause', { reason: 'Test' });
  const before = SM.requests.length;
  await owner.post('/admin/integrations/smartmoving/sync', {});
  assert.equal(SM.requests.length, before);
  const crew = await as(t.base, 'crew');
  assert.equal((await crew.post('/admin/integrations/smartmoving/sync', {})).status, 403);
});

test('people in SmartMoving can be added as new employees, only when a person chooses to', async () => {
  const owner = await as(t.base, 'owner'); const admin = await as(t.base, 'admin'); const crew = await as(t.base, 'crew');
  SM.crew.push({ id: '44444444-4444-4444-4444-444444444444', name: 'Second New Mover', status: 'Active', mobile: '360-555-0101', email: 'Crew@demo.crewcentral.test', role: { id: 'r1', name: 'Mover' } });
  await owner.post('/admin/integrations/smartmoving/test', {});
  const unmatchedBefore = t.db.prepare('SELECT COUNT(*) c FROM users').get().c;
  const page = await admin.get('/admin/integrations/smartmoving/crew');
  assert.match(page.text, /Add as New Crew Central Employees/);
  assert.match(page.text, /Already in Crew Central with this email/, 'existing email is flagged, not offered');
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM users').get().c, unmatchedBefore, 'nothing is added automatically');
  assert.equal((await crew.post('/admin/integrations/smartmoving/crew/add', { add: CREW.other })).status, 403);
  const roles = Object.fromEntries(t.db.prepare('SELECT key, id FROM roles').all().map((x) => [x.key, x.id]));
  // An administrator cannot hand out the Owner level.
  const bad = await admin.post('/admin/integrations/smartmoving/crew/add', { add: CREW.other, [`role_${CREW.other}`]: roles.owner });
  assert.match(bad.text, /cannot assign that permission level/);
  assert.equal(t.db.prepare("SELECT COUNT(*) c FROM users WHERE email = 'nobody@example.test'").get().c, 0);
  const ok = await admin.post('/admin/integrations/smartmoving/crew/add', { add: [CREW.other, '44444444-4444-4444-4444-444444444444'], [`role_${CREW.other}`]: roles.crew, ['role_44444444-4444-4444-4444-444444444444']: roles.crew });
  assert.equal(ok.status, 200);
  assert.match(ok.text, /1 person was added/);
  assert.match(ok.text, /already exists/);
  const u = t.db.prepare("SELECT * FROM users WHERE email = 'nobody@example.test'").get();
  assert.equal(u.status, 'invited'); assert.equal(u.legal_name, 'Unknown Mover'); assert.equal(u.role_id, roles.crew);
  assert.equal(t.db.prepare('SELECT user_id FROM sm_crew_members WHERE sm_id = ?').get(CREW.other).user_id, u.id, 'matched to the new employee');
  assert.ok(t.db.prepare("SELECT 1 FROM employee_status_history WHERE user_id = ? AND reason = 'Added from SmartMoving'").get(u.id));
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'employee.created' AND entity_id = ?").get(String(u.id)));
  assert.match((await admin.get('/admin/integrations/smartmoving/crew')).text, /Unknown Mover/);
  // Adding the same person twice is refused.
  const again = await admin.post('/admin/integrations/smartmoving/crew/add', { add: CREW.other, [`role_${CREW.other}`]: roles.crew });
  assert.match(again.text, /already matched/);
});

test('inactive SmartMoving crew members are hidden until shown, and hiding them never removes a match', async () => {
  const owner = await as(t.base, 'owner');
  const INACT = '55555555-5555-5555-5555-555555555555';
  SM.crew.push({ id: INACT, name: 'Former Mover Inactive', status: 'Inactive', email: 'former@example.test' });
  await owner.post('/admin/integrations/smartmoving/test', {});
  const junk = userId(t.db, 'junk');
  const shown = await owner.get('/admin/integrations/smartmoving/crew?inactive=1');
  assert.match(shown.text, /Former Mover Inactive/); assert.match(shown.text, /Hide inactive \(1\)/);
  // Match the inactive person while shown, keeping everyone else as they are.
  const keep = Object.fromEntries(t.db.prepare('SELECT sm_id, user_id FROM sm_crew_members').all().map((c) => [`u_${c.sm_id}`, c.user_id || '']));
  await owner.post('/admin/integrations/smartmoving/crew?inactive=1', { ...keep, [`u_${INACT}`]: junk });
  assert.equal(t.db.prepare('SELECT user_id FROM sm_crew_members WHERE sm_id = ?').get(INACT).user_id, junk);
  const hidden = await owner.get('/admin/integrations/smartmoving/crew');
  assert.doesNotMatch(hidden.text, /Former Mover Inactive/); assert.match(hidden.text, /Show inactive \(1\)/);
  // Saving the default view (inactive row not on the form) keeps the hidden match.
  const { [`u_${INACT}`]: _drop, ...visible } = keep;
  assert.equal((await owner.post('/admin/integrations/smartmoving/crew', visible)).status, 302);
  assert.equal(t.db.prepare('SELECT user_id FROM sm_crew_members WHERE sm_id = ?').get(INACT).user_id, junk);
  // A hidden match still counts: the same employee cannot be given to someone else.
  assert.equal((await owner.post('/admin/integrations/smartmoving/crew', { ...visible, [`u_${CREW.other}`]: junk })).status, 400);
});
