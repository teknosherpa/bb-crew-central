'use strict';
// My Tasks: Owners and Admins keep a private to-do list.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');
const { pacificToday } = require('../src/util');

test('owners and admins add, complete, edit and delete their own tasks; nobody else sees them', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    assert.match((await owner.get('/admin/tasks')).text, /Nothing to do/);
    await owner.post('/admin/tasks', { title: 'Renew truck insurance', due_date: pacificToday(), priority: 'high', notes: 'Call **State Farm**' });
    const task = t.db.prepare('SELECT * FROM admin_tasks').get();
    assert.equal(task.user_id, userId(t.db, 'owner')); assert.equal(task.priority, 'high');
    let page = (await owner.get('/admin/tasks')).text;
    assert.match(page, /task-title">.*Renew truck insurance/); assert.match(page, /Due today/); assert.match(page, /Call <b>State Farm<\/b>/);
    assert.match((await owner.get('/')).text, /My Tasks: 1 due today/);
    assert.equal((await owner.post('/admin/tasks', { title: '' })).status, 400);
    // Admin can't see or change the owner's task
    const admin = await as(t.base, 'admin');
    assert.doesNotMatch((await admin.get('/admin/tasks')).text, /task-title">[^<]*Renew truck insurance/);
    assert.equal((await admin.post(`/admin/tasks/${task.id}/done`, {})).status, 404);
    // Crew can't use it at all
    const crew = await as(t.base, 'crew');
    assert.equal((await crew.get('/admin/tasks')).status, 403);
    assert.equal((await crew.post('/admin/tasks', { title: 'x' })).status, 403);
    // Done, reopen, edit, delete
    await owner.post(`/admin/tasks/${task.id}/done`, {});
    assert.ok(t.db.prepare('SELECT done_at FROM admin_tasks WHERE id = ?').get(task.id).done_at);
    assert.doesNotMatch((await owner.get('/')).text, /My Tasks: 1 due today/);
    await owner.post(`/admin/tasks/${task.id}/reopen`, {});
    assert.equal(t.db.prepare('SELECT done_at FROM admin_tasks WHERE id = ?').get(task.id).done_at, null);
    await owner.post(`/admin/tasks/${task.id}/edit`, { title: 'Renew insurance', due_date: '', priority: 'normal' });
    assert.equal(t.db.prepare('SELECT title FROM admin_tasks WHERE id = ?').get(task.id).title, 'Renew insurance');
    await owner.post(`/admin/tasks/${task.id}/delete`, {});
    assert.equal(t.db.prepare('SELECT COUNT(*) c FROM admin_tasks').get().c, 0);
  } finally { await t.stop(); }
});
