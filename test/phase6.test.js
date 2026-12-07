'use strict';
// Phase 6: UTC Audit and Compliance Center.
// Includes a simulated internal (practice) audit built only from clearly labeled TEST records.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startApp, as, userId } = require('./helpers');
const { pacificToday } = require('../src/util');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

const C = () => require('../src/compliance');
const idFrom = (loc) => Number(loc.match(/\/(\d+)(?:[/?#]|$)/)[1]);
const today = pacificToday();
const plus = (n) => new Date(Date.parse(`${today}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
async function postMultipart(c, url, fields, files = []) {
  const fd = new FormData();
  fd.append('_csrf', c.csrf);
  for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => fd.append(k, String(x)));
  for (const { field = 'files', name, type, content } of files) fd.append(field, new Blob([content], { type }), name);
  return c.req('POST', url, { body: fd });
}
const licenseType = () => t.db.prepare("SELECT * FROM dq_item_types WHERE name = 'Driver''s license'").get();

test('permissions: crew cannot open the compliance center; managers see driver files only', async () => {
  const crew = await as(t.base, 'crew');
  for (const u of ['/compliance', '/compliance/gaps', '/compliance/audits', '/compliance/packages', '/compliance/holds', '/compliance/drivers', '/reports/compliance-gaps']) assert.equal((await crew.get(u)).status, 403, u);
  const lead = await as(t.base, 'lead');
  assert.equal((await lead.get('/compliance')).status, 403);
  assert.equal((await lead.get('/compliance/drivers')).status, 200);
  assert.equal((await lead.get('/compliance/packages')).status, 403);
  const admin = await as(t.base, 'admin');
  const home = await admin.get('/compliance');
  assert.equal(home.status, 200);
  assert.match(home.text, /does not mean the company is legally compliant/i, 'the dashboard never claims the company is compliant');
  assert.doesNotMatch(home.text, /(?<!mean )the company is (fully |legally )?compliant/i);
  assert.equal((await admin.post('/compliance/holds', { scope_kind: 'all', title: 'x', reason: 'x' })).status, 403, 'only Owners place holds');
});

test('suggested regulatory requirements stay off until ownership confirms them', async () => {
  const admin = await as(t.base, 'admin');
  const q = t.db.prepare("SELECT * FROM compliance_requirements WHERE is_suggested = 1 AND check_type = 'driver_item'").get();
  assert.equal(q.status, 'inactive');
  const body = { name: q.name, status: 'active', basis: 'TEST basis entered by ownership', p_item_type_id: JSON.parse(q.params_json).item_type_id };
  assert.equal((await admin.post(`/compliance/requirements/${q.id}`, body)).status, 400, 'confirmation box required');
  assert.equal((await admin.post(`/compliance/requirements/${q.id}`, { ...body, confirm: 1 })).status, 302);
  const after = t.db.prepare('SELECT * FROM compliance_requirements WHERE id = ?').get(q.id);
  assert.equal(after.status, 'active'); assert.ok(after.confirmed_at);
  // switch it back off so the rest of the audit uses only the starter set
  await admin.post(`/compliance/requirements/${q.id}`, { ...body, status: 'inactive' });
});

test('driver file: authorization with open concerns needs review, gaps, exceptions, records, verification and supersession', async () => {
  const admin = await as(t.base, 'admin');
  const owner = await as(t.base, 'owner');
  const uid = userId(t.db, 'crew'); const lic = licenseType();
  assert.equal((await admin.post('/compliance/drivers', { user_id: uid })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM driver_profiles WHERE user_id = ?').get(uid).status, 'pending');
  assert.equal((await admin.post(`/compliance/drivers/${uid}/status`, { status: 'authorized', reason: 'TEST authorization' })).status, 400, 'open concerns block a silent authorization');
  assert.equal((await admin.post(`/compliance/drivers/${uid}/status`, { status: 'authorized', reason: 'TEST authorization after review', override: 1 })).status, 302);
  const hist = t.db.prepare('SELECT * FROM driver_status_history WHERE user_id = ? ORDER BY id DESC').get(uid);
  assert.match(hist.reason, /Recorded with open concerns/);
  assert.throws(() => t.db.prepare('UPDATE driver_status_history SET reason = ? WHERE id = ?').run('x', hist.id), /immutable|cannot/i);

  const gap = C().gaps(t.db).find((g) => g.user_id === uid && g.record === lic.name);
  assert.ok(gap, 'missing license shows as a gap'); assert.equal(gap.status, 'Missing');
  assert.ok(gap.reason && gap.action, 'gap explains why and what to do');

  // documented exception hides it from the open list but keeps it on record; revoking brings it back
  assert.equal((await admin.post('/compliance/exceptions', { gap_key: gap.key, req_id: gap.req_id, kind: 'external', reason: 'TEST: copy held by payroll provider', external_system: 'TEST payroll file' })).status, 302);
  assert.ok(C().gaps(t.db).find((g) => g.key === gap.key).exception);
  assert.ok(!C().dashboard(t.db).open.some((g) => g.key === gap.key));
  const exc = t.db.prepare('SELECT * FROM compliance_exceptions WHERE gap_key = ?').get(gap.key);
  assert.equal((await admin.post(`/compliance/exceptions/${exc.id}/revoke`, { revoke_reason: 'TEST: we keep our own copy' })).status, 302);
  assert.ok(!C().gaps(t.db).find((g) => g.key === gap.key).exception);

  // corrective action from the gap; completed by admin, verified by someone else
  const ca = await admin.post('/compliance/corrective/from-gap', { gap_key: gap.key, req_id: gap.req_id, user_id: uid, issue: `TEST ${gap.record} missing`, required_action: gap.action });
  const caId = idFrom(ca.location);
  assert.equal((await admin.post('/compliance/corrective/from-gap', { gap_key: gap.key })).location, `/compliance/corrective/${caId}`, 'no duplicate corrective action for the same gap');

  const rec = await postMultipart(admin, `/compliance/drivers/${uid}/records`, { item_type_id: lic.id, reference: 'TEST-LIC-0001', issuer: 'TEST', issued_date: plus(-400), expires_date: plus(20) },
    [{ name: 'TEST_license_copy.pdf', type: 'application/pdf', content: '%PDF-1.4 TEST license copy' }]);
  assert.equal(rec.status, 302);
  const r1 = t.db.prepare('SELECT * FROM dq_records WHERE user_id = ? AND item_type_id = ?').get(uid, lic.id);
  assert.equal(C().gaps(t.db).find((g) => g.key === gap.key).status, 'Pending Verification');
  assert.throws(() => t.db.prepare('UPDATE dq_records SET expires_date = ? WHERE id = ?').run(plus(900), r1.id), /locked|cannot|immutable|preserved/i, 'core fields cannot be rewritten');
  assert.throws(() => t.db.prepare('DELETE FROM dq_records WHERE id = ?').run(r1.id), /cannot|deleted/i);
  await owner.post(`/compliance/dq/${r1.id}/verify`, { result: 'verified' });
  assert.ok(!C().gaps(t.db).some((g) => g.key === gap.key), 'verified current license closes the gap');
  assert.ok(C().renewals(t.db, { days: 30 }).some((x) => x.entity_type === 'dq_record' && x.entity_id === r1.id), 'expiring license on the renewal calendar');

  // renewal: a new record supersedes the old one and the renewal history records it
  await postMultipart(admin, `/compliance/drivers/${uid}/records`, { item_type_id: lic.id, reference: 'TEST-LIC-0002', issued_date: plus(10), expires_date: plus(1800) });
  assert.equal(t.db.prepare('SELECT status FROM dq_records WHERE id = ?').get(r1.id).status, 'superseded');
  assert.ok(t.db.prepare("SELECT 1 FROM renewal_completions WHERE entity_type = 'dq_record' AND entity_id = ?").get(r1.id));

  await admin.post(`/compliance/corrective/${caId}/complete`, { note: 'TEST: license collected and recorded', ready: 1 });
  assert.equal(t.db.prepare('SELECT status FROM corrective_actions WHERE id = ?').get(caId).status, 'Awaiting Verification');
  assert.equal((await admin.post(`/compliance/corrective/${caId}/verify`, { note: 'self check' })).status, 403, 'the person who completed it cannot verify it');
  assert.equal((await owner.post(`/compliance/corrective/${caId}/verify`, { note: 'TEST: checked the license copy against the original' })).status, 302);
  assert.equal((await owner.post(`/compliance/corrective/${caId}/close`, {})).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM corrective_actions WHERE id = ?').get(caId).status, 'Closed');
  assert.throws(() => t.db.prepare('DELETE FROM corrective_actions WHERE id = ?').run(caId), /cannot|deleted/i);

  // driver file ZIP
  const zip = await admin.get(`/compliance/drivers/${uid}/file?purpose=TEST%20internal%20audit`);
  assert.equal(zip.status, 200); assert.equal(zip.buf.slice(0, 2).toString(), 'PK');
  // the crew member cannot open the license copy (only their own road test certificate, which they must be given)
  const fid = t.db.prepare("SELECT id FROM files WHERE purpose = 'dq_record' LIMIT 1").get().id;
  assert.equal((await (await as(t.base, 'crew')).get(`/files/${fid}`)).status, 403);
});

test('renewal items: reminders reach the responsible person once per threshold and renewals are recorded', async () => {
  const admin = await as(t.base, 'admin');
  const r = await admin.post('/compliance/renewals/items', { name: 'TEST business license', category: 'Business license', due_date: plus(5), responsible_id: userId(t.db, 'admin') });
  assert.equal(r.status, 302);
  const item = t.db.prepare("SELECT * FROM renewal_items WHERE name = 'TEST business license'").get();
  assert.ok(item);
  const { checkExpirations } = require('../src/expirations');
  checkExpirations(t.app.locals);
  const n = () => t.db.prepare("SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND title LIKE 'REN-%TEST business license%'").get(userId(t.db, 'admin')).c;
  assert.equal(n(), 1);
  checkExpirations(t.app.locals);
  assert.equal(n(), 1, 'not repeated');
  assert.equal((await admin.post(`/compliance/renewals/items/${item.id}/renew`, { new_due: plus(370), note: 'TEST renewed' })).status, 302);
  assert.ok(t.db.prepare("SELECT 1 FROM renewal_completions WHERE entity_type = 'renewal_item' AND entity_id = ?").get(item.id));
});

test('SIMULATED INTERNAL AUDIT: practice case, requested records, one-click package, ZIP contents, immutability and versions', async () => {
  const admin = await as(t.base, 'owner'); // the Owner runs the practice audit (full record access)
  const c = await admin.post('/compliance/audits', { practice: 1, name: 'TEST internal audit', authority: 'Internal (simulated)', received_date: today, deadline: plus(14), period_from: plus(-365), period_to: today,
    requested_docs: 'TEST: driver qualification files\nTEST: vehicle inspection records\nTEST: scope change authorizations', assigned_to: userId(t.db, 'owner') });
  const caseId = idFrom(c.location);
  const cs = t.db.prepare('SELECT * FROM audit_cases WHERE id = ?').get(caseId);
  assert.match(cs.number, /^AUD-P/); assert.match(cs.name, /^PRACTICE: /); assert.equal(cs.practice, 1);
  assert.throws(() => t.db.prepare('UPDATE audit_cases SET practice = 0 WHERE id = ?').run(caseId), /locked|cannot|immutable|preserved/i, 'a practice case can never become a real one');
  const tasks = t.db.prepare('SELECT * FROM audit_case_tasks WHERE case_id = ?').all(caseId);
  assert.equal(tasks.length, 3);
  const page = await admin.get(`/compliance/audits/${caseId}`);
  assert.match(page.text, /PRACTICE/);
  await admin.post(`/compliance/audits/${caseId}/tasks/${tasks[0].id}`, { status: 'Located', note: 'TEST found' });
  await admin.post(`/compliance/audits/${caseId}/correspondence`, { summary: 'TEST: request letter received (simulated)', direction: 'received', corr_date: today });
  assert.equal((await admin.post(`/compliance/audits/${caseId}/submitted`, { submitted_at: today, method: 'email', confirm: 1 })).status, 400, 'practice audits cannot be marked submitted');

  // one-click package covering every category
  const p = await admin.post('/compliance/packages', { case_id: caseId, name: 'TEST internal audit package', categories: '__all', formats: ['pdf', 'xlsx', 'csv'], period_from: plus(-365), period_to: today });
  const pkgId = idFrom(p.location);
  const pkg = t.db.prepare('SELECT * FROM audit_packages WHERE id = ?').get(pkgId);
  assert.match(pkg.number, /^PKG-P/); assert.equal(pkg.practice, 1); assert.equal(pkg.status, 'Draft');
  const preview = await admin.get(`/compliance/packages/${pkgId}`);
  assert.equal(preview.status, 200);
  assert.match(preview.text, /PRACTICE/);
  const allIds = (preview.text.match(/name="all_ids" value="([^"]*)"/) || [])[1] || '';
  const ids = allIds.replace(/&#124;|&amp;#124;/g, '|').split('|').filter(Boolean);
  assert.ok(ids.length > 10, 'preview lists the reports and files that will be included');
  // untick one item without a reason: refused; with a reason: recorded
  const keep = ids.slice(1);
  assert.equal((await admin.post(`/compliance/packages/${pkgId}/generate`, { all_ids: ids.join('|'), keep })).status, 400);
  const g = await admin.post(`/compliance/packages/${pkgId}/generate`, { all_ids: ids.join('|'), keep, exclusion_reason: 'TEST: not requested' });
  assert.equal(g.status, 302);
  const done = t.db.prepare('SELECT * FROM audit_packages WHERE id = ?').get(pkgId);
  assert.equal(done.status, 'Generated'); assert.match(done.zip_sha256, /^[0-9a-f]{64}$/);
  assert.equal(JSON.parse(done.exclusions_json).reason, 'TEST: not requested');

  // download and inspect the ZIP
  const dl = await admin.get(`/compliance/packages/${pkgId}/download`);
  assert.equal(dl.status, 200);
  assert.equal(require('crypto').createHash('sha256').update(dl.buf).digest('hex'), done.zip_sha256, 'stored ZIP matches its recorded checksum');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-pkg-'));
  const zf = path.join(dir, 'p.zip'); fs.writeFileSync(zf, dl.buf);
  const list = execFileSync('unzip', ['-Z1', zf]).toString().split('\n').filter(Boolean);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(list.some((x) => /00_README\.txt$/.test(x)));
  assert.ok(list.some((x) => /SHA256SUMS\.txt$/.test(x)));
  assert.ok(list.some((x) => /00 - Audit Cover Page and Document Index\/.*Cover.*\.pdf$/i.test(x)), 'cover page');
  assert.ok(list.some((x) => /00 - Audit Cover Page and Document Index\/.*Index.*\.(csv|xlsx|pdf)$/i.test(x)), 'master index');
  assert.ok(list.some((x) => /^.*\/17 - Missing or Outstanding Documentation\//.test(x)), 'missing documentation folder');
  for (const f of ['02', '03', '04', '05', '06', '08', '09', '10', '11', '12', '15', '16']) assert.ok(list.some((x) => x.includes(`/${f} - `)), `folder ${f} has records`);
  assert.ok(list.some((x) => /TEST_license_copy\.pdf$/.test(x)), 'original driver qualification upload included');
  assert.ok(!list.some((x) => /message|chat/i.test(x) && /attachment/i.test(x)), 'no private communications pulled in automatically');
  const items = t.db.prepare('SELECT * FROM audit_package_items WHERE package_id = ?').all(pkgId);
  assert.ok(items.length > 20);
  assert.ok(items.every((i) => /^[0-9a-f]{64}$/.test(i.sha256)), 'every file has a checksum in the index');

  // the historical package is locked
  assert.throws(() => t.db.prepare('UPDATE audit_packages SET config_json = ? WHERE id = ?').run('{}', pkgId), /locked|cannot|immutable|preserved/i);
  assert.throws(() => t.db.prepare('DELETE FROM audit_package_items WHERE package_id = ?').run(pkgId), /immutable|cannot/i);
  assert.equal((await admin.post(`/compliance/packages/${pkgId}/generate`, { all_ids: '' })).location, `/compliance/packages/${pkgId}`, 'never regenerated');
  assert.equal((await admin.post(`/compliance/packages/${pkgId}/submitted`, { date: today, note: 'x', confirm: 1 })).status, 400, 'practice packages cannot be submitted');
  for (const fmt of ['xlsx', 'pdf']) assert.equal((await admin.get(`/compliance/packages/${pkgId}/index.${fmt}`)).status, 200);
  assert.equal((await admin.post(`/compliance/packages/${pkgId}/finalize`, {})).status, 302);

  // a corrected version keeps the original
  const nv = await admin.post(`/compliance/packages/${pkgId}/new-version`, {});
  const v2 = t.db.prepare('SELECT * FROM audit_packages WHERE id = ?').get(idFrom(nv.location));
  assert.equal(v2.version, 2); assert.equal(v2.status, 'Draft'); assert.equal(v2.practice, 1);
  const v1 = t.db.prepare('SELECT * FROM audit_packages WHERE id = ?').get(pkgId);
  assert.equal(v1.status, 'Superseded'); assert.equal(v1.zip_sha256, done.zip_sha256);
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM audit_package_items WHERE package_id = ?').get(pkgId).c, items.length);

  // the case history shows everything, and the crew cannot fetch the package file
  const hist = await admin.get(`/reports/audit-case-history?case=${caseId}`);
  assert.match(hist.text, /package/i);
  assert.equal((await (await as(t.base, 'crew')).get(`/files/${done.file_id}`)).status, 403);
  await admin.post(`/compliance/audits/${caseId}/status`, { status: 'Closed', comment: 'TEST practice audit complete' });
});

test('preservation holds block disposal authorizations until released with authorization', async () => {
  const owner = await as(t.base, 'owner');
  assert.equal((await owner.post('/compliance/holds', { scope_kind: 'category', category: 'audit_cases', title: 'TEST hold', reason: 'TEST: simulated litigation notice' })).status, 302);
  const h = t.db.prepare("SELECT * FROM preservation_holds WHERE title = 'TEST hold'").get();
  assert.equal(h.status, 'active');
  const disp = { category: 'audit_cases', records_before: plus(-3650), description: 'TEST closed audit cases', reason: 'TEST', confirm: 1 };
  assert.equal((await owner.post('/compliance/disposals', disp)).status, 409, 'hold blocks disposal');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'disposal.refused_hold'").get());
  assert.throws(() => t.db.prepare('UPDATE preservation_holds SET reason = ? WHERE id = ?').run('x', h.id), /locked|cannot|immutable|preserved/i);
  assert.equal((await owner.post(`/compliance/holds/${h.id}/release`, { reason: 'TEST released' })).status, 400, 'release needs confirmation');
  assert.equal((await owner.post(`/compliance/holds/${h.id}/release`, { reason: 'TEST: matter closed, approved by ownership', confirm: 1 })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM preservation_holds WHERE id = ?').get(h.id).status, 'released');
  assert.equal((await owner.post('/compliance/disposals', disp)).status, 400, 'still needs a retention period set by ownership');
  const rep = await owner.get('/reports/preservation-holds?run=1');
  assert.match(rep.text, /TEST hold/); assert.match(rep.text, /Released/);
});

test('administrators can retrieve records from every module without help: every report and every package category runs', async () => {
  const { REPORTS } = require('../src/reports/definitions');
  const owner = await as(t.base, 'owner');
  const failed = [];
  for (const d of REPORTS.filter((x) => !x.hidden)) {
    const r = await owner.get(`/reports/${d.key}?run=1`);
    if (r.status !== 200) failed.push(`${d.key}: ${r.status}`);
  }
  assert.deepEqual(failed, []);
  const P = require('../src/auditpkg');
  for (const cat of P.CATEGORIES) for (const [, key] of cat.reports || []) assert.ok(REPORTS.some((x) => x.key === key), `package category ${cat.key} uses report ${key}`);
  const csv = await owner.get('/reports/company-compliance-summary/download?format=csv');
  assert.equal(csv.status, 200);
  assert.match(csv.buf.toString(), /Open gaps by requirement|Record status/);
});
