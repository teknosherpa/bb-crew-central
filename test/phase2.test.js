'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

// Multipart POST with the client's CSRF token and optional files.
async function postMultipart(c, url, fields, files = []) {
  const fd = new FormData();
  fd.append('_csrf', c.csrf);
  for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => fd.append(k, String(x)));
  for (const { field = 'files', name, type, content } of files) fd.append(field, new Blob([content], { type }), name);
  return c.req('POST', url, { body: fd });
}
const idFrom = (loc) => Number(loc.match(/\/(\d+)(?:[/?#]|$)/)[1]);

test('company documents: assignment, acknowledgment per version, and revision requires re-acknowledgment', async () => {
  const admin = await as(t.base, 'admin');
  await admin.get('/admin/documents/new');
  const r = await postMultipart(admin, '/admin/documents', {
    title: 'Lifting Safety SOP', category: 'Safety Procedures', body_text: 'Lift with your legs.\n\nAsk for help with anything over 75 lb.', audience_type: 'all', requires_ack: '1', ack_due_days: '7',
  });
  assert.equal(r.status, 302, r.text);
  const docId = idFrom(r.location);
  const crew = await as(t.base, 'crew');
  const list = await crew.get('/documents');
  assert.ok(list.text.includes('Lifting Safety SOP'));
  const page = await crew.get(`/documents/${docId}`);
  assert.ok(page.text.includes('Lift with your legs.'));
  assert.equal((await crew.post(`/documents/${docId}/ack`, { confirm: '1', version: '1' })).status, 302);
  const crewId = userId(t.db, 'crew');
  assert.ok(t.db.prepare('SELECT 1 FROM document_acks WHERE document_id = ? AND user_id = ? AND version = 1').get(docId, crewId));
  // Acknowledgments can't be altered
  assert.throws(() => t.db.prepare('DELETE FROM document_acks WHERE document_id = ?').run(docId), /immutable/);

  await admin.get(`/admin/documents/${docId}`);
  const v2 = await postMultipart(admin, `/admin/documents/${docId}/version`, { body_text: 'Updated: use the dolly for anything over 50 lb.', change_note: 'Lower weight limit', reack: '1' });
  assert.equal(v2.status, 302);
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM document_versions WHERE document_id = ?').get(docId).c, 2);
  const { docAckRows } = require('../src/routes/documents');
  const row = docAckRows(t.db, { document: docId }).find((x) => x.user_id === crewId);
  assert.match(row.ack_status, /Re-acknowledgment required \(acknowledged v1\)/);
  // Versions can't be altered
  assert.throws(() => t.db.prepare('UPDATE document_versions SET change_note = ? WHERE document_id = ?').run('x', docId), /immutable/);
  // Crew can't manage
  for (const url of ['/admin/documents', '/admin/documents/new', `/admin/documents/${docId}`, '/admin/documents/download', '/reports/document-acks']) {
    assert.ok([403, 404].includes((await crew.get(url)).status), url);
  }
});

test('regulatory library: restricted to authorized people, original file name kept in ZIP downloads', async () => {
  const admin = await as(t.base, 'admin');
  await admin.get('/admin/documents/new');
  const pdf = Buffer.from('%PDF-1.4\n% demo insurance certificate\n%%EOF\n');
  const r = await postMultipart(admin, '/admin/documents', {
    title: 'Cargo Insurance Certificate', category: 'Insurance Documentation', issuing_org: 'DEMO Insurer', reference_number: 'POL-123',
    expiration_date: '2030-01-01', audience_type: 'none',
  }, [{ name: 'Cargo COI 2026.pdf', type: 'application/pdf', content: pdf }]);
  assert.equal(r.status, 302, r.text);
  const docId = idFrom(r.location);
  const d = t.db.prepare('SELECT * FROM documents WHERE id = ?').get(docId);
  assert.equal(d.is_regulatory, 1);
  assert.equal(d.verification_status, 'pending');
  const fileId = t.db.prepare('SELECT file_id FROM document_versions WHERE document_id = ?').get(docId).file_id;
  const crew = await as(t.base, 'crew');
  assert.equal((await crew.get(`/documents/${docId}`)).status, 404);
  assert.equal((await crew.get(`/files/${fileId}`)).status, 403);
  const lead = await as(t.base, 'lead');
  assert.equal((await lead.get('/admin/documents')).status, 403);

  await admin.get(`/admin/documents/${docId}`);
  assert.equal((await admin.post(`/admin/documents/${docId}/verify`, { verification_status: 'verified', note: 'Checked against the insurer portal' })).status, 302);
  assert.equal(t.db.prepare('SELECT verification_status FROM documents WHERE id = ?').get(docId).verification_status, 'verified');

  const zip = await admin.get('/admin/documents/download?library=regulatory');
  assert.equal(zip.status, 200);
  assert.match(zip.headers.get('content-type'), /zip/);
  const names = zip.buf.toString('latin1');
  assert.ok(names.includes('v1 (current) - Cargo COI 2026.pdf'), 'original file name preserved');
  assert.ok(names.includes('Insurance Documentation/'), 'grouped in a category folder');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'document.bulk_download'").get());
});

test('forms: build, publish, conditional required questions, duplicate protection, preserved answers and amendments', async () => {
  const admin = await as(t.base, 'admin');
  await admin.get('/admin/forms');
  const created = await admin.post('/admin/forms', { title: 'Daily Truck Walkaround' });
  const formId = idFrom(created.location);
  await admin.get(`/admin/forms/${formId}`);
  await admin.post(`/admin/forms/${formId}/fields`, { type: 'yes_no', label: 'Tires OK?' });
  await admin.post(`/admin/forms/${formId}/fields`, { type: 'long_text', label: 'Describe the tire problem' });
  await admin.post(`/admin/forms/${formId}/fields`, { type: 'signature', label: 'Signature' });
  await admin.post(`/admin/forms/${formId}/fields/f1`, { label: 'Tires OK?', required: '1' });
  await admin.post(`/admin/forms/${formId}/fields/f2`, { label: 'Describe the tire problem', required: '1', show_field: 'f1', show_equals: 'No' });
  await admin.post(`/admin/forms/${formId}/fields/f3`, { label: 'Signature', required: '1' });
  await admin.post(`/admin/forms/${formId}/settings`, { title: 'Daily Truck Walkaround', recurrence: 'daily', audience_type: 'all' });
  assert.equal((await admin.post(`/admin/forms/${formId}/publish`, {})).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM forms WHERE id = ?').get(formId).status, 'active');

  const crew = await as(t.base, 'crew');
  const page = await crew.get(`/forms/${formId}`);
  assert.ok(page.text.includes('data-show-field="a_f1"'));
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
  // "No" makes the follow-up question required
  const bad = await postMultipart(crew, `/forms/${formId}`, { client_token: 'tok-bad', version: '1', event_date: today, a_f1: 'No', a_f3: 'DEMO Crew Member' });
  assert.equal(bad.status, 302);
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM form_submissions WHERE form_id = ?').get(formId).c, 0);
  // "Yes" hides it; a hidden answer is discarded
  const ok = await postMultipart(crew, `/forms/${formId}`, { client_token: 'tok-1', version: '1', event_date: today, a_f1: 'Yes', a_f2: 'ignored', a_f3: 'DEMO Crew Member' });
  assert.equal(ok.status, 302);
  const again = await postMultipart(crew, `/forms/${formId}`, { client_token: 'tok-1', version: '1', event_date: today, a_f1: 'Yes', a_f3: 'DEMO Crew Member' });
  assert.equal(again.location, ok.location, 'a double-tap returns the same submission');
  const subs = t.db.prepare('SELECT * FROM form_submissions WHERE form_id = ?').all(formId);
  assert.equal(subs.length, 1);
  const answers = JSON.parse(subs[0].answers_json);
  assert.deepEqual(answers, { f1: 'Yes', f3: 'DEMO Crew Member' });
  assert.equal(subs[0].period_key, today);
  assert.throws(() => t.db.prepare('UPDATE form_submissions SET answers_json = ? WHERE id = ?').run('{"f1":"No"}', subs[0].id), /amendment/);

  // Another crew member can't see it; the submitter can correct it, and the original stays
  const junk = await as(t.base, 'junk');
  assert.equal((await junk.get(`/forms/submissions/${subs[0].id}`)).status, 404);
  await crew.get(`/forms/submissions/${subs[0].id}`);
  assert.equal((await crew.post(`/forms/submissions/${subs[0].id}/amend`, { field: 'f1', value: 'No', reason: 'Tapped the wrong answer' })).status, 302);
  assert.equal(JSON.parse(t.db.prepare('SELECT answers_json FROM form_submissions WHERE id = ?').get(subs[0].id).answers_json).f1, 'Yes');
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM form_amendments WHERE submission_id = ?').get(subs[0].id).c, 1);

  // Completion report shows who is missing today
  const rep = await admin.get(`/reports/form-completion?run=1&form=${formId}&from=${today}&to=${today}`);
  assert.equal(rep.status, 200);
  assert.ok(rep.text.includes('Missing'));
  // Crew can't build forms
  assert.equal((await crew.get('/admin/forms')).status, 403);
});

test('forms needing approval create a request; managers review only their location; decisions update the submission', async () => {
  const admin = await as(t.base, 'admin');
  await admin.get('/admin/forms');
  const formId = idFrom((await admin.post('/admin/forms', { title: 'Equipment Purchase Request' })).location);
  await admin.get(`/admin/forms/${formId}`);
  await admin.post(`/admin/forms/${formId}/fields`, { type: 'short_text', label: 'What do you need?' });
  await admin.post(`/admin/forms/${formId}/settings`, { title: 'Equipment Purchase Request', recurrence: 'none', requires_approval: '1', audience_type: 'all' });
  await admin.post(`/admin/forms/${formId}/publish`, {});

  const crew = await as(t.base, 'crew'); // Oak Harbor
  await crew.get(`/forms/${formId}`);
  await postMultipart(crew, `/forms/${formId}`, { client_token: 'tok-appr', version: '1', a_f1: 'New moving blankets' });
  const sub = t.db.prepare('SELECT * FROM form_submissions WHERE form_id = ?').get(formId);
  assert.equal(sub.approval_status, 'pending');
  assert.ok(sub.request_id);
  const rq = t.db.prepare('SELECT * FROM requests WHERE id = ?').get(sub.request_id);
  assert.equal(rq.source_type, 'form_submission');

  const lead = await as(t.base, 'lead'); // Oak Harbor manager
  const view = await lead.get(`/requests/${rq.id}`);
  assert.equal(view.status, 200);
  assert.ok(view.text.includes('New moving blankets'));
  assert.equal((await lead.post(`/requests/${rq.id}/status`, { status: 'Denied' })).status, 400, 'denial needs a reason');
  assert.equal((await lead.post(`/requests/${rq.id}/status`, { status: 'Approved', comment: 'Order 2 dozen' })).status, 302);
  assert.equal(t.db.prepare('SELECT approval_status FROM form_submissions WHERE id = ?').get(sub.id).approval_status, 'approved');
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'request' AND title LIKE '%Approved%'").get(userId(t.db, 'crew')));
  assert.throws(() => t.db.prepare('DELETE FROM request_events WHERE request_id = ?').run(rq.id), /immutable/);

  // A Freeland request is not visible to the Oak Harbor manager
  const junk = await as(t.base, 'junk');
  await junk.get('/requests/new');
  const jr = await junk.post('/requests', { title: 'Need a new hand truck', category: 'Equipment or Supplies', priority: 'Routine', comment: 'Wheel is cracked' });
  const jrId = idFrom(jr.location);
  assert.equal((await lead.get(`/requests/${jrId}`)).status, 404);
  assert.equal((await crew.get(`/requests/${jrId}`)).status, 404);
  assert.equal((await lead.post(`/requests/${jrId}/status`, { status: 'Approved', comment: 'x' })).status, 404);
  // Reviewers can't approve their own requests
  await lead.get('/requests/new');
  const own = idFrom((await lead.post('/requests', { title: 'Lead own request', category: 'Other', priority: 'Routine' })).location);
  assert.equal((await lead.post(`/requests/${own}/status`, { status: 'Approved', comment: 'self' })).status, 403);
});

test('expiration reminders are sent once per threshold to the renewal owner', () => {
  const { checkExpirations } = require('../src/expirations');
  const adminId = userId(t.db, 'admin');
  const exp = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
  const now = new Date().toISOString();
  const id = t.db.prepare(`INSERT INTO documents (number, title, category, is_regulatory, expiration_date, reminder_days, renewal_owner_id, created_by, created_at, updated_at)
    VALUES ('DOC-9001', 'Vehicle Registration TEST', 'Vehicle Registration', 1, ?, '30,14,7', ?, ?, ?, ?)`).run(exp, adminId, adminId, now, now).lastInsertRowid;
  t.db.prepare("INSERT INTO document_versions (document_id, version, body_text, uploaded_by, created_at) VALUES (?, 1, 'test', ?, ?)").run(id, adminId, now);
  const before = t.db.prepare("SELECT COUNT(*) c FROM notifications WHERE kind = 'expiration' AND user_id = ?").get(adminId).c;
  assert.equal(checkExpirations(t.app.locals), 1);
  assert.equal(checkExpirations(t.app.locals), 0, 'no duplicate reminders');
  assert.equal(t.db.prepare("SELECT COUNT(*) c FROM notifications WHERE kind = 'expiration' AND user_id = ?").get(adminId).c, before + 1);
});

test('email: notifications are queued per preference, urgent mail always goes, and the outbox sends through the transport', async () => {
  const { makeEmail } = require('../src/email');
  const { makeServices } = require('../src/services');
  const sent = [];
  const email = makeEmail(t.db, { transport: { sendMail: async (m) => { sent.push(m); } } });
  const svc = makeServices(t.db, t.app.locals.audit, email);
  const crewId = userId(t.db, 'crew'); const junkId = userId(t.db, 'junk');
  t.db.prepare("UPDATE settings SET value = '0' WHERE key IN ('quiet_hours_start','quiet_hours_end')").run(); // no quiet hours for the test
  t.db.prepare("INSERT OR REPLACE INTO notification_prefs (user_id, email_level, updated_at) VALUES (?, 'urgent_only', ?)").run(junkId, new Date().toISOString());
  svc.notify([crewId, junkId], { kind: 'document', title: 'New document: TEST' });
  svc.notify([junkId], { kind: 'announcement', title: 'Critical TEST', priority: 'urgent' });
  await email.processOutbox();
  const to = sent.map((m) => `${m.to}|${m.subject}`);
  assert.ok(to.includes('crew@demo.crewcentral.test|New document: TEST'));
  assert.ok(!to.includes('junk@demo.crewcentral.test|New document: TEST'), 'respects urgent-only preference');
  assert.ok(to.includes('junk@demo.crewcentral.test|URGENT: Critical TEST'));
  assert.equal(t.db.prepare("SELECT COUNT(*) c FROM email_outbox WHERE status = 'queued'").get().c, 0);
});

test('record retention is Owner-only, requires a reason, and is audited', async () => {
  const admin = await as(t.base, 'admin');
  assert.equal((await admin.get('/admin/retention')).status, 403);
  assert.equal((await admin.get('/reports/retention-summary')).status, 403);
  const owner = await as(t.base, 'owner');
  const page = await owner.get('/admin/retention');
  assert.ok(page.text.includes('Nothing is ever deleted automatically'));
  assert.equal((await owner.post('/admin/retention', { u_audit_logs: 'indefinite' })).status, 400);
  assert.equal((await owner.post('/admin/retention', { u_audit_logs: 'indefinite', r_audit_logs: 'Ownership decision', reason: 'Keep the audit trail' })).status, 302);
  assert.equal(t.db.prepare("SELECT period_unit FROM retention_policies WHERE category = 'audit_logs'").get().period_unit, 'indefinite');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'retention.changed'").get());
});

test('employees can update their email preference and see Phase 2 pages', async () => {
  const crew = await as(t.base, 'crew');
  for (const url of ['/forms', '/documents', '/requests', '/requests/new']) assert.equal((await crew.get(url)).status, 200, url);
  assert.equal((await crew.post('/profile/notifications', { email_level: 'all' })).status, 302);
  assert.equal(t.db.prepare('SELECT email_level FROM notification_prefs WHERE user_id = ?').get(userId(t.db, 'crew')).email_level, 'all');
  for (const url of ['/admin/forms', '/admin/retention', '/admin/settings']) assert.ok([403, 404].includes((await crew.get(url)).status), url);
});
