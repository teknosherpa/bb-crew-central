'use strict';
// My Tasks: a private to-do list for Owners and Admins (Kris, 2026-12-05). Each person sees only their own tasks.
const express = require('express');
const { html, rich, str, nowIso, fmtDate, fmtDateTime, pacificToday, isYmd, HttpError } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr, seesArchived } = require('../ui');

const r = express.Router();
const ownerAdmin = (req, res, next) => {
  if (!req.user) return req.app.locals.auth.requireLogin(req, res, next);
  if (!seesArchived(req)) return next(new HttpError(403, 'My Tasks is for Owners and Admins.'));
  next();
};
const PRIORITIES = [['normal', 'Normal'], ['high', 'High']];

function openCounts(db, uid) {
  const today = pacificToday();
  const row = db.prepare("SELECT COUNT(*) open, SUM(CASE WHEN due_date IS NOT NULL AND due_date < ? THEN 1 ELSE 0 END) overdue, SUM(CASE WHEN due_date = ? THEN 1 ELSE 0 END) today FROM admin_tasks WHERE user_id = ? AND done_at IS NULL").get(today, today, uid);
  return { open: row.open || 0, overdue: row.overdue || 0, today: row.today || 0 };
}
// Home banner for Owners and Admins with tasks due today or overdue.
function homeBanner(req) {
  if (!seesArchived(req)) return '';
  const c = openCounts(req.app.locals.db, req.user.id);
  if (!c.overdue && !c.today) return '';
  const parts = [c.overdue && `${c.overdue} overdue`, c.today && `${c.today} due today`].filter(Boolean).join(', ');
  return html`<a class="drive-now task-due" href="/admin/tasks"><div><b>My Tasks: ${parts}</b><div class="small">Tap to see them.</div></div></a>`;
}

const dueLabel = (t, today) => {
  if (!t.due_date) return '';
  if (t.done_at) return html`<span class="muted">Due ${fmtDate(t.due_date)}</span>`;
  if (t.due_date < today) return pill(`Overdue · ${fmtDate(t.due_date)}`, 'critical');
  if (t.due_date === today) return pill('Due today', 'important');
  return html`<span class="muted">Due ${fmtDate(t.due_date)}</span>`;
};

function taskForm(req, t) {
  return html`${csrfField(req)}
    ${field('Task', html`<input name="title" required maxlength="200" value="${t ? t.title : ''}" placeholder="e.g. Renew truck insurance" ${t ? '' : 'autofocus'}>`)}
    <div class="grid-2">${field('Due date (optional)', html`<input type="date" name="due_date" value="${t && t.due_date ? t.due_date : ''}">`)}
      ${field('Priority', html`<select name="priority">${options(PRIORITIES, t ? t.priority : 'normal')}</select>`)}</div>
    ${field('Notes (optional)', html`<textarea data-rich name="notes" rows="3" maxlength="4000">${t && t.notes ? t.notes : ''}</textarea>`)}`;
}
function readTask(b) {
  const title = str(b.title, 200); if (!title) throw new HttpError(400, 'Write what the task is.');
  const due = isYmd(b.due_date || '') ? b.due_date : null;
  return { title, due_date: due, priority: b.priority === 'high' ? 'high' : 'normal', notes: str(b.notes, 4000) || null };
}
const mine = (db, req) => {
  const t = db.prepare('SELECT * FROM admin_tasks WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
  if (!t) throw new HttpError(404, 'Task not found.');
  return t;
};

r.get('/admin/tasks', ownerAdmin, (req, res) => {
  const { db } = req.app.locals; const today = pacificToday();
  const open = db.prepare("SELECT * FROM admin_tasks WHERE user_id = ? AND done_at IS NULL ORDER BY due_date IS NULL, due_date, priority = 'high' DESC, id").all(req.user.id);
  const done = db.prepare('SELECT * FROM admin_tasks WHERE user_id = ? AND done_at IS NOT NULL ORDER BY done_at DESC LIMIT 100').all(req.user.id);
  const row = (t) => html`<li class="task ${t.done_at ? 'task-done' : ''} ${!t.done_at && t.due_date && t.due_date < today ? 'task-overdue' : ''}">
    <form method="post" action="/admin/tasks/${t.id}/${t.done_at ? 'reopen' : 'done'}">${csrfField(req)}<button class="task-tick" aria-label="${t.done_at ? 'Mark not done' : 'Mark done'}: ${t.title}" title="${t.done_at ? 'Mark not done' : 'Mark done'}">${t.done_at ? '✓' : ''}</button></form>
    <div class="task-main"><div class="task-title">${t.priority === 'high' && !t.done_at ? html`${pill('High', 'urgent')} ` : ''}${t.title}</div>
      <div class="small">${dueLabel(t, today)}${t.done_at ? html` <span class="muted">· Done ${fmtDateTime(t.done_at)}</span>` : ''}</div>
      ${t.notes ? html`<div class="small task-notes">${rich(t.notes)}</div>` : ''}</div>
    <a class="btn btn-sm btn-quiet" href="/admin/tasks/${t.id}/edit">Edit</a></li>`;
  res.page({
    title: 'My Tasks',
    body: html`<h1>My Tasks</h1>
    <p class="muted">Your own to-do list. Only you can see it.</p>
    <form method="post" action="/admin/tasks" class="card stack">${taskForm(req, null)}<div><button class="btn btn-primary" data-once>Add task</button></div></form>
    <section class="card"><h2>To Do <span class="cat-count">${open.length}</span></h2>
      ${open.length ? html`<ul class="tasks">${open.map(row)}</ul>` : empty('Nothing to do. Add a task above.')}</section>
    ${done.length ? html`<details class="card cat-group"><summary>Completed <span class="cat-count">${done.length}</span></summary><div class="cat-body"><ul class="tasks">${done.map(row)}</ul></div></details>` : ''}`,
  });
});

r.post('/admin/tasks', ownerAdmin, (req, res, next) => {
  try {
    const f = readTask(req.body); const now = nowIso();
    req.app.locals.db.prepare('INSERT INTO admin_tasks (user_id, title, notes, due_date, priority, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run(req.user.id, f.title, f.notes, f.due_date, f.priority, now, now);
    res.flash('ok', 'Task added.'); res.redirect('/admin/tasks');
  } catch (e) { next(e); }
});
r.post('/admin/tasks/:id/done', ownerAdmin, (req, res, next) => {
  try { const t = mine(req.app.locals.db, req); req.app.locals.db.prepare('UPDATE admin_tasks SET done_at = ?, updated_at = ? WHERE id = ?').run(nowIso(), nowIso(), t.id); res.flash('ok', `Done: ${t.title}`); res.redirect('/admin/tasks'); } catch (e) { next(e); }
});
r.post('/admin/tasks/:id/reopen', ownerAdmin, (req, res, next) => {
  try { const t = mine(req.app.locals.db, req); req.app.locals.db.prepare('UPDATE admin_tasks SET done_at = NULL, updated_at = ? WHERE id = ?').run(nowIso(), t.id); res.redirect('/admin/tasks'); } catch (e) { next(e); }
});
r.get('/admin/tasks/:id/edit', ownerAdmin, (req, res, next) => {
  try {
    const t = mine(req.app.locals.db, req);
    res.page({
      title: 'Edit Task',
      body: html`<p><a href="/admin/tasks">← My Tasks</a></p><h1>Edit Task</h1>
      <form method="post" action="/admin/tasks/${t.id}/edit" class="card stack narrow">${taskForm(req, t)}<div class="btn-row"><button class="btn btn-primary">Save</button></div></form>
      <form method="post" action="/admin/tasks/${t.id}/delete" class="narrow">${csrfField(req)}<button class="btn btn-danger btn-sm" ${confirmAttr('Delete this task?')}>Delete task</button></form>`,
    });
  } catch (e) { next(e); }
});
r.post('/admin/tasks/:id/edit', ownerAdmin, (req, res, next) => {
  try {
    const t = mine(req.app.locals.db, req); const f = readTask(req.body);
    req.app.locals.db.prepare('UPDATE admin_tasks SET title = ?, notes = ?, due_date = ?, priority = ?, updated_at = ? WHERE id = ?').run(f.title, f.notes, f.due_date, f.priority, nowIso(), t.id);
    res.flash('ok', 'Task saved.'); res.redirect('/admin/tasks');
  } catch (e) { next(e); }
});
r.post('/admin/tasks/:id/delete', ownerAdmin, (req, res, next) => {
  try { const t = mine(req.app.locals.db, req); req.app.locals.db.prepare('DELETE FROM admin_tasks WHERE id = ?').run(t.id); res.flash('ok', 'Task deleted.'); res.redirect('/admin/tasks'); } catch (e) { next(e); }
});

module.exports = Object.assign(r, { homeBanner, openCounts });
