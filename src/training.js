'use strict';
// Training Academy helpers shared by routes, reports and reminders (spec Part Five §24).
// Completion of a course is a training record only. It never qualifies anyone for a regulated activity.
const { rich, html, nowIso, pacificToday } = require('./util');
const ops = require('./ops');

const PROGRAMS = ['New Employee Orientation', 'Professional Moving', 'Safety', 'Regulatory and Compliance', 'Junk Removal', 'Crew Lead Development', 'Other'];
const QUALIFY_NOTE = 'Completing training in Crew Central does not by itself qualify anyone for regulated activities that need separate certification, licensing or a practical evaluation.';
const PLACEHOLDER = /\[(Add your company|Management must|Starting outline)/;

// Quiz text format (easy to type on a phone):
//   Question on its own line
//   - wrong answer
//   * correct answer
// A blank line starts the next question.
function parseQuiz(text) {
  const qs = []; const errors = [];
  for (const block of String(text || '').replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const q = lines[0].replace(/^\d+[.)]\s*/, '');
    const opts = lines.slice(1).filter((l) => /^[-*]\s+/.test(l));
    const options = opts.map((l) => l.replace(/^[-*]\s+/, '').slice(0, 300));
    const correct = opts.map((l, i) => (l.startsWith('*') ? i : -1)).filter((i) => i >= 0);
    if (options.length < 2) errors.push(`"${q.slice(0, 60)}" needs at least two answers (lines starting with - or *).`);
    else if (correct.length !== 1) errors.push(`"${q.slice(0, 60)}" needs exactly one correct answer marked with *.`);
    else qs.push({ q: q.slice(0, 500), options, answer: correct[0] });
  }
  return { questions: qs, errors };
}
const quizToText = (qs) => qs.map((x) => [x.q, ...x.options.map((o, i) => `${i === x.answer ? '*' : '-'} ${o}`)].join('\n')).join('\n\n');

function sections(content) {
  const out = []; let cur = { heading: null, body: [] };
  for (const line of String(content || '').replace(/\r/g, '').split('\n')) {
    if (/^##\s+/.test(line)) { if (cur.heading || cur.body.join('').trim()) out.push(cur); cur = { heading: line.replace(/^##\s+/, '').trim(), body: [] }; } else cur.body.push(line);
  }
  if (cur.heading || cur.body.join('').trim()) out.push(cur);
  return out.map((s) => ({ heading: s.heading, body: s.body.join('\n').trim() }));
}
function renderContent(content, files = []) {
  return html`${sections(content).map((s, i) => html`<section class="lesson" id="lesson-${i + 1}">${s.heading ? html`<h3>${s.heading}</h3>` : ''}${s.body ? html`<div class="pre">${rich(s.body)}</div>` : ''}</section>`)}
    ${files.length ? html`<section class="lesson"><h3>Materials</h3><div class="materials">${files.map((f) => (/^image\//.test(f.mime) ? html`<figure><img src="/files/${f.id}" alt="${f.original_name}" loading="lazy"><figcaption class="small muted">${f.original_name}</figcaption></figure>`
      : /^video\//.test(f.mime) ? html`<figure><video src="/files/${f.id}" controls preload="metadata"></video><figcaption class="small muted">${f.original_name}</figcaption></figure>`
        : html`<a class="btn" href="/files/${f.id}">${f.original_name}</a>`))}</div></section>` : ''}`;
}
const filesById = (db, ids) => (ids.length ? db.prepare(`SELECT * FROM files WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(...ids) : []);

// ---------- Assignment ----------
function matchUsers(db, rule) {
  const act = "status IN ('active','invited')";
  switch (rule.kind) {
    case 'all': return db.prepare(`SELECT id FROM users WHERE ${act}`).all().map((x) => x.id);
    case 'user': return db.prepare(`SELECT id FROM users WHERE ${act} AND id = ?`).all(rule.ref_id).map((x) => x.id);
    case 'role': return db.prepare(`SELECT id FROM users WHERE ${act} AND role_id = ?`).all(rule.ref_id).map((x) => x.id);
    case 'department': return db.prepare(`SELECT id FROM users WHERE ${act} AND (primary_department_id = ? OR id IN (SELECT user_id FROM user_departments WHERE department_id = ?))`).all(rule.ref_id, rule.ref_id).map((x) => x.id);
    case 'location': return db.prepare(`SELECT id FROM users WHERE ${act} AND (primary_location_id = ? OR id IN (SELECT user_id FROM user_locations WHERE location_id = ?))`).all(rule.ref_id, rule.ref_id).map((x) => x.id);
    default: return [];
  }
}
// Adds enrollments for everyone an active rule covers. Enrollments are never deleted; removing a rule marks them removed.
function syncEnrollments(db) {
  const rules = db.prepare("SELECT r.* FROM course_rules r JOIN courses c ON c.id = r.course_id WHERE r.removed_at IS NULL AND c.status = 'published'").all();
  const get = db.prepare('SELECT * FROM training_enrollments WHERE course_id = ? AND user_id = ?');
  const ins = db.prepare('INSERT INTO training_enrollments (course_id, user_id, rule_id, assigned_by, assigned_at, due_date) VALUES (?,?,?,?,?,?)');
  const revive = db.prepare('UPDATE training_enrollments SET removed_at = NULL, rule_id = ?, assigned_at = ?, due_date = ? WHERE id = ?');
  const today = pacificToday(); const now = nowIso();
  db.transaction(() => {
    for (const rule of rules) {
      const due = rule.due_days ? ops.addDays(today, rule.due_days) : null;
      for (const uid of matchUsers(db, rule)) {
        const e = get.get(rule.course_id, uid);
        if (!e) ins.run(rule.course_id, uid, rule.id, rule.created_by, now, due);
        else if (e.removed_at) revive.run(rule.id, now, due, e.id);
      }
    }
  })();
}
function ruleLabel(db, r) {
  if (r.kind === 'all') return 'Everyone';
  const t = { user: ['users', 'legal_name', 'Employee'], role: ['roles', 'name', 'Permission level'], department: ['departments', 'name', 'Department'], location: ['locations', 'name', 'Location'] }[r.kind];
  const row = db.prepare(`SELECT ${t[1]} n FROM ${t[0]} WHERE id = ?`).get(r.ref_id);
  return `${t[2]}: ${row ? row.n : `#${r.ref_id}`}`;
}

// ---------- Status ----------
const TONE = { 'Not started': '', 'In progress': 'info', Overdue: 'critical', Completed: 'ok', 'Awaiting verification': 'important', 'Needs more practice': 'urgent', Expired: 'critical', 'Refresher due soon': 'important' };
function currentVersion(db, courseId) { return db.prepare('SELECT v.* FROM course_versions v JOIN courses c ON c.id = v.course_id AND v.version = c.current_version WHERE c.id = ?').get(courseId); }
// The earliest version whose completion still counts (a version published with "everyone must retake" resets it).
function minVersion(db, courseId) { return (db.prepare('SELECT MAX(version) v FROM course_versions WHERE course_id = ? AND retrain = 1').get(courseId).v) || 1; }
function latestCompletion(db, courseId, userId) {
  return db.prepare('SELECT c.*, v.requires_verification FROM training_completions c JOIN course_versions v ON v.course_id = c.course_id AND v.version = c.version WHERE c.course_id = ? AND c.user_id = ? AND c.version >= ? ORDER BY c.id DESC').get(courseId, userId, minVersion(db, courseId));
}
const latestVerification = (db, completionId) => db.prepare('SELECT v.*, u.legal_name, u.preferred_name FROM training_verifications v JOIN users u ON u.id = v.verifier_id WHERE v.completion_id = ? ORDER BY v.id DESC').get(completionId);
function status(db, courseId, userId, enrollment = null, today = pacificToday()) {
  const c = latestCompletion(db, courseId, userId);
  if (!c) {
    const started = db.prepare('SELECT 1 FROM training_progress WHERE user_id = ? AND course_id = ?').get(userId, courseId) || db.prepare('SELECT 1 FROM quiz_attempts WHERE user_id = ? AND course_id = ?').get(userId, courseId);
    const state = enrollment && enrollment.due_date && enrollment.due_date < today ? 'Overdue' : started ? 'In progress' : 'Not started';
    return { state, tone: TONE[state], completion: null, verification: null, done: false };
  }
  const ver = c.requires_verification ? latestVerification(db, c.id) : null;
  let state = 'Completed';
  if (c.requires_verification && (!ver || ver.result !== 'Verified')) state = ver ? 'Needs more practice' : 'Awaiting verification';
  else if (c.expires_on && c.expires_on < today) state = 'Expired';
  else if (c.expires_on && c.expires_on <= ops.addDays(today, 30)) state = 'Refresher due soon';
  return { state, tone: TONE[state], completion: c, verification: ver, done: ['Completed', 'Refresher due soon'].includes(state) };
}
const pill = (st) => html`<span class="pill ${st.tone}">${st.state}</span>`;
function myEnrollments(db, userId) {
  return db.prepare("SELECT e.*, c.title, c.program, c.number, c.regulatory FROM training_enrollments e JOIN courses c ON c.id = e.course_id WHERE e.user_id = ? AND e.removed_at IS NULL AND c.status = 'published' ORDER BY e.due_date IS NULL, e.due_date, c.title")
    .all(userId).map((e) => ({ ...e, st: status(db, e.course_id, userId, e) }));
}

// ---------- Onboarding ----------
const onboardingItems = (db) => db.prepare("SELECT i.*, c.title course_title FROM onboarding_items i LEFT JOIN courses c ON c.id = i.course_id WHERE i.status = 'active' ORDER BY i.sort, i.id").all();
function onboardingState(db, userId) {
  const ob = db.prepare('SELECT * FROM onboarding WHERE user_id = ?').get(userId);
  if (!ob) return null;
  const items = onboardingItems(db).map((it) => {
    const done = db.prepare('SELECT d.*, u.legal_name, u.preferred_name FROM onboarding_done d LEFT JOIN users u ON u.id = d.done_by WHERE d.user_id = ? AND d.item_id = ?').get(userId, it.id);
    const courseDone = it.course_id ? status(db, it.course_id, userId).completion : null;
    return { ...it, done, courseDone, complete: !!done || !!courseDone };
  });
  const n = items.filter((x) => x.complete).length;
  if (!ob.completed_at && items.length && n === items.length) {
    db.prepare('UPDATE onboarding SET completed_at = ? WHERE user_id = ?').run(nowIso(), userId);
    ob.completed_at = nowIso();
  }
  return { ...ob, items, n, total: items.length };
}
// New employees added after Phase 5 went live start onboarding automatically.
function ensureOnboarding(db) {
  const since = (db.prepare("SELECT value FROM settings WHERE key = 'onboarding_since'").get() || {}).value;
  if (!since) return;
  const rows = db.prepare("SELECT id, hire_date FROM users WHERE status IN ('active','invited') AND created_at >= ? AND id NOT IN (SELECT user_id FROM onboarding)").all(since);
  const ins = db.prepare('INSERT OR IGNORE INTO onboarding (user_id, started_at, due_date) VALUES (?,?,?)');
  const today = pacificToday();
  for (const u of rows) ins.run(u.id, nowIso(), ops.addDays(u.hire_date && /^\d{4}-\d{2}-\d{2}$/.test(u.hire_date) && u.hire_date > today ? u.hire_date : today, 30));
}

// Automatic Crew Rewards for training (Kris, 2026-12-08): 5 points the first time an employee fully completes each course
// (after a supervisor verifies, when the course needs it), and the Training Champion badge once every published course is complete.
const COURSE_POINTS = 5;
const CHAMPION_BADGE = 'Training Champion';
function trainingRewards(req, userId, courseId) {
  const { db, svc, audit } = req.app.locals;
  const byId = req.user ? req.user.id : null;
  const course = db.prepare('SELECT id, title FROM courses WHERE id = ?').get(courseId);
  const out = { points: 0, badge: null };
  if (!course || !status(db, courseId, userId).done) return out;
  const now = nowIso();
  const paid = db.prepare("SELECT 1 FROM points_ledger WHERE user_id = ? AND kind = 'award' AND ref_type = 'training_course' AND ref_id = ?").get(userId, courseId);
  if (!paid) {
    db.prepare("INSERT INTO points_ledger (user_id, delta, kind, ref_type, ref_id, reason, by_id, at) VALUES (?,?, 'award', 'training_course', ?,?,?,?)")
      .run(userId, COURSE_POINTS, courseId, `Training course completed: ${course.title}`, byId, now);
    audit.log(req, 'training.points_awarded', { entityType: 'course', entityId: courseId, after: { user: userId, points: COURSE_POINTS } });
    out.points = COURSE_POINTS;
    svc.notify([userId], { kind: 'recognition', title: `+${COURSE_POINTS} points for completing ${course.title}`, body: null, link: '/rewards' });
  }
  const badge = db.prepare("SELECT * FROM badges WHERE name = ? AND status = 'active'").get(CHAMPION_BADGE);
  if (!badge || db.prepare('SELECT 1 FROM badge_awards WHERE badge_id = ? AND user_id = ?').get(badge.id, userId)) return out;
  const all = db.prepare("SELECT id FROM courses WHERE status = 'published'").all();
  if (!all.length || !all.every((c) => status(db, c.id, userId).done)) return out;
  const reason = 'Completed every course in the Training Academy.';
  const id = Number(db.prepare('INSERT INTO badge_awards (badge_id, user_id, reason, awarded_by, awarded_at) VALUES (?,?,?,?,?)').run(badge.id, userId, reason, byId || userId, now).lastInsertRowid);
  audit.log(req, 'badge.awarded', { entityType: 'badge_award', entityId: id, after: { badge: badge.name, user: userId, automatic: true } });
  svc.notify([userId], { kind: 'recognition', title: `You earned the ${badge.name} badge!`, body: reason, link: '/rewards' });
  out.badge = badge.name;
  return out;
}

// One-time catch-up (Kris, 2026-12-08): award points and the badge for courses completed before automatic rewards existed.
function backfillTrainingRewards(locals) {
  const { db } = locals;
  if (db.prepare("SELECT 1 FROM settings WHERE key = 'training_rewards_backfilled'").get()) return 0;
  const req = { app: { locals }, user: null, systemActor: 'Automatic training rewards (catch-up)' };
  let n = 0;
  for (const row of db.prepare("SELECT DISTINCT t.user_id, t.course_id FROM training_completions t JOIN users u ON u.id = t.user_id WHERE u.status IN ('active','invited') ORDER BY t.user_id, t.course_id").all()) {
    if (trainingRewards(req, row.user_id, row.course_id).points) n++;
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('training_rewards_backfilled', ?)").run(nowIso());
  return n;
}

module.exports = { backfillTrainingRewards, COURSE_POINTS, CHAMPION_BADGE, trainingRewards, PROGRAMS, QUALIFY_NOTE, PLACEHOLDER, parseQuiz, quizToText, sections, renderContent, filesById, matchUsers, syncEnrollments, ruleLabel, status, pill, currentVersion, minVersion, latestCompletion, latestVerification, myEnrollments, onboardingItems, onboardingState, ensureOnboarding, TONE };
