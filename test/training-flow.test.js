'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

const QUIZ = 'Pick one\n- Wrong\n* Right\n\nPick again\n* Right\n- Wrong';
async function makeCourse(admin, title) {
  await admin.get('/admin/training/courses/new');
  const r = await admin.post('/admin/training/courses', { title, program: 'Safety' });
  const id = Number(r.location.match(/\/(\d+)/)[1]);
  await admin.post(`/admin/training/courses/${id}`, { title, program: 'Safety', draft_content: '## Part one\nDEMO one\n## Part two\nDEMO two\n## Part three\nDEMO three', draft_quiz: QUIZ, pass_pct: 100, requires_ack: 1 });
  assert.equal((await admin.post(`/admin/training/courses/${id}/publish`, {})).status, 302);
  return id;
}

test('training: save progress to finish later, then a Next course button after finishing', async () => {
  const admin = await as(t.base, 'admin');
  const a = await makeCourse(admin, 'DEMO Aaa Course');
  const b = await makeCourse(admin, 'DEMO Bbb Course');
  const crew = await as(t.base, 'crew'); const crewId = userId(t.db, 'crew');
  let page = await crew.get(`/training/courses/${a}`);
  assert.match(page.text, /Save and finish later/);
  assert.match(page.text, /id="lesson-2"/);
  // Save part-way: one answer, the acknowledgment, reached section 2
  const s = await crew.post(`/training/courses/${a}/save`, { version: 1, q0: 1, ack: 1, spot: 2 });
  assert.equal(s.status, 302); assert.equal(s.location, '/training');
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM training_completions WHERE course_id = ? AND user_id = ?').get(a, crewId).c, 0, 'saving does not complete');
  assert.match((await crew.get('/training')).text, /progress saved/);
  page = await crew.get(`/training/courses/${a}`);
  assert.match(page.text, /You saved your progress/);
  assert.match(page.text, /href="#lesson-2"/);
  assert.match(page.text, /name="q0" value="1" required checked/);
  assert.doesNotMatch(page.text, /name="q1" value="\d" required checked/);
  assert.match(page.text, /name="ack" value="1" required checked/);
  // Bad values are ignored
  await crew.post(`/training/courses/${a}/save`, { version: 1, q0: 9, spot: 99 });
  const saved = JSON.parse(t.db.prepare('SELECT saved_json FROM training_progress WHERE user_id = ? AND course_id = ?').get(crewId, a).saved_json);
  assert.deepEqual(saved, { answers: [null, null], ack: false, spot: null });
  // Finish: saved progress is cleared and the next course is offered
  assert.equal((await crew.post(`/training/courses/${a}/complete`, { version: 1, q0: 1, q1: 0, ack: 1 })).status, 302);
  assert.equal(t.db.prepare('SELECT saved_at FROM training_progress WHERE user_id = ? AND course_id = ?').get(crewId, a).saved_at, null);
  page = await crew.get(`/training/courses/${a}`);
  assert.match(page.text, new RegExp(`href="/training/courses/${b}">Next course`));
  assert.doesNotMatch(page.text, /Save and finish later/);
  // Course list shows a checkmark for finished courses and an empty mark for the rest
  const list = (await crew.get('/training')).text;
  assert.match(list, new RegExp(`href="/training/courses/${a}"><span class="course-mark done"[^>]*>✓</span>`));
  assert.match(list, new RegExp(`href="/training/courses/${b}"><span class="course-mark todo"`));
  // Automatic rewards: 5 points per course, once; Training Champion badge when every published course is done
  const pts = () => t.db.prepare("SELECT COALESCE(SUM(delta),0) p FROM points_ledger WHERE user_id = ? AND ref_type = 'training_course'").get(crewId).p;
  const champ = () => t.db.prepare("SELECT 1 FROM badge_awards w JOIN badges b ON b.id = w.badge_id WHERE b.name = 'Training Champion' AND w.user_id = ?").get(crewId);
  assert.equal(pts(), 5);
  assert.ok(!champ(), 'no badge until every course is done');
  await crew.post(`/training/courses/${a}/complete`, { version: 1, q0: 1, q1: 0, ack: 1 });
  assert.equal(pts(), 5, 'retaking does not pay twice');
  const unfinished = t.db.prepare("SELECT id FROM courses WHERE status = 'published' AND id NOT IN (?, ?)").all(a, b);
  assert.equal(unfinished.length, 0);
  await crew.post(`/training/courses/${b}/complete`, { version: 1, q0: 1, q1: 0, ack: 1 });
  assert.equal(pts(), 10);
  assert.ok(champ(), 'Training Champion badge awarded');
  assert.match((await crew.get('/rewards')).text, /Training course completed: DEMO Bbb Course/);
});

test('training: one-time catch-up awards points for courses finished before automatic rewards', async () => {
  const T = require('../src/training');
  const junkId = userId(t.db, 'junk');
  const c = t.db.prepare("SELECT id FROM courses WHERE status = 'published' ORDER BY id").get();
  t.db.prepare("INSERT INTO training_completions (number, course_id, version, user_id, method, completed_on, completed_at) VALUES ('TRN-DEMO1', ?, 1, ?, 'Online course', '2026-12-01', '2026-12-01T12:00:00Z')").run(c.id, junkId);
  const pts = () => t.db.prepare("SELECT COALESCE(SUM(delta),0) p FROM points_ledger WHERE user_id = ? AND ref_type = 'training_course'").get(junkId).p;
  assert.equal(T.backfillTrainingRewards(t.app.locals), 0, 'already ran at startup');
  assert.equal(pts(), 0);
  t.db.prepare("DELETE FROM settings WHERE key = 'training_rewards_backfilled'").run();
  assert.equal(T.backfillTrainingRewards(t.app.locals), 1);
  assert.equal(pts(), 5);
  t.db.prepare("DELETE FROM settings WHERE key = 'training_rewards_backfilled'").run();
  T.backfillTrainingRewards(t.app.locals);
  assert.equal(pts(), 5, 'never pays twice');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'training.points_awarded' AND actor_name LIKE 'Automatic training rewards%'").get());
});
