'use strict';
// BackBreakersNW Training Academy, onboarding and certifications (spec Part Five §24).
const express = require('express');
const { html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, pacificToday, toArray, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr, archivedSection } = require('../ui');
const ops = require('../ops');
const T = require('../training');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const has = (req, p) => req.user.permissions.has(p);
const json = (s, d = []) => { try { return JSON.parse(s); } catch { return d; } };
const monthsAfter = (ymd, n) => { if (!n) return null; const [y, m, d] = ymd.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1 + n, d)); return dt.toISOString().slice(0, 10); };
const CERT_STATUS = { active: ['Active', 'ok'], revoked: ['Revoked', 'muted'], superseded: ['Superseded', 'muted'] };

function loadCourse(req, id, { manage = false } = {}) {
  const c = req.app.locals.db.prepare('SELECT * FROM courses WHERE id = ?').get(Number(id));
  if (!c) throw new HttpError(404, 'Course not found.');
  if (manage && !has(req, 'training.manage')) throw new HttpError(403, 'Not allowed.');
  if (!manage && c.status !== 'published' && !has(req, 'training.manage')) throw new HttpError(404, 'Course not found.');
  return c;
}
const inScope = (req, uid) => ops.employeeInScope(req.app.locals.db, req.user, uid);
const canVerify = (req, uid) => has(req, 'training.verify') && uid !== req.user.id && inScope(req, uid);
const staffInScope = (req) => req.app.locals.db.prepare("SELECT id, legal_name, preferred_name, employee_number FROM users WHERE status IN ('active','invited') ORDER BY legal_name").all().filter((u) => inScope(req, u.id));

// ================= Employee =================
r.get('/training', login, (req, res) => {
  const { db } = req.app.locals;
  T.syncEnrollments(db); T.ensureOnboarding(db);
  const mine = T.myEnrollments(db, req.user.id);
  const todo = mine.filter((e) => !e.st.done); const done = mine.filter((e) => e.st.done);
  const others = db.prepare("SELECT id, title, program, number FROM courses WHERE status = 'published' AND id NOT IN (SELECT course_id FROM training_enrollments WHERE user_id = ? AND removed_at IS NULL) ORDER BY program, title").all(req.user.id);
  const ob = T.onboardingState(db, req.user.id);
  const certs = db.prepare("SELECT * FROM certifications WHERE user_id = ? AND status = 'active' ORDER BY expires_date IS NULL, expires_date").all(req.user.id);
  const history = db.prepare('SELECT t.*, c.title FROM training_completions t JOIN courses c ON c.id = t.course_id WHERE t.user_id = ? ORDER BY t.completed_at DESC LIMIT 50').all(req.user.id);
  const today = pacificToday();
  const saved = new Set(db.prepare('SELECT course_id FROM training_progress WHERE user_id = ? AND saved_at IS NOT NULL').all(req.user.id).map((x) => x.course_id));
  res.page({
    title: 'Training Academy',
    body: html`<div class="page-head"><div><div class="muted small">BackBreakersNW</div><h1>Training Academy</h1></div></div>
    ${ob && !ob.completed_at ? html`<section class="card"><h2>New Employee Onboarding <span class="count">${ob.total - ob.n}</span></h2>
      <div class="bar" role="progressbar" aria-valuenow="${ob.n}" aria-valuemax="${ob.total}"><span style="width:${ob.total ? Math.round((ob.n / ob.total) * 100) : 0}%"></span></div>
      <p class="small muted">${ob.n} of ${ob.total} done${ob.due_date ? ` · aim to finish by ${fmtDate(ob.due_date)}` : ''}</p>
      <ul class="checklist">${ob.items.map((it) => html`<li class="${it.complete ? 'done' : ''}"><span class="tick">${it.complete ? '✓' : ''}</span><div><b>${it.title}</b>${it.detail ? html`<div class="small muted">${it.detail}</div>` : ''}
        ${it.owner === 'manager' ? html`<div class="small muted">Your manager will check this off.</div>` : ''}
        ${!it.complete && it.course_id ? html`<a class="btn btn-sm" href="/training/courses/${it.course_id}">Start course</a>` : ''}
        ${!it.complete && it.owner === 'employee' && !it.course_id ? html`<form method="post" action="/training/onboarding/${it.id}/done" class="inline">${csrfField(req)}<button class="btn btn-sm">Mark done</button></form>` : ''}</div></li>`)}</ul></section>` : ''}
    <section class="card"><h2>Assigned to Me ${todo.length ? html`<span class="count">${todo.length}</span>` : ''}</h2>
      ${todo.length ? html`<ul class="list">${todo.map((e) => html`<li><a href="/training/courses/${e.course_id}">${mark(e.st, saved.has(e.course_id))}<b>${e.title}</b> <span class="muted small">${e.program}${e.due_date ? ` · due ${fmtDate(e.due_date)}` : ''}</span></a> ${T.pill(e.st)}${saved.has(e.course_id) ? html` <span class="small muted">· progress saved</span>` : ''}</li>`)}</ul>` : empty('Nothing assigned right now. Nice work.')}</section>
    ${done.length ? html`<section class="card"><h2>Completed</h2><ul class="list">${done.map((e) => html`<li><a href="/training/courses/${e.course_id}">${mark(e.st)}${e.title}</a> ${T.pill(e.st)} <span class="muted small">${fmtDate(e.st.completion.completed_on)}${e.st.completion.expires_on ? ` · refresher by ${fmtDate(e.st.completion.expires_on)}` : ''}</span></li>`)}</ul></section>` : ''}
    <section class="card"><h2>My Certifications</h2>${certs.length ? html`<ul class="list">${certs.map((c) => html`<li><b>${c.name}</b>${c.issuer ? ` · ${c.issuer}` : ''} ${c.expires_date ? (c.expires_date < today ? pill(`Expired ${fmtDate(c.expires_date)}`, 'critical') : pill(`Expires ${fmtDate(c.expires_date)}`, c.expires_date <= ops.addDays(today, 60) ? 'important' : 'ok')) : pill('No expiration', 'muted')}</li>`)}</ul>` : empty('No certifications on file. Management records certifications such as first aid.')}</section>
    ${others.length ? html`<section class="card"><h2>More Courses You Can Take</h2><ul class="list">${others.map((c) => { const st = T.status(db, c.id, req.user.id); return html`<li><a href="/training/courses/${c.id}">${mark(st, saved.has(c.id))}${c.title}</a> <span class="muted small">${c.program}${saved.has(c.id) ? ' · progress saved' : ''}</span>${st.completion ? html` ${T.pill(st)}` : ''}</li>`; })}</ul></section>` : ''}
    ${history.length ? html`<section class="card"><h2>My Training History</h2><ul class="plain small">${history.map((h) => html`<li>${fmtDate(h.completed_on)} · ${h.title} (version ${h.version}) · ${h.method}${h.quiz_score !== null ? ` · quiz ${h.quiz_score}%` : ''}</li>`)}</ul></section>` : ''}
    <p class="small muted">Each course you complete earns ${T.COURSE_POINTS} Crew Rewards points. Complete every course to earn the ${T.CHAMPION_BADGE} badge.</p>
    <p class="small muted course-legend"><span class="course-mark done">✓</span> Completed <span class="course-mark partial">◐</span> Started or waiting on a supervisor <span class="course-mark todo"></span> Not started</p>
    <p class="small muted">${T.QUALIFY_NOTE}</p>`,
  });
});

r.post('/training/onboarding/:iid/done', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const it = db.prepare("SELECT * FROM onboarding_items WHERE id = ? AND status = 'active'").get(Number(req.params.iid));
  if (!it || it.owner !== 'employee' || it.course_id || !db.prepare('SELECT 1 FROM onboarding WHERE user_id = ?').get(req.user.id)) return next(new HttpError(400, 'That item can’t be checked off here.'));
  db.prepare('INSERT OR IGNORE INTO onboarding_done (user_id, item_id, done_at, done_by) VALUES (?,?,?,?)').run(req.user.id, it.id, nowIso(), req.user.id);
  audit.log(req, 'onboarding.item_done', { entityType: 'user', entityId: req.user.id, after: { item: it.title } });
  T.onboardingState(db, req.user.id);
  res.redirect('/training');
});

// The next course to suggest after finishing one: first unfinished assigned course, then any other published course not yet done.
// Checkmark next to each course: done, started/awaiting verification, or not started.
function mark(st, savedProgress = false) {
  if (st.done) return html`<span class="course-mark done" title="Completed" aria-label="Completed">✓</span>`;
  if (st.completion || savedProgress || st.state === 'In progress') return html`<span class="course-mark partial" title="${st.state}" aria-label="${st.state}">◐</span>`;
  return html`<span class="course-mark todo" title="Not completed yet" aria-label="Not completed yet"></span>`;
}
const finished = (st) => !!st.completion && st.state !== 'Expired';
function nextCourse(db, userId, currentId) {
  const todo = T.myEnrollments(db, userId).find((e) => e.course_id !== currentId && !finished(e.st));
  if (todo) return { id: todo.course_id, title: todo.title, assigned: true };
  const more = db.prepare("SELECT id, title FROM courses WHERE status = 'published' AND id <> ? ORDER BY program, title").all(currentId).find((x) => !finished(T.status(db, x.id, userId)));
  return more ? { id: more.id, title: more.title, assigned: false } : null;
}
const savedProgress = (db, userId, courseId, version) => {
  const row = db.prepare('SELECT saved_json, saved_at FROM training_progress WHERE user_id = ? AND course_id = ? AND version = ? AND saved_at IS NOT NULL').get(userId, courseId, version);
  return row ? { ...json(row.saved_json, {}), at: row.saved_at } : null;
};

function courseView(req, c, v, { preview = false } = {}) {
  const { db } = req.app.locals;
  const saved = !preview && savedProgress(db, req.user.id, c.id, v.version);
  const ans = (saved && saved.answers) || [];
  const files = T.filesById(db, json(v.files_json));
  const quiz = json(v.quiz_json);
  const st = T.status(db, c.id, req.user.id);
  const approver = v.approved_by && db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(v.approved_by);
  const lastFail = !st.done && db.prepare('SELECT * FROM quiz_attempts WHERE course_id = ? AND user_id = ? ORDER BY id DESC').get(c.id, req.user.id);
  return html`<article class="card"><div class="muted small">${c.number} · ${v.program} · version ${v.version}${preview ? ' · PREVIEW' : ''}</div><h1>${v.title}</h1>
      ${v.regulatory ? html`<div class="notice info">Management-approved regulatory training${approver ? html`, approved by ${displayName(approver)} on ${fmtDate(v.approved_at)}` : ''}.</div>` : ''}
      ${!preview ? html`<p>${T.pill(st)}${st.completion ? html` <span class="small muted">Completed ${fmtDate(st.completion.completed_on)} (version ${st.completion.version})${st.verification ? ` · ${st.verification.result} by ${displayName(st.verification)}` : ''}</span>` : ''}</p>` : ''}
      ${saved && !st.completion ? html`<div class="notice info">You saved your progress on ${fmtDateTime(saved.at)}.${saved.spot ? html` <a href="#lesson-${saved.spot}">Pick up where you left off</a>` : ''}</div>` : ''}
      ${!preview && st.completion ? nextCard(req, c) : ''}
      ${T.renderContent(v.content, files)}</article>
    ${preview ? '' : html`<form method="post" action="/training/courses/${c.id}/complete" class="card stack">${csrfField(req)}<input type="hidden" name="version" value="${v.version}">
      ${quiz.length ? html`<h2>Knowledge Check</h2><p class="small muted">You need ${v.pass_pct}% to pass. You can try again if you don't pass.</p>
        ${lastFail && !lastFail.passed ? html`<div class="notice warn">Last try: ${lastFail.score_pct}%. Review the material and try again.</div>` : ''}
        ${quiz.map((q, i) => html`<fieldset class="quiz-q"><legend>${i + 1}. ${q.q}</legend>${q.options.map((o, j) => html`<label class="check"><input type="radio" name="q${i}" value="${j}" required${ans[i] === j ? ' checked' : ''}> ${o}</label>`)}</fieldset>`)}` : ''}
      ${v.requires_ack ? html`<label class="check ack"><input type="checkbox" name="ack" value="1" required${saved && saved.ack ? ' checked' : ''}> ${v.ack_text || 'I have read and understood this training.'}</label>` : ''}
      ${v.requires_verification ? html`<p class="small muted">After you finish, a supervisor will watch you demonstrate these skills on the job and record the verification.</p>` : ''}
      <input type="hidden" name="spot" value="${(saved && saved.spot) || ''}" data-lesson-spot>
      <div class="btn-row"><button class="btn btn-primary btn-lg" data-once>${st.done ? 'Complete again' : 'Finish course'}</button>
        ${st.completion ? "" : html`<button class="btn btn-lg" formaction="/training/courses/${c.id}/save" formnovalidate>Save and finish later</button>`}</div></form>`}
    ${!preview && st.completion ? nextCard(req, c) : ''}
    <p class="small muted">${T.QUALIFY_NOTE}</p>`;
}

function nextCard(req, c) {
  const n = nextCourse(req.app.locals.db, req.user.id, c.id);
  return html`<div class="card next-course">${n ? html`<p><b>Next up:</b> ${n.title}${n.assigned ? html` <span class="small muted">(assigned to you)</span>` : ''}</p>
    <div class="btn-row"><a class="btn btn-primary btn-lg" href="/training/courses/${n.id}">Next course →</a> <a class="btn" href="/training">Training Academy</a></div>`
    : html`<p><b>You're all caught up.</b> There are no more courses waiting for you.</p><a class="btn" href="/training">Back to Training Academy</a>`}</div>`;
}

r.get('/training/courses/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id); } catch (e) { return next(e); }
  const v = T.currentVersion(db, c.id);
  if (!v) return res.redirect(`/admin/training/courses/${c.id}`);
  db.prepare('INSERT OR IGNORE INTO training_progress (user_id, course_id, version, started_at) VALUES (?,?,?,?)').run(req.user.id, c.id, v.version, nowIso());
  res.page({ title: v.title, body: html`<p><a href="/training">← Training Academy</a></p>${courseView(req, c, v)}` });
});

r.post('/training/courses/:id/complete', login, (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id); } catch (e) { return next(e); }
  const v = T.currentVersion(db, c.id);
  if (!v || Number(req.body.version) !== v.version) { res.flash('info', 'This course was updated while you had it open. Please review the latest version.'); return res.redirect(`/training/courses/${c.id}`); }
  if (v.requires_ack && !req.body.ack) return next(new HttpError(400, 'Please tick the acknowledgment to finish.'));
  const quiz = json(v.quiz_json); let attemptId = null; let score = null;
  if (quiz.length) {
    const answers = quiz.map((q, i) => { const a = parseInt(req.body[`q${i}`], 10); return Number.isInteger(a) ? a : null; });
    const right = quiz.filter((q, i) => answers[i] === q.answer).length;
    score = Math.round((right / quiz.length) * 100);
    const passed = score >= v.pass_pct ? 1 : 0;
    attemptId = Number(db.prepare('INSERT INTO quiz_attempts (course_id, version, user_id, score_pct, passed, answers_json, at) VALUES (?,?,?,?,?,?,?)').run(c.id, v.version, req.user.id, score, passed, JSON.stringify(answers), nowIso()).lastInsertRowid);
    audit.log(req, 'training.quiz_attempt', { entityType: 'course', entityId: c.id, after: { version: v.version, score, passed: !!passed } });
    if (!passed) { res.flash('info', `You scored ${score}%. You need ${v.pass_pct}% to pass. Review the material and try again.`); return res.redirect(`/training/courses/${c.id}`); }
  }
  const today = pacificToday();
  const id = Number(db.prepare(`INSERT INTO training_completions (number, course_id, version, user_id, method, quiz_attempt_id, quiz_score, ack_text, ack_at, completed_on, completed_at, expires_on)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(svc.nextNumber('training_completions', 'TRN-', 5), c.id, v.version, req.user.id, 'Online course', attemptId, score, v.requires_ack ? (v.ack_text || 'I have read and understood this training.') : null,
    v.requires_ack ? nowIso() : null, today, nowIso(), monthsAfter(today, v.valid_months)).lastInsertRowid);
  db.prepare('UPDATE training_progress SET saved_json = NULL, saved_at = NULL WHERE user_id = ? AND course_id = ?').run(req.user.id, c.id);
  audit.log(req, 'training.completed', { entityType: 'training_completion', entityId: id, after: { course: c.number, version: v.version, score } });
  if (v.requires_verification) {
    const sup = new Set(); for (const l of ops.userLocs(db, req.user.id)) ops.usersFor(db, 'training.verify', l, req.user.id).forEach((x) => sup.add(x));
    svc.notify([...sup], { kind: 'training', title: `${displayName(req.user)} is ready for skill verification`, body: v.title, link: '/admin/training/verify' });
  }
  T.onboardingState(db, req.user.id);
  const won = T.trainingRewards(req, req.user.id, c.id);
  res.flash('ok', v.requires_verification ? 'Course finished. A supervisor will verify your skills on the job.' : `Course complete. Great job!${won.points ? ` You earned ${won.points} points.` : ''}${won.badge ? ` You also earned the ${won.badge} badge for completing every course!` : ''}`);
  res.redirect(`/training/courses/${c.id}`);
});

r.post('/training/courses/:id/save', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id); } catch (e) { return next(e); }
  const v = T.currentVersion(db, c.id);
  if (!v || Number(req.body.version) !== v.version) { res.flash('info', 'This course was updated while you had it open. Please review the latest version.'); return res.redirect(`/training/courses/${c.id}`); }
  const quiz = json(v.quiz_json);
  const answers = quiz.map((q, i) => { const a = parseInt(req.body[`q${i}`], 10); return Number.isInteger(a) && a >= 0 && a < q.options.length ? a : null; });
  const spot = parseInt(req.body.spot, 10);
  const data = { answers, ack: !!req.body.ack, spot: Number.isInteger(spot) && spot > 0 && spot <= T.sections(v.content).length ? spot : null };
  db.prepare('INSERT OR IGNORE INTO training_progress (user_id, course_id, version, started_at) VALUES (?,?,?,?)').run(req.user.id, c.id, v.version, nowIso());
  db.prepare('UPDATE training_progress SET saved_json = ?, saved_at = ? WHERE user_id = ? AND course_id = ? AND version = ?').run(JSON.stringify(data), nowIso(), req.user.id, c.id, v.version);
  audit.log(req, 'training.progress_saved', { entityType: 'course', entityId: c.id, after: { version: v.version } });
  res.flash('ok', 'Progress saved. Come back any time to finish this course.');
  res.redirect('/training');
});

// ================= Management: courses =================
r.get('/admin/training', perm('training.manage', 'training.verify'), (req, res) => {
  const { db } = req.app.locals;
  T.syncEnrollments(db);
  const courses = db.prepare('SELECT c.*, (SELECT COUNT(*) FROM training_enrollments e WHERE e.course_id = c.id AND e.removed_at IS NULL) assigned FROM courses c ORDER BY c.status = \'archived\', c.program, c.title').all();
  const doneCount = (c) => db.prepare('SELECT user_id, due_date FROM training_enrollments WHERE course_id = ? AND removed_at IS NULL').all(c.id).filter((e) => inScope(req, e.user_id) && T.status(db, c.id, e.user_id, e).done).length;
  const queue = verifyQueue(req).length;
  const STP = { draft: ['Draft', 'muted'], published: ['Published', 'ok'], archived: ['Archived', 'muted'] };
  res.page({
    title: 'Training Academy', wide: true,
    body: html`<div class="page-head"><h1>Training Academy</h1><div class="btn-row">
      ${has(req, 'training.manage') ? html`<a class="btn btn-primary" href="/admin/training/courses/new">New course</a><a class="btn" href="/admin/training/onboarding">Onboarding</a><a class="btn" href="/admin/certifications">Certifications</a>` : ''}
      <a class="btn" href="/admin/training/verify">Skill verification${queue ? html` <span class="count">${queue}</span>` : ''}</a><a class="btn" href="/reports#training">Reports</a></div></div>
    ${has(req, 'training.manage') ? html`<section class="card"><h2>Courses</h2><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Course</th><th>Program</th><th>Status</th><th>Version</th><th>Assigned</th><th>Done</th></tr></thead><tbody>
      ${courses.filter((c) => c.status !== 'archived').map((c) => html`<tr><td><a href="/admin/training/courses/${c.id}">${c.title}</a>${c.regulatory ? html` ${pill('Regulatory', 'info')}` : ''}${c.approval_requested_at && c.regulatory ? html` ${pill('Awaiting approval', 'important')}` : ''}<div class="small muted">${c.number}</div></td>
        <td>${c.program}</td><td>${pill(...STP[c.status])}</td><td>${c.current_version || '–'}</td><td>${c.assigned}</td><td>${c.assigned ? doneCount(c) : ''}</td></tr>`)}</tbody></table></div>
      ${archivedSection(req, courses.filter((c) => c.status === 'archived').length, html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Course</th><th>Program</th><th>Status</th><th>Version</th><th>Assigned</th><th>Done</th></tr></thead><tbody>${courses.filter((c) => c.status === 'archived').map((c) => html`<tr><td><a href="/admin/training/courses/${c.id}">${c.title}</a>${c.regulatory ? html` ${pill('Regulatory', 'info')}` : ''}${c.approval_requested_at && c.regulatory ? html` ${pill('Awaiting approval', 'important')}` : ''}<div class="small muted">${c.number}</div></td>
        <td>${c.program}</td><td>${pill(...STP[c.status])}</td><td>${c.current_version || '–'}</td><td>${c.assigned}</td><td>${c.assigned ? doneCount(c) : ''}</td></tr>`)}</tbody></table></div>`, 'Archived Courses')}
      <p class="small muted">Starter courses are outlines only. Replace the placeholders with your own instructions, photos or videos before publishing. Regulatory courses need approval from someone with the regulatory training permission.</p></section>` : ''}
    <p class="small muted">${T.QUALIFY_NOTE}</p>`,
  });
});

r.get('/admin/training/courses/new', perm('training.manage'), (req, res) => {
  res.page({
    title: 'New Course',
    body: html`<p><a href="/admin/training">← Training Academy</a></p><h1>New Course</h1>
    <form method="post" action="/admin/training/courses" class="card stack">${csrfField(req)}
      ${field('Course title', html`<input name="title" required maxlength="150">`)}
      ${field('Program', html`<select name="program">${options(T.PROGRAMS)}</select>`)}
      <label class="check"><input type="checkbox" name="regulatory" value="1"> Regulatory or compliance training (needs approval before publishing)</label>
      <div><button class="btn btn-primary">Create draft</button></div></form>`,
  });
});
r.post('/admin/training/courses', perm('training.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const title = str(req.body.title, 150); const program = T.PROGRAMS.includes(req.body.program) ? req.body.program : null;
  if (!title || !program) return next(new HttpError(400, 'Give the course a title and program.'));
  const regulatory = req.body.regulatory || program === 'Regulatory and Compliance' ? 1 : 0;
  const now = nowIso();
  const id = Number(db.prepare('INSERT INTO courses (number, title, program, regulatory, draft_content, draft_ack, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(svc.nextNumber('courses', 'CRS-'), title, program, regulatory, '', 'I have read and understood this training and will ask my crew lead or manager about anything I am unsure of.', req.user.id, now, now).lastInsertRowid);
  audit.log(req, 'course.created', { entityType: 'course', entityId: id, after: { title, program, regulatory: !!regulatory } });
  res.redirect(`/admin/training/courses/${id}`);
});

r.get('/admin/training/courses/:id', perm('training.manage'), (req, res, next) => {
  const { db } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  T.syncEnrollments(db);
  const files = T.filesById(db, json(c.draft_files));
  const versions = db.prepare('SELECT v.*, u.legal_name, u.preferred_name FROM course_versions v LEFT JOIN users u ON u.id = v.published_by WHERE v.course_id = ? ORDER BY v.version DESC').all(c.id);
  const rules = db.prepare('SELECT * FROM course_rules WHERE course_id = ? AND removed_at IS NULL ORDER BY id').all(c.id);
  const enr = db.prepare('SELECT e.*, u.legal_name, u.preferred_name, u.employee_number FROM training_enrollments e JOIN users u ON u.id = e.user_id WHERE e.course_id = ? AND e.removed_at IS NULL ORDER BY u.legal_name').all(c.id)
    .filter((e) => inScope(req, e.user_id)).map((e) => ({ ...e, st: T.status(db, c.id, e.user_id, e) }));
  const roles = db.prepare('SELECT id, name FROM roles ORDER BY rank DESC').all();
  const depts = db.prepare("SELECT id, name FROM departments WHERE status = 'active' ORDER BY name").all();
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const staff = staffInScope(req);
  const canApprove = has(req, 'training.regulatory');
  const quizCheck = T.parseQuiz(c.draft_quiz);
  const placeholders = T.PLACEHOLDER.test(c.draft_content || '');
  res.page({
    title: c.title, wide: true,
    body: html`<p><a href="/admin/training">← Training Academy</a></p>
    <div class="page-head"><div><div class="muted small">${c.number} · ${c.program}${c.current_version ? ` · published version ${c.current_version}` : ' · never published'}</div><h1>${c.title}</h1></div>
      <div class="btn-row">${c.current_version ? html`<a class="btn" href="/training/courses/${c.id}">Open as employee</a>` : ''}<a class="btn" href="/admin/training/courses/${c.id}/preview">Preview draft</a></div></div>
    ${c.regulatory ? html`<div class="notice info"><b>Regulatory training.</b> Do not use unverified content. Publishing needs approval from someone with the regulatory training permission${c.approval_requested_at ? html`. Approval was requested ${fmtDateTime(c.approval_requested_at)}.` : '.'}</div>` : ''}
    <div class="cols"><section class="card"><h2>Draft</h2>
      <form method="post" action="/admin/training/courses/${c.id}" class="stack">${csrfField(req)}
        <div class="grid-2">${field('Title', html`<input name="title" required maxlength="150" value="${c.title}">`)}${field('Program', html`<select name="program">${options(T.PROGRAMS, c.program)}</select>`)}</div>
        ${field('Short summary (optional)', html`<input name="summary" maxlength="300" value="${c.summary || ''}">`)}
        ${field('Course content', html`<textarea data-rich name="draft_content" rows="16" maxlength="60000">${c.draft_content || ''}</textarea>`, 'Start a section with ## and a heading on its own line. Upload photos, videos and PDFs below.')}
        ${field('Quiz (optional)', html`<textarea name="draft_quiz" rows="8" maxlength="20000" placeholder="What should you do before lifting a heavy item?&#10;- Lift with your back&#10;* Plan the route and get help if needed&#10;- Lift as fast as possible">${c.draft_quiz || ''}</textarea>`, 'Write each question on its own line, then one answer per line: start wrong answers with - and the correct one with *. Leave a blank line between questions.')}
        ${quizCheck.errors.length ? html`<div class="notice warn">${quizCheck.errors.map((e) => html`<div>${e}</div>`)}</div>` : quizCheck.questions.length ? html`<p class="small muted">${quizCheck.questions.length} quiz question${quizCheck.questions.length > 1 ? 's' : ''} ready.</p>` : ''}
        <div class="grid-3">${field('Passing score (%)', html`<input type="number" name="pass_pct" min="50" max="100" value="${c.pass_pct}">`)}
          ${field('Refresher needed after (months)', html`<input type="number" name="valid_months" min="0" max="120" value="${c.valid_months || ''}">`, 'Leave blank if no refresher.')}
          <div class="stack-sm"><label class="check"><input type="checkbox" name="requires_ack" value="1" ${c.requires_ack ? 'checked' : ''}> Employee acknowledgment</label>
          <label class="check"><input type="checkbox" name="requires_verification" value="1" ${c.requires_verification ? 'checked' : ''}> Supervisor verifies skills in person</label>
          <label class="check"><input type="checkbox" name="regulatory" value="1" ${c.regulatory ? 'checked' : ''}> Regulatory training</label></div></div>
        ${field('Acknowledgment statement', html`<input name="draft_ack" maxlength="400" value="${c.draft_ack || ''}">`)}
        <div><button class="btn btn-primary">Save draft</button></div></form>
      <h3>Photos, Videos and Documents</h3>
      ${files.length ? html`<ul class="plain">${files.map((f) => html`<li><a href="/files/${f.id}">${f.original_name}</a> <form method="post" action="/admin/training/courses/${c.id}/files/${f.id}/remove" class="inline">${csrfField(req)}<button class="btn btn-sm btn-quiet">Remove from draft</button></form></li>`)}</ul>` : empty('No materials yet.')}
      <form method="post" action="/admin/training/courses/${c.id}/files" enctype="multipart/form-data" class="row-form">${csrfField(req)}<input type="file" name="files" multiple accept="image/*,video/mp4,video/quicktime,application/pdf,.docx,.xlsx"><button class="btn btn-sm">Upload</button></form>
      <p class="small muted">Removing a file from the draft keeps it in earlier published versions.</p></section>
    <div><section class="card"><h2>Publish</h2>
      ${placeholders ? html`<div class="notice warn">The content still has placeholder text in square brackets. Replace it before publishing.</div>` : ''}
      ${c.regulatory && !canApprove ? html`<form method="post" action="/admin/training/courses/${c.id}/request-approval">${csrfField(req)}<button class="btn" ${placeholders || !String(c.draft_content || '').trim() ? 'disabled' : ''}>Ask for approval to publish</button></form>`
        : html`<form method="post" action="/admin/training/courses/${c.id}/publish" class="stack">${csrfField(req)}
          ${field('What changed (saved with the version)', html`<input name="change_note" maxlength="300" ${c.current_version ? 'required' : ''}>`)}
          ${c.current_version ? html`<label class="check"><input type="checkbox" name="retrain" value="1"> Everyone must complete this new version (earlier completions no longer count)</label>` : ''}
          ${c.regulatory ? html`<label class="check"><input type="checkbox" name="approve" value="1" required> I have reviewed this content and approve it as company regulatory training</label>` : ''}
          <div><button class="btn btn-primary" ${placeholders || !String(c.draft_content || '').trim() ? 'disabled' : ''} ${confirmAttr('Publish this version? It becomes the record of what employees were given.')}>Publish version ${c.current_version + 1}</button></div></form>`}
      ${c.status !== 'draft' ? html`<form method="post" action="/admin/training/courses/${c.id}/status" class="row-form">${csrfField(req)}<input type="hidden" name="status" value="${c.status === 'archived' ? 'published' : 'archived'}"><button class="btn btn-sm btn-quiet">${c.status === 'archived' ? 'Restore course' : 'Archive course'}</button></form>` : ''}
      ${versions.length ? html`<h3>Versions</h3><ul class="plain small">${versions.map((v) => html`<li><a href="/admin/training/courses/${c.id}/v/${v.version}">Version ${v.version}</a> · ${fmtDateTime(v.published_at)} by ${displayName(v)}${v.retrain ? ' · retake required' : ''}${v.change_note ? ` · ${v.change_note}` : ''}</li>`)}</ul>` : ''}</section>
    <section class="card"><h2>Assigned To</h2>
      ${rules.length ? html`<ul class="plain">${rules.map((rl) => html`<li>${T.ruleLabel(db, rl)}${rl.due_days ? ` · due ${rl.due_days} days after assignment` : ''} <form method="post" action="/admin/training/rules/${rl.id}/remove" class="inline">${csrfField(req)}<button class="btn btn-sm btn-quiet" ${confirmAttr('Stop assigning this course to this group? Completed records are kept.')}>Remove</button></form></li>`)}</ul>` : empty('Not assigned yet.')}
      <form method="post" action="/admin/training/courses/${c.id}/rules" class="stack">${csrfField(req)}
        <div class="radio-row">${[['all', 'Everyone'], ['location', 'Location'], ['department', 'Department'], ['role', 'Position (permission level)'], ['user', 'Employee']].map(([k, l], i) => html`<label class="check"><input type="radio" name="kind" value="${k}" ${i === 0 ? 'checked' : ''}> ${l}</label>`)}</div>
        <div data-show-field="kind" data-show-value="location">${field('Location', html`<select name="location_id">${options(locs.map((x) => [x.id, x.name]))}</select>`)}</div>
        <div data-show-field="kind" data-show-value="department">${field('Department', html`<select name="department_id">${options(depts.map((x) => [x.id, x.name]))}</select>`)}</div>
        <div data-show-field="kind" data-show-value="role">${field('Permission level', html`<select name="role_id">${options(roles.map((x) => [x.id, x.name]))}</select>`)}</div>
        <div data-show-field="kind" data-show-value="user">${field('Employee', html`<select name="user_id">${options(staff.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]))}</select>`)}</div>
        ${field('Due within (days, optional)', html`<input type="number" name="due_days" min="1" max="365">`)}
        <div><button class="btn">Assign</button></div>${c.status !== 'published' ? html`<p class="small muted">Assignments start when the course is published.</p>` : ''}</form></section></div></div>
    <section class="card"><h2>Progress</h2>${enr.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Employee</th><th>Status</th><th>Due</th><th>Completed</th><th>Quiz</th><th>Verified</th><th>Refresher by</th></tr></thead><tbody>
      ${enr.map((e) => html`<tr><td>${displayName(e)}</td><td>${T.pill(e.st)}</td><td>${fmtDate(e.due_date)}</td><td>${e.st.completion ? `${fmtDate(e.st.completion.completed_on)} (v${e.st.completion.version}, ${e.st.completion.method})` : ''}</td>
        <td>${e.st.completion && e.st.completion.quiz_score !== null ? `${e.st.completion.quiz_score}%` : ''}</td><td>${e.st.verification ? `${e.st.verification.result} · ${displayName(e.st.verification)}` : ''}</td><td>${e.st.completion ? fmtDate(e.st.completion.expires_on) : ''}</td></tr>`)}</tbody></table></div>` : empty('Nobody is assigned yet.')}</section>
    ${c.current_version ? html`<section class="card"><h2>Record In-Person Training</h2><p class="small muted">For classroom or on-the-job training given in person. Recorded against the current version.</p>
      <form method="post" action="/admin/training/courses/${c.id}/record" class="grid-4">${csrfField(req)}
        ${field('Employees', html`<select name="user_ids" multiple size="5" required>${options(staff.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]))}</select>`)}
        ${field('Date given', html`<input type="date" name="date" required value="${pacificToday()}" max="${pacificToday()}">`)}${field('Instructor', html`<input name="instructor" required maxlength="120" value="${displayName(req.user)}">`)}
        ${field('Notes', html`<input name="note" maxlength="300">`)}<div><button class="btn">Record completion</button></div></form></section>` : ''}`,
  });
});

r.get('/admin/training/courses/:id/preview', perm('training.manage'), (req, res, next) => {
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  const q = T.parseQuiz(c.draft_quiz).questions;
  const v = { version: c.current_version + 1, title: c.title, program: c.program, content: c.draft_content || '', files_json: c.draft_files, quiz_json: JSON.stringify(q), regulatory: c.regulatory };
  res.page({ title: `Preview: ${c.title}`, body: html`<p><a href="/admin/training/courses/${c.id}">← Back to editing</a></p>${courseView(req, c, v, { preview: true })}${q.length ? html`<section class="card"><h2>Quiz (${q.length} Questions)</h2><ol>${q.map((x) => html`<li>${x.q}<ul>${x.options.map((o, i) => html`<li>${o}${i === x.answer ? ' ✓' : ''}</li>`)}</ul></li>`)}</ol></section>` : ''}` });
});
r.get('/admin/training/courses/:id/v/:version', perm('training.manage'), (req, res, next) => {
  const { db } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  const v = db.prepare('SELECT * FROM course_versions WHERE course_id = ? AND version = ?').get(c.id, Number(req.params.version));
  if (!v) return next(new HttpError(404, 'Version not found.'));
  const q = json(v.quiz_json);
  res.page({ title: `${c.title} v${v.version}`, body: html`<p><a href="/admin/training/courses/${c.id}">← ${c.title}</a></p><div class="notice info">Published version ${v.version}, ${fmtDateTime(v.published_at)}. This is exactly what employees were shown.</div>${courseView(req, c, v, { preview: true })}
    ${q.length ? html`<section class="card"><h2>Quiz (Pass Mark ${v.pass_pct}%)</h2><ol>${q.map((x) => html`<li>${x.q}<ul>${x.options.map((o, i) => html`<li>${o}${i === x.answer ? ' ✓' : ''}</li>`)}</ul></li>`)}</ol></section>` : ''}` });
});

r.post('/admin/training/courses/:id', perm('training.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  const b = req.body; const title = str(b.title, 150); const program = T.PROGRAMS.includes(b.program) ? b.program : c.program;
  if (!title) return next(new HttpError(400, 'The course needs a title.'));
  const pass = Math.min(100, Math.max(50, parseInt(b.pass_pct, 10) || 80)); const vm = parseInt(b.valid_months, 10);
  const regulatory = b.regulatory || program === 'Regulatory and Compliance' ? 1 : 0;
  db.prepare(`UPDATE courses SET title = ?, program = ?, summary = ?, draft_content = ?, draft_quiz = ?, draft_ack = ?, pass_pct = ?, valid_months = ?, requires_ack = ?, requires_verification = ?, regulatory = ?, updated_at = ? WHERE id = ?`)
    .run(title, program, str(b.summary, 300) || null, str(b.draft_content, 60000), str(b.draft_quiz, 20000), str(b.draft_ack, 400) || null, pass, vm > 0 ? Math.min(vm, 120) : null, b.requires_ack ? 1 : 0, b.requires_verification ? 1 : 0, regulatory, nowIso(), c.id);
  audit.log(req, 'course.draft_saved', { entityType: 'course', entityId: c.id });
  res.flash('ok', 'Draft saved. Employees keep seeing the published version until you publish.');
  res.redirect(`/admin/training/courses/${c.id}`);
});
r.post('/admin/training/courses/:id/files', perm('training.manage'), (req, res, next) => {
  const { db, saveUploads } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  const ids = saveUploads(req, 'course_material', 'course', c.id);
  if (!ids.length) return next(new HttpError(400, 'Choose a photo, video or document to upload.'));
  db.prepare('UPDATE courses SET draft_files = ?, updated_at = ? WHERE id = ?').run(JSON.stringify([...json(c.draft_files), ...ids]), nowIso(), c.id);
  res.redirect(`/admin/training/courses/${c.id}`);
});
r.post('/admin/training/courses/:id/files/:fid/remove', perm('training.manage'), (req, res, next) => {
  const { db } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  db.prepare('UPDATE courses SET draft_files = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(json(c.draft_files).filter((x) => x !== Number(req.params.fid))), nowIso(), c.id);
  res.redirect(`/admin/training/courses/${c.id}`);
});
r.post('/admin/training/courses/:id/request-approval', perm('training.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  if (!c.regulatory) return next(new HttpError(400, 'Only regulatory courses need approval.'));
  db.prepare('UPDATE courses SET approval_requested_at = ?, approval_requested_by = ? WHERE id = ?').run(nowIso(), req.user.id, c.id);
  svc.notify(svc.usersWithPermission('training.regulatory').filter((x) => x !== req.user.id), { kind: 'training', title: `Regulatory training needs approval: ${c.title}`, body: 'Review the content and publish it if it is accurate.', link: `/admin/training/courses/${c.id}`, priority: 'normal' });
  audit.log(req, 'course.approval_requested', { entityType: 'course', entityId: c.id });
  res.flash('ok', 'Approval requested.');
  res.redirect(`/admin/training/courses/${c.id}`);
});
r.post('/admin/training/courses/:id/publish', perm('training.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  const content = String(c.draft_content || '').trim();
  if (!content) return next(new HttpError(400, 'Add course content before publishing.'));
  if (T.PLACEHOLDER.test(content)) return next(new HttpError(400, 'Replace the placeholder text in square brackets before publishing.'));
  const quiz = T.parseQuiz(c.draft_quiz);
  if (quiz.errors.length) return next(new HttpError(400, `Fix the quiz first: ${quiz.errors[0]}`));
  if (c.regulatory && (!has(req, 'training.regulatory') || !req.body.approve)) return next(new HttpError(403, 'Regulatory training must be approved by someone with the regulatory training permission.'));
  const note = str(req.body.change_note, 300);
  if (c.current_version && !note) return next(new HttpError(400, 'Say what changed in this version.'));
  const v = c.current_version + 1; const now = nowIso();
  db.transaction(() => {
    db.prepare(`INSERT INTO course_versions (course_id, version, title, program, content, quiz_json, ack_text, files_json, pass_pct, requires_ack, requires_verification, valid_months, regulatory, retrain, change_note, approved_by, approved_at, published_by, published_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(c.id, v, c.title, c.program, content, JSON.stringify(quiz.questions), c.draft_ack, c.draft_files, c.pass_pct, c.requires_ack, c.requires_verification, c.valid_months, c.regulatory,
      c.current_version && req.body.retrain ? 1 : 0, note || 'First version', c.regulatory ? req.user.id : null, c.regulatory ? now : null, req.user.id, now);
    db.prepare("UPDATE courses SET current_version = ?, status = 'published', approval_requested_at = NULL, updated_at = ? WHERE id = ?").run(v, now, c.id);
  })();
  audit.log(req, 'course.published', { entityType: 'course', entityId: c.id, after: { version: v, regulatory: !!c.regulatory, retrain: !!req.body.retrain, change: note } });
  T.syncEnrollments(db);
  const people = db.prepare('SELECT user_id FROM training_enrollments WHERE course_id = ? AND removed_at IS NULL').all(c.id).map((x) => x.user_id);
  if (people.length && (v === 1 || req.body.retrain)) svc.notify(people, { kind: 'training', title: v === 1 ? `New training: ${c.title}` : `Updated training to complete: ${c.title}`, link: `/training/courses/${c.id}` });
  res.flash('ok', `Version ${v} published.`);
  res.redirect(`/admin/training/courses/${c.id}`);
});
r.post('/admin/training/courses/:id/status', perm('training.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  const to = req.body.status === 'archived' ? 'archived' : 'published';
  if (!c.current_version) return next(new HttpError(400, 'This course has not been published.'));
  db.prepare('UPDATE courses SET status = ?, updated_at = ? WHERE id = ?').run(to, nowIso(), c.id);
  audit.log(req, `course.${to === 'archived' ? 'archived' : 'restored'}`, { entityType: 'course', entityId: c.id });
  res.redirect(`/admin/training/courses/${c.id}`);
});
r.post('/admin/training/courses/:id/rules', perm('training.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  const kind = ['all', 'location', 'department', 'role', 'user'].includes(req.body.kind) ? req.body.kind : null;
  const ref = kind === 'all' ? null : Number(req.body[{ location: 'location_id', department: 'department_id', role: 'role_id', user: 'user_id' }[kind]]);
  if (!kind || (kind !== 'all' && !ref)) return next(new HttpError(400, 'Choose who to assign the course to.'));
  if (kind === 'user' && !inScope(req, ref)) return next(new HttpError(403, 'That employee is outside your locations.'));
  const dd = parseInt(req.body.due_days, 10);
  const id = Number(db.prepare('INSERT INTO course_rules (course_id, kind, ref_id, due_days, created_by, created_at) VALUES (?,?,?,?,?,?)').run(c.id, kind, ref, dd > 0 ? Math.min(dd, 365) : null, req.user.id, nowIso()).lastInsertRowid);
  const before = new Set(db.prepare('SELECT user_id FROM training_enrollments WHERE course_id = ? AND removed_at IS NULL').all(c.id).map((x) => x.user_id));
  T.syncEnrollments(db);
  const added = db.prepare('SELECT user_id FROM training_enrollments WHERE course_id = ? AND removed_at IS NULL').all(c.id).map((x) => x.user_id).filter((x) => !before.has(x));
  if (c.status === 'published' && added.length) svc.notify(added, { kind: 'training', title: `Training assigned: ${c.title}`, link: `/training/courses/${c.id}` });
  audit.log(req, 'course.assigned', { entityType: 'course', entityId: c.id, after: { rule: id, kind, ref, due_days: dd || null, added: added.length } });
  res.flash('ok', c.status === 'published' ? `Assigned. ${added.length} employee${added.length === 1 ? '' : 's'} added.` : 'Saved. It will be assigned when published.');
  res.redirect(`/admin/training/courses/${c.id}`);
});
r.post('/admin/training/rules/:rid/remove', perm('training.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const rule = db.prepare('SELECT * FROM course_rules WHERE id = ? AND removed_at IS NULL').get(Number(req.params.rid));
  if (!rule) return next(new HttpError(404, 'Assignment not found.'));
  const now = nowIso();
  db.transaction(() => {
    db.prepare('UPDATE course_rules SET removed_at = ?, removed_by = ? WHERE id = ?').run(now, req.user.id, rule.id);
    const others = db.prepare('SELECT * FROM course_rules WHERE course_id = ? AND removed_at IS NULL').all(rule.course_id);
    const still = new Set(others.flatMap((o) => T.matchUsers(db, o)));
    for (const e of db.prepare('SELECT * FROM training_enrollments WHERE course_id = ? AND removed_at IS NULL').all(rule.course_id)) if (!still.has(e.user_id)) db.prepare('UPDATE training_enrollments SET removed_at = ? WHERE id = ?').run(now, e.id);
  })();
  audit.log(req, 'course.unassigned', { entityType: 'course', entityId: rule.course_id, before: { rule: rule.id, kind: rule.kind, ref: rule.ref_id } });
  res.redirect(`/admin/training/courses/${rule.course_id}`);
});
r.post('/admin/training/courses/:id/record', perm('training.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  let c; try { c = loadCourse(req, req.params.id, { manage: true }); } catch (e) { return next(e); }
  const v = T.currentVersion(db, c.id);
  const ids = toArray(req.body.user_ids).map(Number).filter((x) => x && inScope(req, x));
  const date = isYmd(req.body.date) && req.body.date <= pacificToday() ? req.body.date : null;
  const instructor = str(req.body.instructor, 120);
  if (!v || !ids.length || !date || !instructor) return next(new HttpError(400, 'Choose employees, the date (not in the future) and the instructor.'));
  for (const uid of ids) {
    const id = Number(db.prepare(`INSERT INTO training_completions (number, course_id, version, user_id, method, completed_on, completed_at, expires_on, instructor, recorded_by, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(svc.nextNumber('training_completions', 'TRN-', 5), c.id, v.version, uid, 'In-person training', date, nowIso(), monthsAfter(date, v.valid_months), instructor, req.user.id, str(req.body.note, 300) || null).lastInsertRowid);
    audit.log(req, 'training.recorded', { entityType: 'training_completion', entityId: id, after: { course: c.number, user: uid, date, instructor } });
    T.onboardingState(db, uid);
    T.trainingRewards(req, uid, c.id);
  }
  res.flash('ok', `Recorded for ${ids.length} employee${ids.length > 1 ? 's' : ''}.`);
  res.redirect(`/admin/training/courses/${c.id}`);
});

// ================= Supervisor verification =================
function verifyQueue(req) {
  const { db } = req.app.locals;
  if (!has(req, 'training.verify')) return [];
  return db.prepare(`SELECT t.*, c.title, u.legal_name, u.preferred_name, u.employee_number FROM training_completions t JOIN course_versions v ON v.course_id = t.course_id AND v.version = t.version AND v.requires_verification = 1
    JOIN courses c ON c.id = t.course_id JOIN users u ON u.id = t.user_id WHERE u.status = 'active' AND NOT EXISTS (SELECT 1 FROM training_verifications x WHERE x.completion_id = t.id AND x.result = 'Verified')
    AND t.id = (SELECT MAX(id) FROM training_completions y WHERE y.course_id = t.course_id AND y.user_id = t.user_id) ORDER BY t.completed_at`).all().filter((t) => canVerify(req, t.user_id));
}
r.get('/admin/training/verify', perm('training.verify'), (req, res) => {
  const q = verifyQueue(req);
  const { db } = req.app.locals;
  res.page({
    title: 'Skill Verification',
    body: html`<p><a href="/admin/training">← Training Academy</a></p><h1>Skill Verification</h1>
    <p class="muted">Watch the employee demonstrate the skills on the job, then record what you saw. Only verify what you personally observed.</p>
    ${q.length ? q.map((t) => { const last = T.latestVerification(db, t.id); return html`<section class="card"><h2>${displayName(t)}: ${t.title}</h2>
      <p class="small muted">Finished ${fmtDate(t.completed_on)} (version ${t.version})${last ? ` · last check: ${last.result} ${fmtDate(last.verified_at)}` : ''}</p>
      <form method="post" action="/admin/training/completions/${t.id}/verify" class="stack">${csrfField(req)}
        <div class="grid-2">${field('How you checked', html`<select name="method">${options(['Observed on a job', 'Practical demonstration', 'Ride-along', 'Other'])}</select>`)}${field('Notes', html`<input name="notes" maxlength="500">`)}</div>
        <div class="btn-row"><button class="btn btn-primary" name="result" value="Verified">Skills verified</button><button class="btn" name="result" value="Needs more practice">Needs more practice</button></div></form></section>`; }) : empty('Nobody is waiting for verification.')}`,
  });
});
r.post('/admin/training/completions/:cid/verify', perm('training.verify'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const t = db.prepare('SELECT t.*, c.title FROM training_completions t JOIN courses c ON c.id = t.course_id WHERE t.id = ?').get(Number(req.params.cid));
  if (!t || !canVerify(req, t.user_id)) return next(new HttpError(404, 'Not found.'));
  const result = ['Verified', 'Needs more practice'].includes(req.body.result) ? req.body.result : null;
  if (!result) return next(new HttpError(400, 'Choose a result.'));
  const id = db.prepare('INSERT INTO training_verifications (completion_id, verifier_id, result, method, notes, verified_at) VALUES (?,?,?,?,?,?)').run(t.id, req.user.id, result, str(req.body.method, 60) || null, str(req.body.notes, 500) || null, nowIso()).lastInsertRowid;
  audit.log(req, 'training.verified', { entityType: 'training_completion', entityId: t.id, after: { verification: Number(id), result } });
  svc.notify([t.user_id], { kind: 'training', title: result === 'Verified' ? `Skills verified: ${t.title}` : `More practice needed: ${t.title}`, body: str(req.body.notes, 200) || null, link: `/training/courses/${t.course_id}` });
  T.onboardingState(db, t.user_id);
  if (result === 'Verified') T.trainingRewards(req, t.user_id, t.course_id);
  res.flash('ok', 'Recorded.');
  res.redirect('/admin/training/verify');
});

// ================= Onboarding =================
r.get('/admin/training/onboarding', perm('training.manage'), (req, res) => {
  const { db } = req.app.locals;
  T.ensureOnboarding(db);
  const items = T.onboardingItems(db);
  const people = db.prepare('SELECT o.*, u.legal_name, u.preferred_name, u.employee_number, u.hire_date FROM onboarding o JOIN users u ON u.id = o.user_id ORDER BY o.completed_at IS NOT NULL, o.started_at DESC').all()
    .filter((p) => inScope(req, p.user_id)).map((p) => ({ ...p, st: T.onboardingState(db, p.user_id) }));
  const notStarted = staffInScope(req).filter((u) => !people.some((p) => p.user_id === u.id));
  const courses = db.prepare("SELECT id, title FROM courses WHERE status <> 'archived' ORDER BY title").all();
  res.page({
    title: 'Onboarding', wide: true,
    body: html`<p><a href="/admin/training">← Training Academy</a></p><h1>New Employee Onboarding</h1>
    <section class="card"><h2>People Onboarding</h2>${people.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Employee</th><th>Started</th><th>Progress</th><th>Finish by</th><th>Status</th></tr></thead><tbody>
      ${people.map((p) => html`<tr><td><a href="/admin/training/onboarding/${p.user_id}">${displayName(p)}</a></td><td>${fmtDate(p.started_at)}</td><td>${p.st.n} of ${p.st.total}</td><td>${fmtDate(p.due_date)}</td>
        <td>${p.st.completed_at ? pill('Complete', 'ok') : p.due_date && p.due_date < pacificToday() ? pill('Behind', 'critical') : pill('In progress', 'info')}</td></tr>`)}</tbody></table></div>` : empty('Nobody is onboarding.')}
      ${notStarted.length ? html`<form method="post" action="/admin/training/onboarding/start" class="row-form">${csrfField(req)}<select name="user_id" aria-label="Employee">${options(notStarted.map((u) => [u.id, displayName(u)]))}</select><button class="btn btn-sm">Start onboarding</button></form>` : ''}
      <p class="small muted">Employees added from now on start onboarding automatically.</p></section>
    <section class="card"><h2>Checklist Items</h2><p class="small muted">This is a starting list. Change it to match how you bring on new crew.</p>
      <ul class="plain">${items.map((it) => html`<li><form method="post" action="/admin/training/onboarding/items/${it.id}" class="row-form">${csrfField(req)}<input name="title" value="${it.title}" maxlength="150" aria-label="Item"><select name="owner" aria-label="Who checks it off">${options([['employee', 'Employee'], ['manager', 'Manager']], it.owner)}</select>
        <select name="course_id" aria-label="Linked course">${options(courses.map((x) => [x.id, x.title]), it.course_id, { blank: 'No course' })}</select><input type="number" name="sort" value="${it.sort}" style="width:5em" aria-label="Order"><button class="btn btn-sm">Save</button><button class="btn btn-sm btn-quiet" name="archive" value="1">Remove</button></form></li>`)}</ul>
      <form method="post" action="/admin/training/onboarding/items" class="row-form">${csrfField(req)}<input name="title" required maxlength="150" placeholder="New checklist item" aria-label="New item"><select name="owner" aria-label="Who checks it off">${options([['employee', 'Employee'], ['manager', 'Manager']])}</select><button class="btn btn-sm">Add</button></form></section>`,
  });
});
r.post('/admin/training/onboarding/start', perm('training.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const uid = Number(req.body.user_id);
  if (!uid || !inScope(req, uid)) return next(new HttpError(400, 'Choose an employee.'));
  db.prepare('INSERT OR IGNORE INTO onboarding (user_id, started_at, started_by, due_date) VALUES (?,?,?,?)').run(uid, nowIso(), req.user.id, ops.addDays(pacificToday(), 30));
  audit.log(req, 'onboarding.started', { entityType: 'user', entityId: uid });
  svc.notify([uid], { kind: 'training', title: 'Welcome! Your onboarding checklist is ready', link: '/training' });
  res.redirect(`/admin/training/onboarding/${uid}`);
});
r.post('/admin/training/onboarding/items', perm('training.manage'), (req, res, next) => {
  const { db } = req.app.locals;
  const title = str(req.body.title, 150); if (!title) return next(new HttpError(400, 'Name the item.'));
  const max = db.prepare('SELECT COALESCE(MAX(sort),0) m FROM onboarding_items').get().m;
  db.prepare('INSERT INTO onboarding_items (title, owner, sort, created_at, updated_at) VALUES (?,?,?,?,?)').run(title, req.body.owner === 'manager' ? 'manager' : 'employee', max + 1, nowIso(), nowIso());
  res.redirect('/admin/training/onboarding');
});
r.post('/admin/training/onboarding/items/:id', perm('training.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const it = db.prepare('SELECT * FROM onboarding_items WHERE id = ?').get(Number(req.params.id));
  if (!it) return next(new HttpError(404, 'Item not found.'));
  if (req.body.archive) db.prepare("UPDATE onboarding_items SET status = 'archived', updated_at = ? WHERE id = ?").run(nowIso(), it.id);
  else {
    const cid = Number(req.body.course_id) || null;
    db.prepare('UPDATE onboarding_items SET title = ?, owner = ?, course_id = ?, sort = ?, updated_at = ? WHERE id = ?').run(str(req.body.title, 150) || it.title, req.body.owner === 'manager' ? 'manager' : 'employee', cid && db.prepare('SELECT 1 FROM courses WHERE id = ?').get(cid) ? cid : null, parseInt(req.body.sort, 10) || 0, nowIso(), it.id);
  }
  audit.log(req, 'onboarding.item_changed', { entityType: 'onboarding_item', entityId: it.id, before: { title: it.title }, after: { archived: !!req.body.archive } });
  res.redirect('/admin/training/onboarding');
});
r.get('/admin/training/onboarding/:uid', perm('training.manage'), (req, res, next) => {
  const { db } = req.app.locals;
  const uid = Number(req.params.uid);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  const st = u && inScope(req, uid) && T.onboardingState(db, uid);
  if (!st) return next(new HttpError(404, 'Not onboarding.'));
  res.page({
    title: `Onboarding: ${displayName(u)}`,
    body: html`<p><a href="/admin/training/onboarding">← Onboarding</a></p><h1>Onboarding: ${displayName(u)}</h1>
    <p class="muted">${st.n} of ${st.total} done · started ${fmtDate(st.started_at)}${st.completed_at ? ` · completed ${fmtDate(st.completed_at)}` : ''}</p>
    <section class="card"><ul class="checklist">${st.items.map((it) => html`<li class="${it.complete ? 'done' : ''}"><span class="tick">${it.complete ? '✓' : ''}</span><div><b>${it.title}</b> <span class="small muted">${it.owner === 'manager' ? 'Manager' : 'Employee'}${it.course_title ? ` · course: ${it.course_title}` : ''}</span>
      ${it.done ? html`<div class="small muted">Checked off ${fmtDateTime(it.done.done_at)} by ${displayName(it.done)}${it.done.note ? ` · ${it.done.note}` : ''}</div>` : it.courseDone ? html`<div class="small muted">Course completed ${fmtDate(it.courseDone.completed_on)}</div>` : ''}
      ${!it.complete && !it.course_id ? html`<form method="post" action="/admin/training/onboarding/${uid}/items/${it.id}" class="row-form">${csrfField(req)}<input name="note" maxlength="200" placeholder="Note (optional)" aria-label="Note"><button class="btn btn-sm">Check off</button></form>` : ''}</div></li>`)}</ul></section>`,
  });
});
r.post('/admin/training/onboarding/:uid/items/:iid', perm('training.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const uid = Number(req.params.uid); const it = db.prepare("SELECT * FROM onboarding_items WHERE id = ? AND status = 'active'").get(Number(req.params.iid));
  if (!it || !inScope(req, uid) || !db.prepare('SELECT 1 FROM onboarding WHERE user_id = ?').get(uid)) return next(new HttpError(404, 'Not found.'));
  db.prepare('INSERT OR IGNORE INTO onboarding_done (user_id, item_id, done_at, done_by, note) VALUES (?,?,?,?,?)').run(uid, it.id, nowIso(), req.user.id, str(req.body.note, 200) || null);
  audit.log(req, 'onboarding.item_done', { entityType: 'user', entityId: uid, after: { item: it.title } });
  T.onboardingState(db, uid);
  res.redirect(`/admin/training/onboarding/${uid}`);
});

// ================= Certifications =================
r.get('/admin/certifications', perm('training.manage'), (req, res) => {
  const { db } = req.app.locals;
  const today = pacificToday();
  const rows = db.prepare('SELECT c.*, u.legal_name, u.preferred_name, u.employee_number, v.legal_name v_legal_name FROM certifications c JOIN users u ON u.id = c.user_id LEFT JOIN users v ON v.id = c.verified_by ORDER BY c.status, c.expires_date IS NULL, c.expires_date').all().filter((c) => inScope(req, c.user_id));
  const staff = staffInScope(req);
  res.page({
    title: 'Certifications', wide: true,
    body: html`<p><a href="/admin/training">← Training Academy</a></p><div class="page-head"><h1>Certifications</h1><a class="btn" href="/reports/expiring-certifications">Expiring certifications report</a></div>
    <section class="card"><h2>Add a Certification</h2><form method="post" action="/admin/certifications" enctype="multipart/form-data" class="grid-3">${csrfField(req)}
      ${field('Employee', html`<select name="user_id" required>${options(staff.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]), null, { blank: 'Choose…' })}</select>`)}
      ${field('Certification', html`<input name="name" required maxlength="150" placeholder="e.g. First Aid and CPR">`)}${field('Issued by', html`<input name="issuer" maxlength="150">`)}
      ${field('Certificate number', html`<input name="cert_ref" maxlength="80">`)}${field('Issued', html`<input type="date" name="issued_date">`)}${field('Expires', html`<input type="date" name="expires_date">`)}
      ${field('Copy of certificate', html`<input type="file" name="files" accept="image/*,application/pdf">`)}${field('Notes', html`<input name="notes" maxlength="300">`)}
      <label class="check"><input type="checkbox" name="verified" value="1"> I have seen the original certificate</label><div><button class="btn btn-primary">Save</button></div></form></section>
    <section class="card"><h2>On File</h2>${rows.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Employee</th><th>Certification</th><th>Issued</th><th>Expires</th><th>Verified</th><th>Status</th><th></th></tr></thead><tbody>
      ${rows.map((c) => { const files = ops.filesFor(db, 'certification', c.id); return html`<tr><td>${displayName(c)}</td><td><b>${c.name}</b>${c.issuer ? ` · ${c.issuer}` : ''}${c.cert_ref ? ` · #${c.cert_ref}` : ''}${files.map((f) => html` <a href="/files/${f.id}">copy</a>`)}</td>
        <td>${fmtDate(c.issued_date)}</td><td>${c.expires_date ? (c.status === 'active' && c.expires_date < today ? pill(`Expired ${fmtDate(c.expires_date)}`, 'critical') : fmtDate(c.expires_date)) : 'None'}</td>
        <td>${c.verified_at ? `${c.v_legal_name} ${fmtDate(c.verified_at)}` : html`<form method="post" action="/admin/certifications/${c.id}/verify" class="inline">${csrfField(req)}<button class="btn btn-sm">Mark verified</button></form>`}</td>
        <td>${pill(...CERT_STATUS[c.status])}${c.status_reason ? html`<div class="small muted">${c.status_reason}</div>` : ''}</td>
        <td>${c.status === 'active' ? html`<form method="post" action="/admin/certifications/${c.id}/status" class="row-form">${csrfField(req)}<select name="status" aria-label="New status">${options([['superseded', 'Renewed / replaced'], ['revoked', 'Revoked']])}</select><input name="reason" required maxlength="200" placeholder="Reason" aria-label="Reason"><button class="btn btn-sm">Update</button></form>` : ''}</td></tr>`; })}</tbody></table></div>` : empty('No certifications recorded.')}
      <p class="small muted">To renew, add the new certificate and mark the old one "Renewed / replaced". Records are never deleted. ${T.QUALIFY_NOTE}</p></section>`,
  });
});
r.post('/admin/certifications', perm('training.manage'), (req, res, next) => {
  const { db, svc, audit, saveUploads } = req.app.locals;
  const b = req.body; const uid = Number(b.user_id); const name = str(b.name, 150);
  if (!uid || !inScope(req, uid) || !name) return next(new HttpError(400, 'Choose the employee and name the certification.'));
  const issued = isYmd(b.issued_date) ? b.issued_date : null; const exp = isYmd(b.expires_date) ? b.expires_date : null;
  if (issued && exp && exp < issued) return next(new HttpError(400, 'The expiration date is before the issue date.'));
  const now = nowIso();
  const id = Number(db.prepare('INSERT INTO certifications (number, user_id, name, issuer, cert_ref, issued_date, expires_date, notes, verified_by, verified_at, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(svc.nextNumber('certifications', 'CERT-'), uid, name, str(b.issuer, 150) || null, str(b.cert_ref, 80) || null, issued, exp, str(b.notes, 300) || null, b.verified ? req.user.id : null, b.verified ? now : null, req.user.id, now, now).lastInsertRowid);
  const files = saveUploads(req, 'certification', 'certification', id);
  audit.log(req, 'certification.added', { entityType: 'certification', entityId: id, after: { user: uid, name, expires: exp, files: files.length } });
  svc.notify([uid], { kind: 'training', title: `Certification recorded: ${name}`, link: '/training' });
  res.flash('ok', 'Certification saved.');
  res.redirect('/admin/certifications');
});
r.post('/admin/certifications/:id/verify', perm('training.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const c = db.prepare('SELECT * FROM certifications WHERE id = ?').get(Number(req.params.id));
  if (!c || !inScope(req, c.user_id)) return next(new HttpError(404, 'Not found.'));
  db.prepare('UPDATE certifications SET verified_by = ?, verified_at = ?, updated_at = ? WHERE id = ? AND verified_at IS NULL').run(req.user.id, nowIso(), nowIso(), c.id);
  audit.log(req, 'certification.verified', { entityType: 'certification', entityId: c.id });
  res.redirect('/admin/certifications');
});
r.post('/admin/certifications/:id/status', perm('training.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const c = db.prepare('SELECT * FROM certifications WHERE id = ?').get(Number(req.params.id));
  const to = ['revoked', 'superseded'].includes(req.body.status) ? req.body.status : null; const reason = str(req.body.reason, 200);
  if (!c || !inScope(req, c.user_id)) return next(new HttpError(404, 'Not found.'));
  if (!to || !reason || c.status !== 'active') return next(new HttpError(400, 'Choose the new status and give a reason.'));
  db.prepare('UPDATE certifications SET status = ?, status_reason = ?, updated_at = ? WHERE id = ?').run(to, reason, nowIso(), c.id);
  audit.log(req, 'certification.status', { entityType: 'certification', entityId: c.id, before: { status: c.status }, after: { status: to }, reason });
  res.redirect('/admin/certifications');
});

// ================= Employee training file =================
r.get('/admin/employees/:id/training-file', perm('training.manage'), async (req, res, next) => {
  const { db } = req.app.locals;
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!u || !inScope(req, u.id)) return next(new HttpError(404, 'Employee not found.'));
  const purpose = str(req.query.purpose, 200);
  if (!purpose) {
    return res.page({ title: 'Training File', body: html`<p><a href="/admin/employees/${u.id}">← ${displayName(u)}</a></p><h1>Download Employee Training File: ${displayName(u)}</h1>
      <p class="muted">A ZIP with the training history, quiz results, acknowledgments, supervisor verifications, certifications, onboarding record, the exact course material each version showed, and copies of certificates.</p>
      <form method="get" class="card stack">${field('Purpose (recorded in the audit log)', html`<input name="purpose" required maxlength="200" placeholder="e.g. UTC audit, insurance review">`)}<div><button class="btn btn-primary btn-lg">Download ZIP</button></div></form>` });
  }
  try {
    const f = { employee: u.id };
    const reports = [['Training history', 'training-history', f], ['Quiz results', 'quiz-results', f], ['Training acknowledgments', 'training-acks', f], ['Supervisor verifications', 'supervisor-verifications', f],
      ['Certifications', 'certification-records', f], ['Onboarding', 'onboarding-completion', f]];
    const courses = db.prepare('SELECT DISTINCT c.id, c.title FROM training_completions t JOIN courses c ON c.id = t.course_id WHERE t.user_id = ? ORDER BY c.title').all(u.id);
    courses.forEach((c) => reports.push([`Course material - ${c.title}`, 'course-materials', { course: c.id, employee: u.id }]));
    const files = [];
    for (const c of db.prepare('SELECT * FROM certifications WHERE user_id = ?').all(u.id)) ops.filesFor(db, 'certification', c.id).forEach((row) => files.push({ folder: 'Certificates', row }));
    const seen = new Set();
    for (const v of db.prepare('SELECT DISTINCT v.files_json, c.title FROM training_completions t JOIN course_versions v ON v.course_id = t.course_id AND v.version = t.version JOIN courses c ON c.id = t.course_id WHERE t.user_id = ?').all(u.id)) {
      for (const row of T.filesById(db, json(v.files_json))) if (!seen.has(row.id)) { seen.add(row.id); files.push({ folder: `Course materials/${ops.safeName(v.title)}`, row }); }
    }
    const number = ops.recordPackage(req, { prefix: 'TRNF', key: 'training.file', title: `Training file ${u.employee_number}`, f, count: reports.length + files.length, purpose, entityType: 'user', entityId: u.id });
    await ops.sendRecordZip(req, res, { number, filename: `BackBreakersNW_TrainingFile_${u.employee_number}_${number}.zip`, heading: 'Employee training file', lines: [`Employee: ${u.legal_name} [${u.employee_number}]`, `Purpose: ${purpose}`, T.QUALIFY_NOTE], reports, files });
  } catch (e) { next(e); }
});

module.exports = Object.assign(r, { verifyQueue });
