'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');
const { pacificToday } = require('../src/util');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

const idFrom = (loc) => Number(loc.match(/\/(\d+)(?:[/?#]|$)/)[1]);
const tokenOf = (text) => text.match(/name="client_token" value="([^"]+)"/)[1];
const oak = () => t.db.prepare("SELECT id FROM locations WHERE name LIKE 'Oak%'").get().id;
const today = pacificToday();
const plus = (n) => new Date(Date.parse(`${today}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
async function postMultipart(c, url, fields, files = []) {
  const fd = new FormData();
  fd.append('_csrf', c.csrf);
  for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => fd.append(k, String(x)));
  for (const { field = 'files', name, type, content } of files) fd.append(field, new Blob([content], { type }), name);
  return c.req('POST', url, { body: fd });
}
const QUIZ = 'What do you do before lifting?\n- Lift fast\n* Plan the lift and get help if needed\n\nWhere do floor runners go?\n* On the walking path\n- In the truck';

test('training: starter outlines cannot be published, regulatory courses need approval, versions are immutable', async () => {
  const admin = await as(t.base, 'admin');
  const starter = t.db.prepare("SELECT * FROM courses WHERE title = 'Safety Training'").get();
  assert.equal(starter.status, 'draft');
  assert.equal((await admin.post(`/admin/training/courses/${starter.id}/publish`, { change_note: 'x' })).status, 400, 'placeholders block publishing');
  const reg = t.db.prepare('SELECT * FROM courses WHERE regulatory = 1').get();
  await admin.post(`/admin/training/courses/${reg.id}`, { title: reg.title, program: reg.program, draft_content: '## UTC basics\nDEMO verified content', pass_pct: 80, requires_ack: 1, regulatory: 1 });
  assert.equal((await admin.post(`/admin/training/courses/${reg.id}/publish`, { approve: 1 })).status, 403, 'admin lacks the regulatory approval permission');
  assert.equal((await admin.post(`/admin/training/courses/${reg.id}/request-approval`, {})).status, 302);
  const ownerId = userId(t.db, 'owner');
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title LIKE 'Regulatory training needs approval%'").get(ownerId));
  const owner = await as(t.base, 'owner');
  assert.equal((await owner.post(`/admin/training/courses/${reg.id}/publish`, {})).status, 403, 'approval box required');
  assert.equal((await owner.post(`/admin/training/courses/${reg.id}/publish`, { approve: 1 })).status, 302);
  const v = t.db.prepare('SELECT * FROM course_versions WHERE course_id = ?').get(reg.id);
  assert.equal(v.approved_by, ownerId);
  assert.throws(() => t.db.prepare('UPDATE course_versions SET content = ? WHERE id = ?').run('changed', v.id), /immutable/);
  assert.throws(() => t.db.prepare('DELETE FROM courses WHERE id = ?').run(reg.id), /cannot be deleted/);
});

test('training: assign by location, quiz attempts, completion, supervisor verification, retake on new version, in-person record', async () => {
  const admin = await as(t.base, 'admin');
  await admin.get('/admin/training/courses/new');
  const r = await admin.post('/admin/training/courses', { title: 'DEMO Lifting Basics', program: 'Professional Moving' });
  const cid = idFrom(r.location);
  await admin.post(`/admin/training/courses/${cid}`, { title: 'DEMO Lifting Basics', program: 'Professional Moving', draft_content: '## Lifting\nBend your knees. (DEMO)', draft_quiz: QUIZ, pass_pct: 100, requires_ack: 1, requires_verification: 1, valid_months: 12, draft_ack: 'I understand (DEMO).' });
  const up = await postMultipart(admin, `/admin/training/courses/${cid}/files`, {}, [{ name: 'demo.pdf', type: 'application/pdf', content: '%PDF-1.4 demo' }]);
  assert.equal(up.status, 302);
  assert.equal((await admin.post(`/admin/training/courses/${cid}/publish`, {})).status, 302);
  assert.equal((await admin.post(`/admin/training/courses/${cid}/rules`, { kind: 'location', location_id: oak(), due_days: 7 })).status, 302);
  const crewId = userId(t.db, 'crew');
  assert.ok(t.db.prepare('SELECT 1 FROM training_enrollments WHERE course_id = ? AND user_id = ?').get(cid, crewId), 'Oak Harbor crew enrolled');
  assert.ok(!t.db.prepare('SELECT 1 FROM training_enrollments WHERE course_id = ? AND user_id = ?').get(cid, userId(t.db, 'junk')), 'Freeland crew not enrolled');
  const crew = await as(t.base, 'crew');
  const home = await crew.get('/training');
  assert.match(home.text, /DEMO Lifting Basics/);
  const page = await crew.get(`/training/courses/${cid}`);
  assert.equal(page.status, 200);
  const fileId = t.db.prepare("SELECT id FROM files WHERE purpose = 'course_material' AND entity_id = ?").get(cid).id;
  assert.equal((await crew.get(`/files/${fileId}`)).status, 200, 'published course materials are visible to employees');
  // Wrong answer: attempt kept, no completion
  assert.equal((await crew.post(`/training/courses/${cid}/complete`, { version: 1, q0: 0, q1: 0, ack: 1 })).status, 302);
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM training_completions WHERE course_id = ? AND user_id = ?').get(cid, crewId).c, 0);
  assert.equal(t.db.prepare('SELECT passed FROM quiz_attempts WHERE course_id = ? AND user_id = ?').get(cid, crewId).passed, 0);
  assert.equal((await crew.post(`/training/courses/${cid}/complete`, { version: 1, q0: 1, q1: 0 })).status, 400, 'acknowledgment required');
  assert.equal((await crew.post(`/training/courses/${cid}/complete`, { version: 1, q0: 1, q1: 0, ack: 1 })).status, 302);
  const comp = t.db.prepare('SELECT * FROM training_completions WHERE course_id = ? AND user_id = ?').get(cid, crewId);
  assert.equal(comp.quiz_score, 100); assert.ok(comp.expires_on > today); assert.equal(comp.ack_text, 'I understand (DEMO).');
  const T = require('../src/training');
  assert.equal(T.status(t.db, cid, crewId).state, 'Awaiting verification');
  // Crew can't verify; lead (same location) can; nobody verifies themselves
  assert.ok([403, 404].includes((await crew.post(`/admin/training/completions/${comp.id}/verify`, { result: 'Verified' })).status));
  const lead = await as(t.base, 'lead');
  assert.match((await lead.get('/admin/training/verify')).text, /DEMO Lifting Basics/);
  assert.equal((await lead.post(`/admin/training/completions/${comp.id}/verify`, { result: 'Verified', method: 'Observed on a job', notes: 'DEMO' })).status, 302);
  assert.equal(T.status(t.db, cid, crewId).state, 'Completed');
  assert.throws(() => t.db.prepare('DELETE FROM training_completions WHERE id = ?').run(comp.id), /immutable/);
  assert.throws(() => t.db.prepare('UPDATE training_verifications SET result = ?').run('Needs more practice'), /immutable/);
  // New version that requires a retake
  await admin.post(`/admin/training/courses/${cid}`, { title: 'DEMO Lifting Basics', program: 'Professional Moving', draft_content: '## Lifting\nBend your knees and keep it close. (DEMO v2)', draft_quiz: QUIZ, pass_pct: 100, requires_ack: 1, requires_verification: 1, valid_months: 12 });
  assert.equal((await admin.post(`/admin/training/courses/${cid}/publish`, {})).status, 400, 'change note required');
  assert.equal((await admin.post(`/admin/training/courses/${cid}/publish`, { change_note: 'Added detail', retrain: 1 })).status, 302);
  assert.equal(T.status(t.db, cid, crewId).done, false, 'retake required after a retrain version');
  assert.equal((await crew.post(`/training/courses/${cid}/complete`, { version: 1, q0: 1, q1: 0, ack: 1 })).status, 302, 'stale version redirects');
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM training_completions WHERE course_id = ? AND user_id = ?').get(cid, crewId).c, 1);
  assert.match((await admin.get(`/admin/training/courses/${cid}/v/1`)).text, /DEMO\)/);
  // In-person record for the junk crew member (admin is company-wide)
  const junkId = userId(t.db, 'junk');
  assert.equal((await admin.post(`/admin/training/courses/${cid}/record`, { user_ids: junkId, date: plus(1), instructor: 'DEMO' })).status, 400, 'future date refused');
  assert.equal((await admin.post(`/admin/training/courses/${cid}/record`, { user_ids: junkId, date: today, instructor: 'DEMO Trainer' })).status, 302);
  assert.equal(t.db.prepare('SELECT method FROM training_completions WHERE course_id = ? AND user_id = ?').get(cid, junkId).method, 'In-person training');
  // Crew can't reach management pages
  for (const url of ['/admin/training', `/admin/training/courses/${cid}`, '/admin/certifications', '/admin/training/onboarding', '/reports/training-history', '/admin/rewards', '/admin/feedback', '/admin/messages']) assert.ok([403, 404].includes((await crew.get(url)).status), url);
});

test('onboarding, certifications, expiration reminders and the employee training file', async () => {
  const admin = await as(t.base, 'admin');
  const crewId = userId(t.db, 'crew');
  assert.equal((await admin.post('/admin/training/onboarding/start', { user_id: crewId })).status, 302);
  const crew = await as(t.base, 'crew');
  assert.match((await crew.get('/training')).text, /New Employee Onboarding/);
  const empItem = t.db.prepare("SELECT * FROM onboarding_items WHERE owner = 'employee' AND course_id IS NULL ORDER BY sort").get();
  const mgrItem = t.db.prepare("SELECT * FROM onboarding_items WHERE owner = 'manager' ORDER BY sort").get();
  assert.equal((await crew.post(`/training/onboarding/${mgrItem.id}/done`, {})).status, 400, 'employees cannot check manager items');
  assert.equal((await crew.post(`/training/onboarding/${empItem.id}/done`, {})).status, 302);
  assert.equal((await admin.post(`/admin/training/onboarding/${crewId}/items/${mgrItem.id}`, { note: 'DEMO boots issued' })).status, 302);
  const st = require('../src/training').onboardingState(t.db, crewId);
  assert.equal(st.n, 2);
  assert.throws(() => t.db.prepare('DELETE FROM onboarding_done WHERE user_id = ?').run(crewId), /immutable/);
  // Certification expiring soon
  const r = await postMultipart(admin, '/admin/certifications', { user_id: crewId, name: 'DEMO First Aid', issuer: 'DEMO Org', issued_date: plus(-700), expires_date: plus(10), verified: 1 }, [{ name: 'cert.pdf', type: 'application/pdf', content: '%PDF-1.4 cert' }]);
  assert.equal(r.status, 302);
  const cert = t.db.prepare("SELECT * FROM certifications WHERE name = 'DEMO First Aid'").get();
  assert.equal(cert.verified_by, userId(t.db, 'admin'));
  assert.throws(() => t.db.prepare('UPDATE certifications SET expires_date = ? WHERE id = ?').run(plus(400), cert.id), /preserved/);
  const certFile = t.db.prepare("SELECT id FROM files WHERE purpose = 'certification' AND entity_id = ?").get(cert.id).id;
  assert.equal((await crew.get(`/files/${certFile}`)).status, 200);
  assert.ok([403, 404].includes((await (await as(t.base, 'junk')).get(`/files/${certFile}`)).status));
  const { checkExpirations } = require('../src/expirations');
  checkExpirations(t.app.locals);
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title LIKE 'Certification DEMO First Aid expires in 10 days%'").get(crewId));
  const n1 = t.db.prepare('SELECT COUNT(*) c FROM notifications').get().c; checkExpirations(t.app.locals);
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM notifications').get().c, n1, 'each reminder is sent once');
  // Renewal: mark the old one replaced (never deleted)
  assert.equal((await admin.post(`/admin/certifications/${cert.id}/status`, { status: 'superseded', reason: 'DEMO renewed' })).status, 302);
  assert.throws(() => t.db.prepare('DELETE FROM certifications WHERE id = ?').run(cert.id), /cannot be deleted/);
  // Training file ZIP
  const form = await admin.get(`/admin/employees/${crewId}/training-file`);
  assert.match(form.text, /Purpose/);
  const zip = await admin.get(`/admin/employees/${crewId}/training-file?purpose=${encodeURIComponent('DEMO audit')}`);
  assert.equal(zip.status, 200); assert.equal(zip.buf.subarray(0, 2).toString(), 'PK');
  const txt = zip.buf.toString('latin1');
  assert.match(txt, /00_README\.txt/); assert.match(txt, /Certificates\//); assert.match(txt, /Course material/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'training.file.downloaded' AND reason = 'DEMO audit'").get());
  assert.ok([403, 404].includes((await crew.get(`/admin/employees/${crewId}/training-file?purpose=x`)).status));
});

test('messaging: channels, posting rules, mentions, private messages stay private, moderation and logged exports', async () => {
  const crew = await as(t.base, 'crew'); const lead = await as(t.base, 'lead'); const admin = await as(t.base, 'admin'); const junk = await as(t.base, 'junk');
  const list = await crew.get('/messages');
  assert.match(list.text, /Company Announcements/); assert.match(list.text, /Oak Harbor Crew/); assert.doesNotMatch(list.text, /Freeland Crew/);
  const ann = t.db.prepare("SELECT id FROM channels WHERE name = 'Company Announcements'").get().id;
  const oakCh = t.db.prepare("SELECT id FROM channels WHERE name = 'Oak Harbor Crew'").get().id;
  const frCh = t.db.prepare("SELECT id FROM channels WHERE name = 'Freeland Crew'").get().id;
  assert.equal((await crew.get(`/messages/${frCh}`)).status, 404, 'not a member of another location');
  assert.equal((await crew.post(`/messages/${ann}`, { body: 'hi' })).status, 403, 'crew cannot post in management-only channel');
  const page = await crew.get(`/messages/${oakCh}`);
  const leadName = t.db.prepare('SELECT legal_name FROM users WHERE id = ?').get(userId(t.db, 'lead')).legal_name.split(' ')[0];
  const r = await crew.post(`/messages/${oakCh}`, { client_token: tokenOf(page.text), body: `Truck 2 is loaded @${leadName} (DEMO)`, urgent: 1 });
  assert.equal(r.status, 302);
  const msg = t.db.prepare('SELECT * FROM messages WHERE channel_id = ? ORDER BY id DESC').get(oakCh);
  assert.equal(msg.urgent, 0, 'crew cannot send urgent');
  assert.ok(t.db.prepare('SELECT 1 FROM message_mentions WHERE message_id = ? AND user_id = ?').get(msg.id, userId(t.db, 'lead')));
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title LIKE '%mentioned you%'").get(userId(t.db, 'lead')));
  assert.equal((await crew.post(`/messages/${oakCh}`, { client_token: tokenOf(page.text), body: 'dup' })).status, 302);
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM messages WHERE channel_id = ?').get(oakCh).c, 1, 'double submit ignored');
  assert.ok(require('../src/routes/messages').unreadTotal(t.db, userId(t.db, 'lead')) >= 1);
  await lead.get(`/messages/${oakCh}`);
  assert.equal(require('../src/routes/messages').unreadTotal(t.db, userId(t.db, 'lead')), 0, 'opening marks read');
  // Lead can send urgent; everyone gets an urgent notification
  const lp = await lead.get(`/messages/${oakCh}`);
  await lead.post(`/messages/${oakCh}`, { client_token: tokenOf(lp.text), body: 'DEMO urgent: road closed on Hwy 20', urgent: 1, reply_to: msg.id });
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND priority = 'urgent' AND title LIKE 'URGENT message%'").get(userId(t.db, 'crew')));
  // Search finds my messages only
  assert.match((await crew.get('/messages/search?q=Truck')).text, /Truck 2 is loaded/);
  assert.doesNotMatch((await junk.get('/messages/search?q=Truck')).text, /Truck 2 is loaded/);
  // Private conversation between crew and junk
  const dm = await crew.post('/messages/direct', { user_id: userId(t.db, 'junk') });
  const dmId = idFrom(dm.location);
  const dp = await crew.get(`/messages/${dmId}`);
  await crew.post(`/messages/${dmId}`, { client_token: tokenOf(dp.text), body: 'DEMO private note' });
  assert.match((await junk.get(`/messages/${dmId}`)).text, /DEMO private note/);
  assert.equal((await admin.get(`/messages/${dmId}`)).status, 404, 'moderators cannot read private conversations');
  assert.equal((await lead.get(`/messages/${dmId}`)).status, 404);
  // Moderation keeps the original
  assert.equal((await admin.post(`/messages/m/${msg.id}/remove`, {})).status, 400, 'reason required');
  assert.equal((await admin.post(`/messages/m/${msg.id}/remove`, { reason: 'DEMO moderation' })).status, 302);
  assert.doesNotMatch((await crew.get(`/messages/${oakCh}`)).text, /Truck 2 is loaded/);
  assert.equal(t.db.prepare('SELECT body FROM messages WHERE id = ?').get(msg.id).body.includes('Truck 2'), true);
  assert.throws(() => t.db.prepare('DELETE FROM messages WHERE id = ?').run(msg.id), /cannot be deleted/);
  assert.throws(() => t.db.prepare('UPDATE messages SET body = ? WHERE id = ?').run('x', msg.id), /preserved/);
  // Exports: owner only by default, with purpose, logged; hidden report not reachable directly
  assert.ok([403, 404].includes((await admin.get('/admin/messages/export')).status));
  const owner = await as(t.base, 'owner');
  assert.equal((await owner.post('/admin/messages/export', { channel: dmId, purpose: 'Legal matter', detail: 'DEMO' })).status, 400, 'policy confirmation required');
  const zip = await owner.post('/admin/messages/export', { channel: dmId, purpose: 'Legal matter', detail: 'DEMO case 1', confirm: 1 });
  assert.equal(zip.status, 200); assert.equal(zip.buf.subarray(0, 2).toString(), 'PK');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'messages.private_export' AND reason = 'Legal matter: DEMO case 1'").get());
  assert.equal((await owner.get(`/reports/message-history?channel=${dmId}&run=1`)).status, 404);
  // Admin creates a members-only channel; membership managed by hand
  const c = await admin.post('/admin/messages', { name: 'DEMO Packing Team', membership: 'members' });
  const chId = idFrom(c.location);
  await admin.post(`/admin/messages/${chId}/members`, { user_ids: userId(t.db, 'junk') });
  assert.equal((await junk.get(`/messages/${chId}`)).status, 200);
  assert.equal((await crew.get(`/messages/${chId}`)).status, 404);
});

test('crew rewards: awards, ledger, redemptions, nominations, badges and safeguards', async () => {
  const admin = await as(t.base, 'admin'); const crew = await as(t.base, 'crew'); const junk = await as(t.base, 'junk');
  const crewId = userId(t.db, 'crew'); const junkId = userId(t.db, 'junk'); const adminId = userId(t.db, 'admin');
  const R = require('../src/routes/rewards');
  const start = R.balance(t.db, crewId); // includes automatic training points from the earlier test
  assert.equal((await admin.post('/admin/rewards/award', { user_ids: adminId, category: 'Leadership', reason: 'me' })).status, 400, 'no self-awards');
  assert.equal((await admin.post('/admin/rewards/award', { user_ids: [crewId, junkId], category: 'Outstanding teamwork', reason: 'DEMO great teamwork on a 3-floor move', share: 1 })).status, 302);
  assert.equal(R.balance(t.db, crewId), start + 25);
  assert.ok(t.db.prepare("SELECT 1 FROM messages m JOIN channels c ON c.id = m.channel_id WHERE c.name = 'Employee Recognition' AND m.body LIKE '%DEMO great teamwork%'").get());
  // Catalog and redemption
  await postMultipart(admin, '/admin/rewards/catalog', { name: 'DEMO Hat', points: 20, cost: '12.50', quantity: 1 });
  const hat = t.db.prepare("SELECT * FROM rewards WHERE name = 'DEMO Hat'").get();
  await postMultipart(admin, '/admin/rewards/catalog', { name: 'DEMO Jacket', points: 500 });
  const jacket = t.db.prepare("SELECT * FROM rewards WHERE name = 'DEMO Jacket'").get();
  const rp = await crew.get('/rewards');
  assert.match(rp.text, /DEMO Hat/);
  assert.equal((await crew.post(`/rewards/redeem/${jacket.id}`, { client_token: 'a1' })).status, 400, 'not enough points');
  assert.equal((await crew.post(`/rewards/redeem/${hat.id}`, { client_token: 'a2', note: 'Size L' })).status, 302);
  assert.equal((await crew.post(`/rewards/redeem/${hat.id}`, { client_token: 'a3' })).status, 400, 'held points count against the balance');
  const red = t.db.prepare('SELECT * FROM redemptions WHERE user_id = ?').get(crewId);
  assert.equal((await crew.post(`/admin/rewards/redemptions/${red.id}/decide`, { action: 'approve' })).status, 403);
  assert.equal((await admin.post(`/admin/rewards/redemptions/${red.id}/decide`, { action: 'approve' })).status, 302);
  assert.equal(R.balance(t.db, crewId), start + 5);
  assert.equal(t.db.prepare('SELECT quantity FROM rewards WHERE id = ?').get(hat.id).quantity, 0);
  assert.equal((await admin.post(`/admin/rewards/redemptions/${red.id}/decide`, { action: 'fulfill', cost: '12.50' })).status, 302);
  assert.equal(t.db.prepare('SELECT cost_cents FROM redemptions WHERE id = ?').get(red.id).cost_cents, 1250);
  assert.throws(() => t.db.prepare('DELETE FROM points_ledger WHERE user_id = ?').run(crewId), /immutable/);
  assert.throws(() => t.db.prepare('UPDATE recognitions SET points = 999').run(), /immutable/);
  // Adjustments can't go negative
  assert.equal((await admin.post('/admin/rewards/adjust', { user_id: crewId, delta: -50, reason: 'DEMO' })).status, 400);
  assert.equal((await admin.post('/admin/rewards/adjust', { user_id: crewId, delta: 10, reason: 'DEMO correction' })).status, 302);
  // Nomination by a coworker
  const np = await crew.get('/rewards/nominate');
  assert.equal((await crew.post('/rewards/nominate', { client_token: tokenOf(np.text), nominee_id: crewId, category: 'Leadership', reason: 'me' })).status, 400, 'no self-nomination');
  assert.equal((await crew.post('/rewards/nominate', { client_token: tokenOf(np.text), nominee_id: junkId, category: 'Safe working practices', reason: 'DEMO spotted a loose strap' })).status, 302);
  const nom = t.db.prepare('SELECT * FROM nominations WHERE nominee_id = ?').get(junkId);
  assert.equal((await admin.post(`/admin/rewards/nominations/${nom.id}/decide`, { action: 'decline' })).status, 400, 'note required to decline');
  assert.equal((await admin.post(`/admin/rewards/nominations/${nom.id}/decide`, { action: 'approve' })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM nominations WHERE id = ?').get(nom.id).status, 'Approved');
  // Badge
  const badge = t.db.prepare("SELECT id FROM badges WHERE name = 'Safety Champion'").get().id;
  assert.equal((await admin.post('/admin/rewards/badges/award', { user_id: junkId, badge_id: badge, reason: 'DEMO' })).status, 302);
  assert.equal((await admin.post('/admin/rewards/badges/award', { user_id: junkId, badge_id: badge, reason: 'DEMO' })).status, 400, 'once per badge');
  assert.match((await junk.get('/rewards')).text, /Safety Champion/);
  // Reports
  const { REPORTS } = require('../src/reports/definitions');
  const user = { id: adminId, permissions: new Set(['rewards.manage', 'employees.view']) };
  const safety = REPORTS.find((x) => x.key === 'safety-recognition').run({ db: t.db, f: {}, user });
  assert.ok(safety.rows.some((x) => /Safe working practices/.test(x.type)) && safety.rows.some((x) => /Safety Champion/.test(x.type)));
  const exp = REPORTS.find((x) => x.key === 'rewards-expense').run({ db: t.db, f: {}, user });
  assert.equal(exp.summary.find(([k]) => k === 'Total cost')[1], '$12.50');
});

test('customer feedback: manual entry with source, management verification, leaderboard and locked competition results', async () => {
  const admin = await as(t.base, 'admin'); const crew = await as(t.base, 'crew');
  const crewId = userId(t.db, 'crew'); const R = require('../src/routes/rewards');
  assert.equal((await admin.post('/admin/feedback', { source: 'Google Business Profile', received_date: today, excerpt: 'DEMO great crew' })).status, 400, 'reference required');
  assert.equal((await admin.post('/admin/feedback', { source: 'Google Business Profile', source_ref: 'https://example.com/review/demo', received_date: today, excerpt: 'DEMO they were careful with our piano', customer_label: 'DEMO J.', user_ids: crewId, location_id: oak() })).status, 302);
  const fb = t.db.prepare("SELECT * FROM customer_feedback WHERE excerpt LIKE 'DEMO they were careful%'").get();
  assert.equal(fb.entry_method, 'Manually entered');
  const [from, to] = R.periodRange('monthly');
  assert.equal(R.standings(t.db, from, to).length, 0, 'unverified feedback does not count');
  const before = R.balance(t.db, crewId);
  assert.equal((await admin.post(`/admin/feedback/${fb.id}/verify`, { result: 'Verified', note: 'DEMO checked the review link', award: 1 })).status, 302);
  assert.equal(R.balance(t.db, crewId), before + 25);
  assert.throws(() => t.db.prepare('UPDATE customer_feedback SET excerpt = ? WHERE id = ?').run('changed', fb.id), /preserved/);
  const board = await crew.get('/recognition');
  assert.match(board.text, /careful with our piano/); assert.match(board.text, /Manually entered/); assert.match(board.text, /Never pressure customers/);
  // Competition: results snapshot at close and locked
  assert.equal((await admin.post('/admin/competitions', { name: 'DEMO Spring Service', start_date: plus(-5), end_date: plus(5), criteria: 'Most verified compliments per 10 jobs' })).status, 302);
  const comp = t.db.prepare("SELECT * FROM competitions WHERE name = 'DEMO Spring Service'").get();
  assert.equal((await admin.post(`/admin/competitions/${comp.id}/close`, { winners_text: 'DEMO Crew Member: $25 gift card' })).status, 302);
  const closed = t.db.prepare('SELECT * FROM competitions WHERE id = ?').get(comp.id);
  assert.equal(closed.status, 'closed'); assert.equal(JSON.parse(closed.results_json)[0].user_id, crewId);
  assert.throws(() => t.db.prepare('UPDATE competitions SET winners_text = ? WHERE id = ?').run('x', comp.id), /preserved/);
  assert.match((await crew.get('/recognition')).text, /DEMO Crew Member: \$25 gift card/);
});

test('every Phase 5 report runs for the owner and crew cannot run them', async () => {
  const owner = await as(t.base, 'owner'); const crew = await as(t.base, 'crew');
  const { REPORTS } = require('../src/reports/definitions');
  const keys = REPORTS.filter((r) => ['Training', 'Crew Rewards', 'Customer Feedback'].includes(r.group)).map((r) => r.key);
  assert.ok(keys.length >= 25);
  for (const k of keys) {
    const v = await owner.get(`/reports/${k}?run=1`);
    assert.equal(v.status, 200, k);
    assert.ok([403, 404].includes((await crew.get(`/reports/${k}?run=1`)).status), `${k} crew`);
  }
  const hist = await owner.get(`/reports/training-history?run=1&employee=${userId(t.db, 'crew')}`);
  assert.match(hist.text, /DEMO Lifting Basics/);
  const mat = await owner.get(`/reports/course-materials?run=1&course=${t.db.prepare("SELECT id FROM courses WHERE title = 'DEMO Lifting Basics'").get().id}`);
  assert.match(mat.text, /keep it close/); assert.match(mat.text, /\[correct\]/);
  // Dashboard and nav pick up the new modules
  const dash = await owner.get('/admin');
  assert.match(dash.text, /Crew Rewards waiting/);
  assert.match((await crew.get('/')).text, /Training Academy/);
});
