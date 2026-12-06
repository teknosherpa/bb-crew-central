'use strict';
// Tasks (Kris, 2026-12-05): Owners and Admins keep a private to-do list and can assign tasks to anyone.
// Everyone sees and completes the tasks assigned to them at /tasks. Only the person who created a task can edit or delete it.
const express = require('express');
const { html, rich, plain, str, nowIso, fmtDate, fmtDateTime, pacificToday, isYmd, displayName, HttpError } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr, seesArchived } = require('../ui');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const ownerAdmin = (req, res, next) => {
  if (!req.user) return req.app.locals.auth.requireLogin(req, res, next);
  if (!seesArchived(req)) return next(new HttpError(403, 'Only Owners and Admins can create tasks.'));
  next();
};
const PRIORITIES = [['normal', 'Normal'], ['high', 'High']];
const SELECT = `SELECT t.*, a.legal_name a_legal, a.preferred_name a_pref, b.legal_name b_legal, b.preferred_name b_pref
  FROM admin_tasks t JOIN users a ON a.id = t.user_id LEFT JOIN users b ON b.id = t.assigned_by`;
const assignee = (t) => displayName({ legal_name: t.a_legal, preferred_name: t.a_pref });
const assigner = (t) => (t.b_legal ? displayName({ legal_name: t.b_legal, preferred_name: t.b_pref }) : '');

function openCounts(db, uid) {
  const today = pacificToday();
  const row = db.prepare("SELECT COUNT(*) open, SUM(CASE WHEN due_date IS NOT NULL AND due_date < ? THEN 1 ELSE 0 END) overdue, SUM(CASE WHEN due_date = ? THEN 1 ELSE 0 END) today FROM admin_tasks WHERE user_id = ? AND done_at IS NULL").get(today, today, uid);
  return { open: row.open || 0, overdue: row.overdue || 0, today: row.today || 0 };
}
// Open tasks other people assigned to this person, for My Work's "Waiting on You".
const assignedOpen = (db, uid) => db.prepare(`${SELECT} WHERE t.user_id = ? AND t.done_at IS NULL AND t.assigned_by <> t.user_id ORDER BY t.due_date IS NULL, t.due_date, t.id`).all(uid);
// Home banner for anyone with tasks due today or overdue.
function homeBanner(req) {
  const c = openCounts(req.app.locals.db, req.user.id);
  if (!c.overdue && !c.today) return '';
  const parts = [c.overdue && `${c.overdue} overdue`, c.today && `${c.today} due today`].filter(Boolean).join(', ');
  return html`<a class="drive-now task-due" href="/tasks"><div><b>My Tasks: ${parts}</b><div class="small">Tap to see them.</div></div></a>`;
}

const dueLabel = (t, today) => {
  if (!t.due_date) return '';
  if (t.done_at) return html`<span class="muted">Due ${fmtDate(t.due_date)}</span>`;
  if (t.due_date < today) return pill(`Overdue · ${fmtDate(t.due_date)}`, 'critical');
  if (t.due_date === today) return pill('Due today', 'important');
  return html`<span class="muted">Due ${fmtDate(t.due_date)}</span>`;
};
const people = (db) => db.prepare("SELECT id, legal_name, preferred_name FROM users WHERE status IN ('active','invited') AND email NOT LIKE '%@invalid' ORDER BY COALESCE(preferred_name, legal_name)").all();

function taskForm(req, t) {
  const { db } = req.app.locals; const me = req.user.id;
  const who = [[me, 'Me'], ...people(db).filter((p) => p.id !== me).map((p) => [p.id, displayName(p)])];
  return html`${csrfField(req)}
    ${field('Task', html`<input name="title" required maxlength="200" value="${t ? t.title : ''}" placeholder="e.g. Renew truck insurance">`)}
    <div class="grid-2">${field('For', html`<select name="user_id">${options(who, t ? t.user_id : me)}</select>`)}
      ${field('Due date (optional)', html`<input type="date" name="due_date" value="${t && t.due_date ? t.due_date : ''}">`)}</div>
    ${field('Priority', html`<select name="priority">${options(PRIORITIES, t ? t.priority : 'normal')}</select>`)}
    ${field('Notes (optional)', html`<textarea data-rich name="notes" rows="3" maxlength="4000">${t && t.notes ? t.notes : ''}</textarea>`)}`;
}
function readTask(req) {
  const b = req.body; const { db } = req.app.locals;
  const title = str(b.title, 200); if (!title) throw new HttpError(400, 'Write what the task is.');
  const uid = Number(b.user_id) || req.user.id;
  if (uid !== req.user.id && !db.prepare("SELECT 1 FROM users WHERE id = ? AND status IN ('active','invited')").get(uid)) throw new HttpError(400, 'Choose who the task is for.');
  return { user_id: uid, title, due_date: isYmd(b.due_date || '') ? b.due_date : null, priority: b.priority === 'high' ? 'high' : 'normal', notes: str(b.notes, 4000) || null };
}
function load(req) {
  const t = req.app.locals.db.prepare(`${SELECT} WHERE t.id = ?`).get(Number(req.params.id));
  if (!t || (t.user_id !== req.user.id && t.assigned_by !== req.user.id)) throw new HttpError(404, 'Task not found.');
  return t;
}
const isCreator = (req, t) => t.assigned_by === req.user.id;
function tellAssignee(req, uid, title, notes, verb = 'New task') {
  if (uid === req.user.id) return;
  req.app.locals.svc.notify([uid], { kind: 'task', title: `${verb} from ${displayName(req.user)}: ${title}`, body: notes ? plain(notes).slice(0, 200) : null, link: '/tasks' });
}

r.get('/tasks', login, (req, res) => {
  const { db } = req.app.locals; const today = pacificToday(); const canCreate = seesArchived(req); const me = req.user.id;
  const open = db.prepare(`${SELECT} WHERE t.user_id = ? AND t.done_at IS NULL ORDER BY t.due_date IS NULL, t.due_date, t.priority = 'high' DESC, t.id`).all(me);
  const done = db.prepare(`${SELECT} WHERE t.user_id = ? AND t.done_at IS NOT NULL ORDER BY t.done_at DESC LIMIT 100`).all(me);
  const given = canCreate ? db.prepare(`${SELECT} WHERE t.assigned_by = ? AND t.user_id <> ? ORDER BY t.done_at IS NOT NULL, t.due_date IS NULL, t.due_date, t.id DESC LIMIT 300`).all(me, me) : [];
  const givenOpen = given.filter((t) => !t.done_at); const givenDone = given.filter((t) => t.done_at).slice(0, 100);
  const row = (t, mode = 'mine') => html`<li class="task ${t.done_at ? 'task-done' : ''} ${!t.done_at && t.due_date && t.due_date < today ? 'task-overdue' : ''}">
    <form method="post" action="/tasks/${t.id}/${t.done_at ? 'reopen' : 'done'}">${csrfField(req)}<button class="task-tick" aria-label="${t.done_at ? 'Mark not done' : 'Mark done'}: ${t.title}" title="${t.done_at ? 'Mark not done' : 'Mark done'}">${t.done_at ? '✓' : ''}</button></form>
    <div class="task-main"><div class="task-title">${t.priority === 'high' && !t.done_at ? html`${pill('High', 'urgent')} ` : ''}${t.title}</div>
      <div class="small">${mode === 'given' ? html`<b>For ${assignee(t)}</b> ` : t.assigned_by && t.assigned_by !== t.user_id ? html`<span class="muted">From ${assigner(t)}</span> ` : ''}${dueLabel(t, today)}${t.done_at ? html` <span class="muted">· Done ${fmtDateTime(t.done_at)}</span>` : ''}</div>
      ${t.notes ? html`<div class="small task-notes">${rich(t.notes)}</div>` : ''}</div>
    ${isCreator(req, t) ? html`<a class="btn btn-sm btn-quiet" href="/tasks/${t.id}/edit">Edit</a>` : ''}</li>`;
  res.page({
    title: 'My Tasks',
    body: html`<h1>My Tasks</h1>
    ${canCreate ? html`<details class="card cat-group" ${open.length || given.length ? '' : 'open'}><summary>Add a Task</summary><div class="cat-body">
      <form method="post" action="/tasks" class="stack">${taskForm(req, null)}<div><button class="btn btn-primary" data-once>Add task</button></div>
      <p class="small muted">Tasks for yourself are private. When you give a task to someone else, they get a notification, and you see when they finish it.</p></form></div></details>` : ''}
    <section class="card"><h2>To Do <span class="cat-count">${open.length}</span></h2>
      ${open.length ? html`<ul class="tasks">${open.map((t) => row(t))}</ul>` : empty(canCreate ? 'Nothing to do.' : 'No tasks for you right now.')}</section>
    ${canCreate ? html`<section class="card"><h2>Assigned to Others <span class="cat-count">${givenOpen.length}</span></h2>
      ${givenOpen.length ? html`<ul class="tasks">${givenOpen.map((t) => row(t, 'given'))}</ul>` : empty('No open tasks assigned to others.')}
      ${givenDone.length ? html`<details class="cat-group"><summary>Finished <span class="cat-count">${givenDone.length}</span></summary><div class="cat-body"><ul class="tasks">${givenDone.map((t) => row(t, 'given'))}</ul></div></details>` : ''}</section>` : ''}
    ${done.length ? html`<details class="card cat-group"><summary>Completed <span class="cat-count">${done.length}</span></summary><div class="cat-body"><ul class="tasks">${done.map((t) => row(t))}</ul></div></details>` : ''}`,
  });
});
// The earlier address for Owners and Admins.
r.get('/admin/tasks', ownerAdmin, (req, res) => res.redirect('/tasks'));

r.post('/tasks', ownerAdmin, (req, res, next) => {
  try {
    const f = readTask(req); const now = nowIso();
    const id = Number(req.app.locals.db.prepare('INSERT INTO admin_tasks (user_id, assigned_by, title, notes, due_date, priority, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(f.user_id, req.user.id, f.title, f.notes, f.due_date, f.priority, now, now).lastInsertRowid);
    if (f.user_id !== req.user.id) req.app.locals.audit.log(req, 'task.assigned', { entityType: 'task', entityId: id, after: { to: f.user_id, title: f.title, due: f.due_date } });
    tellAssignee(req, f.user_id, f.title, f.notes);
    res.flash('ok', f.user_id === req.user.id ? 'Task added.' : 'Task assigned. They have been notified.'); res.redirect('/tasks');
  } catch (e) { next(e); }
});
r.post('/tasks/:id/done', login, (req, res, next) => {
  try {
    const t = load(req); const { db, svc } = req.app.locals;
    db.prepare('UPDATE admin_tasks SET done_at = ?, done_by = ?, updated_at = ? WHERE id = ?').run(nowIso(), req.user.id, nowIso(), t.id);
    if (t.assigned_by && t.assigned_by !== req.user.id) svc.notify([t.assigned_by], { kind: 'task', title: `${displayName(req.user)} finished: ${t.title}`, link: '/tasks' });
    res.flash('ok', `Done: ${t.title}`); res.redirect('/tasks');
  } catch (e) { next(e); }
});
r.post('/tasks/:id/reopen', login, (req, res, next) => {
  try { const t = load(req); req.app.locals.db.prepare('UPDATE admin_tasks SET done_at = NULL, done_by = NULL, updated_at = ? WHERE id = ?').run(nowIso(), t.id); res.redirect('/tasks'); } catch (e) { next(e); }
});
r.get('/tasks/:id/edit', ownerAdmin, (req, res, next) => {
  try {
    const t = load(req); if (!isCreator(req, t)) throw new HttpError(404, 'Task not found.');
    res.page({
      title: 'Edit Task',
      body: html`<p><a href="/tasks">← My Tasks</a></p><h1>Edit Task</h1>
      <form method="post" action="/tasks/${t.id}/edit" class="card stack narrow">${taskForm(req, t)}<div class="btn-row"><button class="btn btn-primary">Save</button></div></form>
      <form method="post" action="/tasks/${t.id}/delete" class="narrow">${csrfField(req)}<button class="btn btn-danger btn-sm" ${confirmAttr('Delete this task?')}>Delete task</button></form>`,
    });
  } catch (e) { next(e); }
});
r.post('/tasks/:id/edit', ownerAdmin, (req, res, next) => {
  try {
    const t = load(req); if (!isCreator(req, t)) throw new HttpError(404, 'Task not found.');
    const f = readTask(req);
    req.app.locals.db.prepare('UPDATE admin_tasks SET user_id = ?, title = ?, notes = ?, due_date = ?, priority = ?, updated_at = ? WHERE id = ?').run(f.user_id, f.title, f.notes, f.due_date, f.priority, nowIso(), t.id);
    if (f.user_id !== t.user_id) tellAssignee(req, f.user_id, f.title, f.notes);
    else if (f.user_id !== req.user.id && (f.title !== t.title || f.due_date !== t.due_date)) tellAssignee(req, f.user_id, f.title, f.notes, 'Task updated');
    res.flash('ok', 'Task saved.'); res.redirect('/tasks');
  } catch (e) { next(e); }
});
r.post('/tasks/:id/delete', ownerAdmin, (req, res, next) => {
  try {
    const t = load(req); if (!isCreator(req, t)) throw new HttpError(404, 'Task not found.');
    req.app.locals.db.prepare('DELETE FROM admin_tasks WHERE id = ?').run(t.id);
    if (t.user_id !== req.user.id) req.app.locals.audit.log(req, 'task.deleted', { entityType: 'task', entityId: t.id, before: { to: t.user_id, title: t.title } });
    res.flash('ok', 'Task deleted.'); res.redirect('/tasks');
  } catch (e) { next(e); }
});

module.exports = Object.assign(r, { homeBanner, openCounts, assignedOpen });
