'use strict';
// Tasks: Owners and Admins keep a private to-do list and assign tasks to other people.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');
const { pacificToday } = require('../src/util');

test('owners and admins add, complete, edit and delete their own private tasks', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    assert.match((await owner.get('/tasks')).text, /Nothing to do/);
    assert.equal((await owner.get('/admin/tasks')).status, 302);
    await owner.post('/tasks', { title: 'Renew truck insurance', user_id: String(userId(t.db, 'owner')), due_date: pacificToday(), priority: 'high', notes: 'Call **State Farm**' });
    const task = t.db.prepare('SELECT * FROM admin_tasks').get();
    assert.equal(task.user_id, userId(t.db, 'owner')); assert.equal(task.assigned_by, task.user_id); assert.equal(task.priority, 'high');
    const page = (await owner.get('/tasks')).text;
    assert.match(page, /task-title">.*Renew truck insurance/); assert.match(page, /Due today/); assert.match(page, /Call <b>State Farm<\/b>/);
    assert.match((await owner.get('/')).text, /My Tasks: 1 due today/);
    assert.equal((await owner.post('/tasks', { title: '' })).status, 400);
    const admin = await as(t.base, 'admin');
    assert.doesNotMatch((await admin.get('/tasks')).text, /task-title">[^<]*Renew truck insurance/);
    assert.equal((await admin.post(`/tasks/${task.id}/done`, {})).status, 404);
    await owner.post(`/tasks/${task.id}/done`, {});
    assert.ok(t.db.prepare('SELECT done_at FROM admin_tasks WHERE id = ?').get(task.id).done_at);
    await owner.post(`/tasks/${task.id}/reopen`, {});
    assert.equal(t.db.prepare('SELECT done_at FROM admin_tasks WHERE id = ?').get(task.id).done_at, null);
    await owner.post(`/tasks/${task.id}/edit`, { title: 'Renew insurance', due_date: '', priority: 'normal' });
    assert.equal(t.db.prepare('SELECT title FROM admin_tasks WHERE id = ?').get(task.id).title, 'Renew insurance');
    await owner.post(`/tasks/${task.id}/delete`, {});
    assert.equal(t.db.prepare('SELECT COUNT(*) c FROM admin_tasks').get().c, 0);
  } finally { await t.stop(); }
});

test('owners and admins assign tasks; the person is notified, finishes it, and the owner is told', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner'); const crewId = userId(t.db, 'crew'); const ownerId = userId(t.db, 'owner');
    await owner.post('/tasks', { title: 'Wash Unit 003', user_id: String(crewId), due_date: pacificToday(), priority: 'normal', notes: 'Inside and out' });
    const task = t.db.prepare('SELECT * FROM admin_tasks').get();
    assert.equal(task.user_id, crewId); assert.equal(task.assigned_by, ownerId);
    assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title LIKE '%Wash Unit 003%'").get(crewId), 'assignee notified');
    assert.match((await owner.get('/tasks')).text, /Assigned to Others[\s\S]*Wash Unit 003/);
    const crew = await as(t.base, 'crew');
    const mine = (await crew.get('/tasks')).text;
    assert.match(mine, /task-title">Wash Unit 003/); assert.match(mine, /From DEMO/);
    assert.doesNotMatch(mine, /Add a Task/); assert.doesNotMatch(mine, /\/tasks\/\d+\/edit/);
    assert.match((await crew.get('/my-work')).text, /Task: Wash Unit 003/);
    assert.match((await crew.get('/')).text, /My Tasks: 1 due today/);
    // Crew can't create, edit or delete tasks
    assert.equal((await crew.post('/tasks', { title: 'x' })).status, 403);
    assert.equal((await crew.post(`/tasks/${task.id}/edit`, { title: 'x' })).status, 403);
    assert.equal((await crew.post(`/tasks/${task.id}/delete`, {})).status, 403);
    assert.equal((await crew.get('/admin/tasks')).status, 403);
    await crew.post(`/tasks/${task.id}/done`, {});
    const done = t.db.prepare('SELECT * FROM admin_tasks WHERE id = ?').get(task.id);
    assert.ok(done.done_at); assert.equal(done.done_by, crewId);
    assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title LIKE '%finished: Wash Unit 003%'").get(ownerId), 'owner told');
    // Another admin can't touch the owner's assigned task
    const admin = await as(t.base, 'admin');
    assert.equal((await admin.post(`/tasks/${task.id}/delete`, {})).status, 404);
  } finally { await t.stop(); }
});
